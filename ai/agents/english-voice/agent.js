/**
 * English Voice-to-Voice Agent — runtime
 *
 * Owns the session state machine, prompt selection, tool handling, DB
 * persistence, audio upload and telemetry for Cloop's Gemini Live speaking
 * tutor AND the legacy Eva speaking assessment (same transport, different
 * prompt + tool).
 *
 * Transport (Gemini Live protocol) comes from ai/providers/gemini.
 * The app-side WebSocket server + auth + learner-profile fetch live in the
 * adapter (services/english-voice/live-proxy.js).
 *
 * Design:
 *   - `client` is a sink: { send(payload), close(code, reason) } — adapter maps
 *     it onto the browser WebSocket. The agent never touches `ws`.
 *   - All IO (prisma, s3, consolidator, telemetry) is injectable via `deps`
 *     for tests; production defaults are lazy-required.
 */

const { MODELS, createLiveSession } = require('../../providers/gemini')
const { buildSessionPrompt } = require('./prompts')
const { resolveLocalLanguage, resolveSpeakingRate } = require('./prompts/language-ladder')
const { LOG_ERROR_TOOL, GIG_TOOLS, GRAD_TOOLS } = require('./tools/voice-tools')
const { gig, grad, parseCourseSelection } = require('./courses')
const { LEGACY_EVALUATION_TOOL } = require('./tools/legacy-assessment-tools')
const { parsePcmRate } = require('./audio/pcm')
const { createPcmTimeStretcher } = require('./audio/time-stretch')
const { uploadConversationAudio: defaultUploadConversationAudio } = require('./audio/upload')
const {
	createSessionState,
	sessionDurationSec,
	countUserWords,
	collectLearnerTranscript,
	appendUserAudioChunk,
	appendAiAudioChunk,
	takeUserTurn,
	takeTutorTurn,
	canEndSession,
	estimateTokenUsage,
	USER_TURN_MIN_LENGTH,
	FLUSH_TURN_MIN_LENGTH,
} = require('./state/session-state')

const LEGACY_ASSESSMENT_PROMPT = 'You are Eva, a warm, professional English speaking assessment examiner. Conduct a 5-question interview and call submit_speaking_evaluation at the end.'

const CLOOP_GREETING = 'Hello! Please greet me warmly as Cloop AI in 1-2 short sentences and ask what topic, subject, or doubt I would like to explore today.'
const VOICE_GREETING = 'Hello! I am ready to practise. Please greet me warmly in 1-2 short sentences and start our practice.'
const ASSESSMENT_GREETING = 'Please start the assessment by greeting me warmly and asking your first question.'
const WRAP_UP_TRIGGER = 'We have finished practising for today! Please say a warm closing line and call the end_session function now.'

function createEnglishVoiceAgent({ session, learnerProfile = {}, walletContext = null, client, deps = {} }) {
	const state = createSessionState(session)
	const sessionPlatform = walletContext?.platform ||
		(String(state.trackKey || '').startsWith('gig') || state.mode === 'gig' ? 'bolstar' : 'english_pro')
	const BALANCE_CHECK_INTERVAL_MS = deps.balanceCheckIntervalMs !== undefined ? deps.balanceCheckIntervalMs : 15_000
	const LOW_BALANCE_WARN_INR = 3.0
	const CUTOFF_GRACE_INR = 0.5
	let balanceWatchdogTimer = null

	const uploadConversationAudio = deps.uploadConversationAudio || defaultUploadConversationAudio
	const createLiveSessionImpl = deps.createLiveSession || createLiveSession
	let geminiSession = deps.geminiSession || null
	let aiStretcher = null
	let lastAiMimeType = 'audio/pcm;rate=24000'

	function getPrisma() {
		return deps.prisma || require('../../../lib/prisma')
	}

	function recordTokenUsage(params) {
		const record = deps.recordTokenUsage || require('../../providers/telemetry/token-logger').recordTokenUsage
		return record({ ...params, prismaClient: deps.prisma || undefined })
	}

	function consolidateSessionErrorsFn(sessionId) {
		const consolidate = deps.consolidateSessionErrors ||
			require('./evaluation/consolidator').consolidateSessionErrors
		return consolidate(sessionId)
	}

	function modelName() {
		return deps.model || MODELS.LIVE
	}

	function sendToClient(payload) {
		try {
			client.send(payload)
		} catch (err) {
			console.error('[EnglishVoice] Error sending to client:', err.message)
		}
	}

	function persistTurn(turn, speaker) {
		const prisma = getPrisma()
		if (state.isVoiceSession) {
			prisma.voice_session_turns.create({
				data: {
					session_id: state.sessionId,
					sequence: turn.sequence,
					speaker,
					content: turn.content,
				},
			}).catch((err) => console.error('[EnglishVoice] Error persisting turn:', err))
		} else {
			// Legacy assessment transcripts (GET /sessions/:id/turns + fallback engine).
			// assessment_turns uses 'ai' for the examiner, 'user' for the candidate.
			prisma.assessment_turns.create({
				data: {
					session_id: state.sessionId,
					sequence: turn.sequence,
					speaker: speaker === 'tutor' ? 'ai' : 'user',
					content: turn.content,
				},
			}).catch((err) => console.error('[EnglishVoice] Error persisting assessment turn:', err))
		}
	}

	function buildVoiceSetup() {
		const parsed = parseCourseSelection(state.trackKey, state.mode)
		const prefs =
			learnerProfile.trackPreferences && typeof learnerProfile.trackPreferences === 'object'
				? learnerProfile.trackPreferences
				: {}

		if (parsed.course === 'gig') {
			const gigPrefs = gig.normaliseGigProgress(prefs.gig, parsed.roleKey || 'driver')
			const roleKey = parsed.roleKey || gigPrefs.role || 'driver'
			const momentKey =
				state.chapterKey && state.chapterKey !== 'auto' && state.chapterKey !== 'intro'
					? state.chapterKey
					: null
			const plan = gig.planGigSession(roleKey, gigPrefs, { momentKey })
			state.courseType = 'gig'
			state.coursePlan = plan
			state.speakingRate = resolveSpeakingRate({ courseType: 'gig', coursePlan: plan, learnerProfile })
			aiStretcher = createPcmTimeStretcher({ rate: state.speakingRate, sampleRate: 24000 })
			console.log(`🎚️ [EnglishVoice] Session ${state.sessionId} tutor speaking rate: ${state.speakingRate}x (course=gig, role=${roleKey})`)
			return {
				systemInstruction: gig.buildGigSystemPrompt(roleKey, learnerProfile, plan),
				tools: [GIG_TOOLS],
			}
		}

		if (parsed.course === 'graduate') {
			const gradPrefs = grad.normaliseGraduateProgress(
				prefs.graduate,
				learnerProfile.englishLevel || 'basic'
			)
			const cv =
				prefs.graduate?.cvProfile ||
				grad.cvProfileFromStructuredResume(learnerProfile.resumeData?.data) ||
				grad.normaliseCvProfile({}, '')
			const unitKey =
				state.chapterKey && state.chapterKey !== 'auto' && state.chapterKey !== 'intro'
					? state.chapterKey
					: null
			const plan = grad.planGraduateSession(gradPrefs, cv, {
				name: learnerProfile.name,
				level: gradPrefs.level,
				track: parsed.track,
				unitKey,
			})
			state.courseType = 'graduate'
			state.coursePlan = plan
			state.speakingRate = resolveSpeakingRate({ courseType: 'graduate', coursePlan: plan, learnerProfile })
			aiStretcher = createPcmTimeStretcher({ rate: state.speakingRate, sampleRate: 24000 })
			console.log(`🎚️ [EnglishVoice] Session ${state.sessionId} tutor speaking rate: ${state.speakingRate}x (course=graduate, level=${plan.level})`)
			return {
				systemInstruction: grad.buildGraduateSystemPrompt(plan, learnerProfile, cv),
				tools: [GRAD_TOOLS],
			}
		}

		state.courseType = 'legacy'
		state.coursePlan = null
		state.speakingRate = resolveSpeakingRate({ courseType: 'legacy', learnerProfile })
		aiStretcher = createPcmTimeStretcher({ rate: state.speakingRate, sampleRate: 24000 })
		console.log(`🎚️ [EnglishVoice] Session ${state.sessionId} tutor speaking rate: ${state.speakingRate}x (course=legacy, level=${learnerProfile.speechSpeed || learnerProfile.englishLevel || 'Beginner'})`)
		return {
			systemInstruction: buildSessionPrompt(state.trackKey, state.chapterKey, state.mode, learnerProfile),
			tools: [LOG_ERROR_TOOL],
		}
	}

	function pickGreetingPrompt() {
		if (state.courseType === 'gig') {
			const lang = resolveLocalLanguage(learnerProfile)
			return lang
				? `Hello! Please greet me warmly in 1 short sentence in simple ${lang}, introduce only the first word or phrase to practise today, ask me to repeat it, and then wait for me to speak.`
				: `Hello! Please greet me warmly in 1 short sentence in very simple slow English, introduce only the first word or phrase to practise today, ask me to repeat it, and then wait for me to speak.`
		}
		if (state.courseType === 'graduate') {
			return 'Hello! I am ready for my 8-minute career English lesson. Please start the warm-up.'
		}
		if (state.mode === 'cloop_ai' || state.trackKey === 'cloop_tutor' || state.trackKey === 'general_tutor') {
			return CLOOP_GREETING
		}
		return state.isVoiceSession ? VOICE_GREETING : ASSESSMENT_GREETING
	}

	// Timed cues for Gig (6m), Graduate (8m), and Legacy (8m)
	const TIME_CHECK_MS =
		deps.timeCheckMs !== undefined
			? deps.timeCheckMs
			: state.courseType === 'gig' || String(state.trackKey || '').startsWith('gig')
				? 360_000
				: 480_000
	let twoMinLeftTimer = null
	let timeCheckTimer = null

	function scheduleTimeCheck() {
		if (!state.isVoiceSession || timeCheckTimer || TIME_CHECK_MS <= 0) return
		const warnMs = TIME_CHECK_MS > 120_000 ? TIME_CHECK_MS - 120_000 : 0
		if ((state.courseType === 'gig' || state.courseType === 'graduate') && warnMs > 0 && !twoMinLeftTimer) {
			twoMinLeftTimer = setTimeout(() => {
				twoMinLeftTimer = null
				if (state.sessionCompleted || !geminiSession || !geminiSession.isOpen()) return
				geminiSession.sendClientContent('[2 minutes left]')
			}, warnMs)
			if (twoMinLeftTimer.unref) twoMinLeftTimer.unref()
		}

		timeCheckTimer = setTimeout(() => {
			timeCheckTimer = null
			if (state.sessionCompleted || !geminiSession || !geminiSession.isOpen()) return
			console.log('⏰ [EnglishVoice] Session time check triggered')
			const cue =
				state.courseType === 'gig'
					? '[time up] Gently finish the quick check, give one sentence to use at work today, and call end_session.'
					: state.courseType === 'graduate'
						? '[time check] We have reached 8 minutes. Complete the brief round-up and call end_session (or ask if they want to continue).'
						: '[time check] We have been practising for about 8 minutes. Warmly ask the learner if they want to keep going, or if they would like to stop here.'
			geminiSession.sendClientContent(cue)
		}, TIME_CHECK_MS)
		if (timeCheckTimer.unref) timeCheckTimer.unref()
	}

	function clearBalanceWatchdog() {
		if (balanceWatchdogTimer) {
			clearInterval(balanceWatchdogTimer)
			balanceWatchdogTimer = null
		}
	}

	async function finalizeQuotaExhausted(estimatedRemainingInr) {
		if (state.quotaExhausted || state.sessionCompleted) return
		state.quotaExhausted = true
		state.sessionCompleted = true
		clearTimeCheck()
		clearBalanceWatchdog()

		const durationSec = sessionDurationSec(state)
		const userWords = countUserWords(state)
		const safeRemaining = Number(Math.max(0, estimatedRemainingInr).toFixed(2))
		console.warn(`🛑 [EnglishVoice] Session ${state.sessionId} stopped mid-session: wallet quota exhausted (est remaining ₹${safeRemaining})`)

		try {
			flushAiStretcher()
			const pendingTurn = takeUserTurn(state, FLUSH_TURN_MIN_LENGTH)
			if (pendingTurn) persistTurn(pendingTurn, 'user')
		} catch (_) {}

		if (geminiSession && geminiSession.isOpen()) {
			geminiSession.close(1000, 'Wallet balance exhausted')
		}

		const prisma = getPrisma()
		if (state.isVoiceSession && state.sessionId) {
			prisma.voice_sessions.update({
				where: { id: state.sessionId },
				data: {
					status: 'COMPLETED',
					completed_at: new Date(),
					duration_seconds: durationSec,
					words_spoken: userWords,
					summary_text: 'Session paused because your wallet balance ran out. Top up to continue practicing!',
					...(state.loggedAttempts.length > 0 ? { attempt_log: state.loggedAttempts } : {}),
				},
			}).catch(() => {})

			if (!state.audioUploaded && !state.audioUploading && state.audioChunks.length > 0) {
				state.audioUploading = true
				uploadConversationAudio(state).then((s3Url) => {
					if (s3Url) {
						prisma.voice_sessions.update({
							where: { id: state.sessionId },
							data: { audio_url: s3Url },
						}).catch(() => {})
					}
				}).catch(() => {}).finally(() => {
					state.audioUploading = false
				})
			}
		}

		if (!state.tokensLogged) {
			state.tokensLogged = true
			const usage = estimateTokenUsage(state, 'client_closed')
			recordTokenUsage({
				userId: state.userId,
				featureArea: state.isVoiceSession ? 'voice_session' : 'assessment',
				subFeature: 'live_audio',
				provider: 'google',
				modelName: modelName(),
				promptTokens: usage.promptTokens,
				completionTokens: usage.completionTokens,
				totalTokens: usage.totalTokens,
				audioInputTokens: usage.audioInputTokens,
				audioOutputTokens: usage.audioOutputTokens,
				requestDurationMs: durationSec * 1000,
				status: 'success',
				metadata: {
					sessionId: state.sessionId,
					trackKey: state.trackKey,
					chapterKey: state.chapterKey,
					platform: sessionPlatform,
					durationSeconds: durationSec,
					wordsSpoken: userWords,
					exitReason: 'insufficient_balance',
					audio_input_tokens: usage.audioInputTokens,
					audio_output_tokens: usage.audioOutputTokens,
					text_input_tokens: usage.textInputTokens,
				},
			})
		}

		sendToClient({
			type: 'session_quota_exhausted',
			code: 'INSUFFICIENT_BALANCE',
			message: 'Your wallet balance has run out. Please top up to continue your practice.',
			balance_inr: safeRemaining,
			sessionId: state.sessionId,
			durationSeconds: durationSec,
		})
		try {
			client.close(4002, 'Insufficient wallet balance')
		} catch (_) {}
	}

	async function checkLiveBalance() {
		if (state.sessionCompleted || state.quotaExhausted) return
		if (typeof walletContext?.startingBalanceInr !== 'number') return
		try {
			const pricingConfigMod = deps.getLivePricingConfig
				? deps.getLivePricingConfig
				: require('../../../services/billing/pricing-config').getLivePricingConfig
			const { calculateTokenCost } = require('../../providers/telemetry/cost-calculator')
			const liveConfig = await pricingConfigMod()
			if (liveConfig && liveConfig.enforceWalletBalance === false) return

			const usage = estimateTokenUsage(state, 'completed')
			const cost = calculateTokenCost({
				provider: 'google',
				modelName: modelName(),
				promptTokens: usage.promptTokens,
				completionTokens: usage.completionTokens,
				totalTokens: usage.totalTokens,
				audioInputTokens: usage.audioInputTokens,
				audioOutputTokens: usage.audioOutputTokens,
				metadata: {
					audio_input_tokens: usage.audioInputTokens,
					audio_output_tokens: usage.audioOutputTokens,
				},
				pricingConfig: liveConfig,
			})
			const remainingInr = walletContext.startingBalanceInr - (cost.billing_with_margin?.charge_inr || 0)
			if (remainingInr <= CUTOFF_GRACE_INR) {
				await finalizeQuotaExhausted(remainingInr)
			} else if (remainingInr <= LOW_BALANCE_WARN_INR && !state.lowBalanceWarned) {
				state.lowBalanceWarned = true
				sendToClient({
					type: 'low_balance_warning',
					remaining_inr: Number(remainingInr.toFixed(2)),
					message: `Low wallet balance (~₹${remainingInr.toFixed(2)} left). This session will pause soon.`,
				})
			}
		} catch (err) {
			console.warn('[EnglishVoice] Live balance watchdog warning:', err.message)
		}
	}

	function startBalanceWatchdog() {
		if (balanceWatchdogTimer || BALANCE_CHECK_INTERVAL_MS <= 0) return
		if (typeof walletContext?.startingBalanceInr !== 'number' || deps.disableBalanceWatchdog) return
		balanceWatchdogTimer = setInterval(() => {
			checkLiveBalance().catch(() => {})
		}, BALANCE_CHECK_INTERVAL_MS)
		if (balanceWatchdogTimer.unref) balanceWatchdogTimer.unref()
	}

	function clearTimeCheck() {
		clearBalanceWatchdog()
		if (twoMinLeftTimer) {
			clearTimeout(twoMinLeftTimer)
			twoMinLeftTimer = null
		}
		if (timeCheckTimer) {
			clearTimeout(timeCheckTimer)
			timeCheckTimer = null
		}
	}

	// ----------------------------------------------------------
	// Gemini Live callbacks
	// ----------------------------------------------------------

	async function onSetupComplete() {
		console.log(`🎉 [EnglishVoice] Setup complete from Gemini for session ${state.sessionId}. Tutor is ready.`)

		const prisma = getPrisma()
		if (state.isVoiceSession) {
			prisma.voice_sessions.update({
				where: { id: state.sessionId },
				data: { status: 'IN_PROGRESS', started_at: new Date() },
			}).catch(() => {})
		} else {
			prisma.assessment_sessions.update({
				where: { id: state.sessionId },
				data: { status: 'IN_PROGRESS', started_at: new Date() },
			}).catch(() => {})
		}

		sendToClient({ type: 'setup_complete' })

		console.log(`📣 [EnglishVoice] Triggering tutor to begin session...`)
		if (geminiSession) geminiSession.sendClientContent(pickGreetingPrompt())
	}

	async function onToolCall(toolCall) {
		console.log(`🎯 [EnglishVoice] Tool Call received for session ${state.sessionId}:`, JSON.stringify(toolCall))
		await handleToolCalls(toolCall)
		return false // stop processing the remainder of this message (legacy early return)
	}

	function flushAiStretcher() {
		if (!aiStretcher || aiStretcher.isPassthrough) return
		const tail = aiStretcher.flush()
		if (tail && tail.length >= 2) {
			const tailB64 = tail.toString('base64')
			appendAiAudioChunk(state, { data: tailB64, mimeType: lastAiMimeType, countForTokens: false })
			sendToClient({ type: 'audio', data: tailB64, mimeType: lastAiMimeType })
		}
	}

	async function onAudio({ data, mimeType }) {
		if (mimeType) lastAiMimeType = mimeType
		if (!state.isVoiceSession || !aiStretcher || aiStretcher.isPassthrough || !data) {
			appendAiAudioChunk(state, { data, mimeType })
			sendToClient({ type: 'audio', data, mimeType })
			return
		}

		const sampleRate = parsePcmRate(mimeType, 24000)
		if (aiStretcher.sampleRate !== sampleRate) {
			flushAiStretcher()
			aiStretcher = createPcmTimeStretcher({ rate: state.speakingRate, sampleRate })
		}

		state.aiAudioChunksCount++
		const stretched = aiStretcher.push(Buffer.from(data, 'base64'))
		if (stretched && stretched.length >= 2) {
			const stretchedB64 = stretched.toString('base64')
			appendAiAudioChunk(state, { data: stretchedB64, mimeType, countForTokens: false })
			sendToClient({ type: 'audio', data: stretchedB64, mimeType })
		}
	}

	async function onModelText(text) {
		state.currentAiText = (state.currentAiText || '') + text
	}

	async function onOutputTranscription(text) {
		state.currentAiText = (state.currentAiText || '') + text
		sendToClient({ type: 'ai_transcript', text: state.currentAiText })
	}

	async function onInputTranscription(text) {
		if (text && text.trim()) {
			if (!state.turnHadInputTranscription) {
				state.turnHadInputTranscription = true
				state.userSpeechEpoch++
				state.attemptItemsInEpoch = new Set()
			}
		}
		state.currentUserText = (state.currentUserText || '') + text
		sendToClient({ type: 'user_live_transcript', text: state.currentUserText })
	}

	async function onModelTurn() {
		const turn = takeUserTurn(state, USER_TURN_MIN_LENGTH)
		if (turn) {
			console.log(`\n🗣️ [Learner Turn ${turn.sequence}]: "${turn.content}"`)
			persistTurn(turn, 'user')
		}
	}

	async function onTurnComplete() {
		flushAiStretcher()
		state.turnHadInputTranscription = false
		const turn = takeTutorTurn(state)
		if (turn) {
			console.log(`\n💬 [Tutor Turn ${turn.sequence}]: "${turn.content}"`)
			persistTurn(turn, 'tutor')
			sendToClient({
				type: 'turn_complete',
				speaker: 'ai',
				questionCount: state.questionCount,
				text: turn.content,
			})
		}
	}

	async function onInterrupted() {
		console.log('⚡ [EnglishVoice] Interruption detected from user speech')
		if (aiStretcher) aiStretcher.reset()
		sendToClient({ type: 'interrupted' })
		state.currentAiText = ''
	}

	function onError(err) {
		console.error(`❌ [EnglishVoice] Gemini Live connection error for session ${state.sessionId}:`, err.message)
		sendToClient({ type: 'error', message: 'Gemini Live error: ' + err.message })
	}

	function onClose(code, reasonText) {
		clearTimeCheck()
		console.log(`🔌 [EnglishVoice] Gemini Live disconnected for session ${state.sessionId}: code=${code}${reasonText ? ` reason=${reasonText}` : ''}`)
		sendToClient({ type: 'gemini_disconnected', code, reason: reasonText || '' })
	}

	const callbacks = {
		onSetupComplete,
		onToolCall,
		onAudio,
		onModelText,
		onOutputTranscription,
		onInputTranscription,
		onModelTurn,
		onTurnComplete,
		onInterrupted,
		onError,
		onClose,
		onCallbackError: (err) => console.error('❌ [EnglishVoice] Error processing Gemini message:', err),
	}

	// ----------------------------------------------------------
	// Lifecycle
	// ----------------------------------------------------------

	async function start() {
		try {
			const voiceSetup = state.isVoiceSession
				? buildVoiceSetup()
				: { systemInstruction: LEGACY_ASSESSMENT_PROMPT, tools: [LEGACY_EVALUATION_TOOL] }
			if (!geminiSession) {
				geminiSession = createLiveSessionImpl({
					model: modelName(),
					systemInstruction: voiceSetup.systemInstruction,
					tools: voiceSetup.tools,
					callbacks,
				})
			}
			await geminiSession.connect()
			scheduleTimeCheck()
			startBalanceWatchdog()
			return true
		} catch (err) {
			console.error('❌ [EnglishVoice] Failed to connect to Gemini Live:', err.message)
			if (/GEMINI_API_KEY/.test(err.message)) {
				sendToClient({ type: 'error', message: 'Gemini API key not configured on server' })
				client.close(4500, 'API key missing')
			} else {
				sendToClient({ type: 'error', message: 'Failed to connect to Gemini Live' })
				client.close(4500, 'Connection failed')
			}
			return false
		}
	}

	async function handleClientMessage(parsed) {
		if (!parsed || typeof parsed !== 'object') return
		try {
			if (parsed.type === 'audio_chunk') {
				if (state.quotaExhausted || state.sessionCompleted) return
				appendUserAudioChunk(state, { data: parsed.data, mimeType: parsed.mimeType })
				if (geminiSession && geminiSession.isOpen()) {
					geminiSession.sendAudio({
						data: parsed.data,
						mimeType: parsed.mimeType || 'audio/pcm;rate=16000',
					})
				}
			} else if (parsed.type === 'end_session' || parsed.type === 'wrap_up') {
				console.log(`🛑 [EnglishVoice] User requested session wrap-up for session ${state.sessionId}`)
				state.userRequestedEnd = true
				if (geminiSession && geminiSession.isOpen() && !state.sessionCompleted) {
					geminiSession.sendClientContent(WRAP_UP_TRIGGER)
				}
			}
		} catch (err) {
			console.error('[EnglishVoice] Error handling client message:', err)
		}
	}

	async function handleClientClose() {
		console.log(`🔌 [EnglishVoice] Client WebSocket disconnected for session ${state.sessionId}`)
		clearTimeCheck()
		if (geminiSession && geminiSession.isOpen()) {
			geminiSession.close(1000, 'Client closed')
		}

		// If tokens were not yet logged and session was active, save fallback metrics & token logs
		if (!state.tokensLogged && state.isVoiceSession && state.sessionId) {
			state.tokensLogged = true
			const prisma = getPrisma()
			const durationSec = sessionDurationSec(state)
			const userWords = countUserWords(state)

			prisma.voice_sessions.update({
				where: { id: state.sessionId },
				data: {
					duration_seconds: durationSec,
					words_spoken: userWords,
					...(state.loggedAttempts.length > 0 ? { attempt_log: state.loggedAttempts } : {}),
				},
			}).catch(() => {})

			// Fallback full-conversation upload to S3 if not yet uploaded or uploading
			if (!state.audioUploaded && !state.audioUploading && state.audioChunks.length > 0) {
				state.audioUploading = true
				uploadConversationAudio(state).then((s3Url) => {
					if (s3Url) {
						prisma.voice_sessions.update({
							where: { id: state.sessionId },
							data: { audio_url: s3Url },
						}).catch(() => {})
					}
				}).catch(() => {}).finally(() => {
					state.audioUploading = false
				})
			}

			const durationMinutes = Math.max(1, Math.round(durationSec / 60))
			prisma.learner_profiles.upsert({
				where: { user_id: state.userId },
				update: {
					total_sessions: { increment: 1 },
					total_minutes: { increment: durationMinutes },
					current_track: state.trackKey,
					current_chapter: state.chapterKey,
					updated_at: new Date(),
				},
				create: {
					user_id: state.userId,
					native_language: 'Hindi',
					english_level: 'Beginner',
					total_sessions: 1,
					total_minutes: durationMinutes,
					current_track: state.trackKey,
					current_chapter: state.chapterKey,
				},
			}).catch(() => {})

			const usage = estimateTokenUsage(state, 'client_closed')
			recordTokenUsage({
				userId: state.userId,
				featureArea: 'voice_session',
				subFeature: 'live_audio',
				provider: 'google',
				modelName: modelName(),
				promptTokens: usage.promptTokens,
				completionTokens: usage.completionTokens,
				totalTokens: usage.totalTokens,
				audioInputTokens: usage.audioInputTokens,
				audioOutputTokens: usage.audioOutputTokens,
				requestDurationMs: durationSec * 1000,
				status: 'success',
				metadata: {
					sessionId: state.sessionId,
					trackKey: state.trackKey,
					chapterKey: state.chapterKey,
					platform: sessionPlatform,
					durationSeconds: durationSec,
					wordsSpoken: userWords,
					exitReason: 'client_closed',
					audio_input_tokens: usage.audioInputTokens,
					audio_output_tokens: usage.audioOutputTokens,
					text_input_tokens: usage.textInputTokens,
				},
			})
		}
	}

	// ----------------------------------------------------------
	// Tool handling (log_error / end_session / session_complete / submit_speaking_evaluation)
	// ----------------------------------------------------------

	async function handleToolCalls(toolCall) {
		const calls = toolCall.functionCalls || []
		const responses = []

		for (const call of calls) {
			const { name, args, id } = call
			console.log(`🛠️ [EnglishVoice Tool Handler] Executing tool "${name}" (callId: ${id}) with args:`, JSON.stringify(args))

			if (name === 'log_attempt') {
				const itemKey = String(args.item || '').trim().toLowerCase()
				const hasLearnerSaid = Boolean(args.learner_said && String(args.learner_said).trim())
				const noUserSpeechYet =
					state.userSpeechEpoch === 0 &&
					state.userAudioChunksCount === 0 &&
					!hasLearnerSaid
				const isBurstDuplicate =
					args.step === 'new' &&
					!hasLearnerSaid &&
					state.attemptItemsInEpoch.size >= 1 &&
					!state.attemptItemsInEpoch.has(itemKey)

				if (noUserSpeechYet || isBurstDuplicate) {
					console.warn(`🛡️ [EnglishVoice] Ignored speculative log_attempt("${args.item}") (epoch=${state.userSpeechEpoch}, burst=${isBurstDuplicate})`)
					responses.push({
						id: id || 'call_log_attempt',
						name: 'log_attempt',
						response: { output: { status: 'ignored_waiting_for_learner' } },
						scheduling: 'SILENT',
					})
					continue
				}

				try {
					const attemptEntry = {
						...args,
						recorded_at: new Date().toISOString(),
					}
					state.loggedAttempts.push(attemptEntry)
					if (itemKey) state.attemptItemsInEpoch.add(itemKey)
					state.lastAttemptEpoch = state.userSpeechEpoch

					// Persist full live audio attempt log (clear + understandable + needs_practice)
					if (getPrisma().voice_sessions?.update) {
						getPrisma().voice_sessions.update({
							where: { id: state.sessionId },
							data: { attempt_log: state.loggedAttempts },
						}).catch((err) => console.warn('[EnglishVoice] attempt_log update warning:', err.message))
					}

					const shouldSaveError =
						args.result === 'needs_practice' ||
						(args.issue && !['none', 'unclear_audio'].includes(args.issue))

					if (shouldSaveError && getPrisma().session_errors?.create) {
						const errType =
							args.issue === 'sound' || args.issue === 'stress'
								? 'sound_swap'
								: args.issue === 'missing_word' || args.issue === 'wrong_word'
									? 'word_choice'
									: 'unclear'
						await getPrisma().session_errors.create({
							data: {
								session_id: state.sessionId,
								error_type: errType,
								said: args.learner_said || args.item || '',
								correct: args.item || '',
								target_word: args.kind !== 'sentence' ? args.item || null : null,
								detail: args.sound_note || (args.issue ? `Practise (${args.step || 'work'}): ${args.issue}` : null),
								severity: args.result === 'needs_practice' ? 'blocks_understanding' : 'sounds_non_native',
								confidence: 'high',
								corrected_aloud: true,
							},
						})
					}

					sendToClient({
						type: 'attempt_logged',
						attempt: attemptEntry,
					})
				} catch (err) {
					console.error('❌ [EnglishVoice] Error logging attempt:', err)
				}

				responses.push({
					id: id || 'call_log_attempt',
					name: 'log_attempt',
					response: { output: { status: 'logged', count: state.loggedAttempts.length } },
					scheduling: 'SILENT',
				})
			} else if (name === 'log_error') {
				try {
					state.loggedErrors.push(args)

					// Persist error to database
					const savedError = await getPrisma().session_errors.create({
						data: {
							session_id: state.sessionId,
							error_type: args.type || 'grammar',
							said: args.said || '',
							correct: args.correct || '',
							target_word: args.target_word || null,
							detail: args.detail || null,
							severity: args.severity || 'sounds_non_native',
							confidence: args.confidence || 'medium',
							corrected_aloud: Boolean(args.corrected_aloud),
							learner_repeated_correctly: args.learner_repeated_correctly !== undefined ? Boolean(args.learner_repeated_correctly) : null,
						},
					})

					sendToClient({
						type: 'error_logged',
						error: {
							id: savedError.id,
							type: args.type,
							said: args.said,
							correct: args.correct,
							corrected_aloud: args.corrected_aloud,
						},
					})
				} catch (err) {
					console.error('❌ [EnglishVoice] Error saving logged error:', err)
				}

				responses.push({
					id: id || 'call_log_error',
					name: 'log_error',
					response: { output: { status: 'logged', count: state.loggedErrors.length } },
					scheduling: 'SILENT',
				})
			} else if (name === 'end_session' || name === 'session_complete') {
				const { allowed, durationSec } = canEndSession(state, args.reason)
				const totalExchanges = state.turns.length
				const isUserRequested = state.userRequestedEnd || args.reason === 'user_requested'

				// Enforce mandatory 5-minute minimum duration (300 seconds) for spoken English practice
				// Allow wrap-up only if learner explicitly requested it OR if at least 270 seconds (4.5m) have elapsed
				if (!allowed) {
					console.log(`⏳ [EnglishVoice] Premature ${name} call blocked! Duration: ${durationSec}s (< 270s / 4.5m). Instructing Gemini Live to continue practice...`)
					responses.push({
						id: id || `call_${name}`,
						name: name,
						response: {
							output: {
								status: 'continue_practice',
								instruction: `CRITICAL RULE: The session has only run for ${durationSec} seconds. Every spoken English practice session MUST last at least 5 minutes (300 seconds). Do NOT end the session yet! Continue the conversation by asking a natural follow-up question or roleplaying another realistic scenario for this topic right now.`
							}
						}
					})
					continue
				}

				state.sessionCompleted = true
				clearTimeCheck()
				console.log(`🏁 [EnglishVoice] ${name} accepted! Reason: ${args.reason || (isUserRequested ? 'user_requested' : 'completed')}, Duration: ${durationSec}s, Exchanges: ${totalExchanges}, Questions: ${args.questions_asked || state.questionCount}`)

				// Flush any pending user speech to turns
				const pendingTurn = takeUserTurn(state, FLUSH_TURN_MIN_LENGTH)
				if (pendingTurn) persistTurn(pendingTurn, 'user')

				// Calculate total user words
				const userWords = countUserWords(state)

				try {
					const prisma = getPrisma()
					flushAiStretcher()

					// Upload full conversation (user + AI) audio to S3 if chunks exist
					let uploadedAudioUrl = null
					if (!state.audioUploaded && !state.audioUploading && state.audioChunks.length > 0) {
						state.audioUploading = true
						uploadedAudioUrl = await uploadConversationAudio(state).catch((err) => {
							console.error('[EnglishVoice] Error uploading audio to S3:', err)
							return null
						}).finally(() => {
							state.audioUploading = false
						})
					}

					const summaryText =
						args.summary ||
						(state.courseType === 'gig' && args.sentence_for_today
							? `Today you practised work English. Use "${args.sentence_for_today}" at work today!`
							: '')
					const learnerDidWell =
						args.learner_did_well ||
						(Array.isArray(args.mastered) && args.mastered.length
							? `You spoke clearly on: ${args.mastered.slice(0, 3).join(', ')}`
							: '')
					const oneThingToFix =
						args.one_thing_to_fix ||
						(Array.isArray(args.to_review) && args.to_review.length
							? `Practise saying "${args.to_review[0]}" again tomorrow.`
							: '')

					// Compute structured course evaluation (Gig or Graduate) & persist inside track_preferences
					let courseEvaluation = null
					let updatedTrackPreferences = null
					const learnerTranscript = collectLearnerTranscript(state)
					const metrics = grad.computeSpeechMetrics(learnerTranscript, durationSec)

					if (state.courseType === 'gig' || state.courseType === 'graduate') {
						let currentPrefs =
							learnerProfile.trackPreferences && typeof learnerProfile.trackPreferences === 'object'
								? { ...learnerProfile.trackPreferences }
								: {}
						if (typeof prisma.learner_profiles?.findUnique === 'function') {
							const latestProf = await prisma.learner_profiles
								.findUnique({ where: { user_id: state.userId } })
								.catch(() => null)
							if (latestProf?.track_preferences && typeof latestProf.track_preferences === 'object') {
								currentPrefs = { ...latestProf.track_preferences }
							}
						}

						if (state.courseType === 'gig') {
							const nextGig = gig.applyGigResult(currentPrefs.gig, args, state.coursePlan || {})
							currentPrefs.active_course = 'gig'
							currentPrefs.gig = nextGig
							updatedTrackPreferences = currentPrefs
							courseEvaluation = {
								course: 'gig',
								role: nextGig.role,
								mastered: Array.isArray(args.mastered) ? args.mastered : [],
								toReview: Array.isArray(args.to_review) ? args.to_review : [],
								soundsToPractise: Array.isArray(args.sounds_to_practise)
									? args.sounds_to_practise
									: nextGig.soundsToPractise,
								sentenceForToday: args.sentence_for_today || nextGig.sentenceForToday || '',
								speechMetrics: metrics,
								totalMasteredCount: nextGig.mastered.length,
							}
						} else if (state.courseType === 'graduate') {
							const existingCv = currentPrefs.graduate?.cvProfile || null
							const evalOut = grad.applyGraduateResult(currentPrefs.graduate, args, state.coursePlan || {})
							currentPrefs.active_course = 'graduate'
							currentPrefs.graduate = {
								...evalOut.progress,
								...(existingCv ? { cvProfile: existingCv } : {}),
							}
							updatedTrackPreferences = currentPrefs
							courseEvaluation = {
								course: 'graduate',
								track: state.coursePlan?.track || null,
								level: evalOut.progress.level,
								lessonScore: evalOut.lessonScore,
								scores: evalOut.scores,
								readiness: evalOut.readiness,
								levelUp: evalOut.levelUp,
								languageStage: evalOut.progress.languageStage,
								toReview: Array.isArray(args.to_review) ? args.to_review : [],
								speechMetrics: metrics,
							}
						}
						state.courseEvaluation = courseEvaluation
					}

					await prisma.voice_sessions.update({
						where: { id: state.sessionId },
						data: {
							status: 'COMPLETED',
							completed_at: new Date(),
							duration_seconds: durationSec,
							words_spoken: userWords,
							questions_asked: args.questions_asked || state.questionCount || 0,
							summary_text: summaryText,
							learner_did_well: learnerDidWell,
							one_thing_to_fix: oneThingToFix,
							...(state.loggedAttempts.length > 0 ? { attempt_log: state.loggedAttempts } : {}),
							...(uploadedAudioUrl ? { audio_url: uploadedAudioUrl } : {}),
						},
					})

					// Update learner profile: total_sessions, total_minutes & track_preferences
					const durationMinutes = Math.max(1, Math.round(durationSec / 60))
					prisma.learner_profiles.upsert({
						where: { user_id: state.userId },
						update: {
							total_sessions: { increment: 1 },
							total_minutes: { increment: durationMinutes },
							current_track: state.trackKey,
							current_chapter: state.chapterKey,
							...(updatedTrackPreferences ? { track_preferences: updatedTrackPreferences } : {}),
							updated_at: new Date(),
						},
						create: {
							user_id: state.userId,
							native_language: learnerProfile.nativeLanguage || 'Hindi',
							english_level: learnerProfile.englishLevel || 'Beginner',
							total_sessions: 1,
							total_minutes: durationMinutes,
							current_track: state.trackKey,
							current_chapter: state.chapterKey,
							...(updatedTrackPreferences ? { track_preferences: updatedTrackPreferences } : {}),
						}
					}).catch(err => console.error('[EnglishVoice] Error updating learner profile:', err))

					// Log Token Usage for Live Voice Audio
					if (!state.tokensLogged) {
						state.tokensLogged = true
						const usage = estimateTokenUsage(state, 'completed')

						recordTokenUsage({
							userId: state.userId,
							featureArea: 'voice_session',
							subFeature: 'live_audio',
							provider: 'google',
							modelName: modelName(),
							promptTokens: usage.promptTokens,
							completionTokens: usage.completionTokens,
							totalTokens: usage.totalTokens,
							audioInputTokens: usage.audioInputTokens,
							audioOutputTokens: usage.audioOutputTokens,
							requestDurationMs: durationSec * 1000,
							status: 'success',
							metadata: {
								sessionId: state.sessionId,
								trackKey: state.trackKey,
								chapterKey: state.chapterKey,
								platform: sessionPlatform,
								durationSeconds: durationSec,
								questionsAsked: args.questions_asked || state.questionCount,
								wordsSpoken: userWords,
								audioUrl: uploadedAudioUrl,
								audio_input_tokens: usage.audioInputTokens,
								audio_output_tokens: usage.audioOutputTokens,
								text_input_tokens: usage.textInputTokens,
							}
						})
					}

					// Run post-session error consolidation
					consolidateSessionErrorsFn(state.sessionId).catch((err) => {
						console.error('[EnglishVoice] Error in error consolidation:', err)
					})

					// Inform client with waitForAudioDrain flag, audioUrl & structured evaluation
					sendToClient({
						type: 'session_complete',
						sessionId: state.sessionId,
						durationSeconds: durationSec,
						wordsSpoken: userWords,
						summary: summaryText,
						learnerDidWell: learnerDidWell,
						oneThingToFix: oneThingToFix,
						audioUrl: uploadedAudioUrl || null,
						courseEvaluation,
						waitForAudioDrain: true,
					})
				} catch (err) {
					console.error('❌ [EnglishVoice] Error completing voice session in DB:', err)
				}

				responses.push({
					id: id || `call_${name}`,
					name: name,
					response: { output: { status: 'completed' } },
				})
			} else if (name === 'submit_speaking_evaluation') {
				// Legacy assessment handler
				state.sessionCompleted = true
				clearTimeCheck()
				const durationSec = sessionDurationSec(state)

				try {
					const prisma = getPrisma()
					await prisma.assessment_sessions.update({
						where: { id: state.sessionId },
						data: {
							status: 'COMPLETED',
							assessment_status: 'READY',
							completed_at: new Date(),
							duration_seconds: durationSec,
							question_count: state.questionCount || 5,
							overall_score: args.overall_score || 70,
						},
					})

					await prisma.assessment_results.upsert({
						where: { session_id: state.sessionId },
						update: {
							overall_score: args.overall_score || 70,
							pronunciation_score: args.pronunciation_score || 70,
							fluency_score: args.fluency_score || 70,
							grammar_score: args.grammar_score || 70,
							vocabulary_score: args.vocabulary_score || 70,
							sentence_construction_score: args.sentence_construction_score || 70,
							comprehension_score: args.comprehension_score || 70,
							coherence_score: args.coherence_score || 70,
							conversational_score: args.conversational_score || 70,
							strengths: args.strengths || [],
							weaknesses: args.weaknesses || [],
							recommendations: args.recommendations || [],
							completed_at: new Date(),
						},
						create: {
							session_id: state.sessionId,
							overall_score: args.overall_score || 70,
							pronunciation_score: args.pronunciation_score || 70,
							fluency_score: args.fluency_score || 70,
							grammar_score: args.grammar_score || 70,
							vocabulary_score: args.vocabulary_score || 70,
							sentence_construction_score: args.sentence_construction_score || 70,
							comprehension_score: args.comprehension_score || 70,
							coherence_score: args.coherence_score || 70,
							conversational_score: args.conversational_score || 70,
							strengths: args.strengths || [],
							weaknesses: args.weaknesses || [],
							recommendations: args.recommendations || [],
							completed_at: new Date(),
						},
					})

					if (!state.tokensLogged) {
						state.tokensLogged = true
						const usage = estimateTokenUsage(state, 'completed')
						recordTokenUsage({
							userId: state.userId,
							featureArea: 'assessment',
							subFeature: 'live_audio',
							provider: 'google',
							modelName: modelName(),
							promptTokens: usage.promptTokens,
							completionTokens: usage.completionTokens,
							totalTokens: usage.totalTokens,
							audioInputTokens: usage.audioInputTokens,
							audioOutputTokens: usage.audioOutputTokens,
							requestDurationMs: durationSec * 1000,
							status: 'success',
							metadata: {
								sessionId: state.sessionId,
								platform: sessionPlatform,
								durationSeconds: durationSec,
								exitReason: 'assessment_completed',
								audio_input_tokens: usage.audioInputTokens,
								audio_output_tokens: usage.audioOutputTokens,
								text_input_tokens: usage.textInputTokens,
							},
						})
					}

					sendToClient({
						type: 'assessment_completed',
						sessionId: state.sessionId,
						overallScore: args.overall_score,
						cefrLevel: args.cefr_level,
					})
				} catch (err) {
					console.error('[EnglishVoice] Error saving legacy assessment:', err)
				}

				responses.push({
					id: id || 'call_submit_eval',
					name: 'submit_speaking_evaluation',
					response: { output: { status: 'success' } },
				})
			}
		}

		// Send tool response back to Gemini Live
		if (geminiSession && geminiSession.isOpen() && responses.length > 0) {
			geminiSession.sendToolResponse(responses)
		}
	}

	return {
		state,
		start,
		handleClientMessage,
		handleClientClose,
		handleToolCalls,
		get geminiSession() {
			return geminiSession
		},
		get completed() {
			return state.sessionCompleted
		},
	}
}

module.exports = {
	createEnglishVoiceAgent,
	LEGACY_ASSESSMENT_PROMPT,
}

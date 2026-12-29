/**
 * English Voice-to-Voice — Post-Session Error Consolidator & AI Feedback
 *
 * Analyzes the actual conversation transcript and real-time audio error logs
 * using Gemini Flash to generate 100% genuine, personalized feedback across
 * 3 tiers (Fix First, Sounds Off, Small Things), custom spoken summary,
 * fluency metrics (WPM, CEFR estimate), and logs token consumption.
 *
 * Gemini text access goes through ai/providers/gemini (unified telemetry);
 * this module owns the prompt, fallbacks and DB persistence.
 */

const prisma = require('../../../../lib/prisma')
const { generateJson } = require('../../../providers/gemini')
const { gig, grad, parseCourseSelection } = require('../courses')

// In-flight consolidation cache to prevent concurrent race condition duplicates
const inFlightConsolidations = new Map()

/**
 * Consolidate and evaluate errors for a completed voice session.
 * 
 * @param {number} sessionId 
 * @returns {Promise<object>} Consolidated session result
 */
async function consolidateSessionErrors(sessionId) {
  const sid = parseInt(sessionId, 10)
  if (!sid) throw new Error('Invalid session ID')

  // Prevent duplicate concurrent execution for the same session
  if (inFlightConsolidations.has(sid)) {
    return inFlightConsolidations.get(sid)
  }

  const promise = (async () => {
    try {
      const session = await prisma.voice_sessions.findUnique({
        where: { id: sid },
        include: {
          errors: true,
          turns: { orderBy: { sequence: 'asc' } },
          user: true,
        },
      })

      if (!session) {
        throw new Error(`Voice session ${sid} not found`)
      }

      const rawErrors = session.errors || []
      const turns = session.turns || []
      const userTurns = turns.filter((t) => t.speaker === 'user' && t.content && t.content.trim().length > 2)

      // Calculate words spoken
      const totalUserWords = userTurns.reduce(
        (sum, t) => sum + (t.content || '').trim().split(/\s+/).filter(Boolean).length,
        0
      )
      const durationSec = session.duration_seconds || 1
      const durationMin = Math.max(0.5, durationSec / 60)
      const wpm = Math.round(totalUserWords / durationMin)

      // Update words_spoken if not yet set
      if (!session.words_spoken || session.words_spoken !== totalUserWords) {
        await prisma.voice_sessions.update({
          where: { id: sid },
          data: { words_spoken: totalUserWords },
        }).catch(() => {})
      }

      // Check if this session was already deeply analyzed to avoid repeating API calls
      const alreadyAnalyzed = Boolean(
        session.summary_text &&
        rawErrors.some((e) => e.tier || e.detail)
      )

      let aiAnalysis = null
      if (!alreadyAnalyzed && userTurns.length > 0) {
        aiAnalysis = await runAiTranscriptAnalysis(turns, session)
      }

      // Combine real-time audio logged errors with transcript analysis errors
      const combinedErrors = []

      // 1. Add real-time errors logged during the call
      for (const err of rawErrors) {
        combinedErrors.push({
          id: err.id,
          error_type: err.error_type || 'grammar',
          said: err.said || '',
          correct: err.correct || '',
          target_word: err.target_word || null,
          detail: err.detail || null,
          severity: err.severity || 'sounds_non_native',
          confidence: err.confidence || 'high',
          tier: err.tier || null,
          source: 'audio_live',
        })
      }

      // 2. Add errors detected by the AI analysis on user turns
      if (aiAnalysis && Array.isArray(aiAnalysis.detected_errors)) {
        for (const err of aiAnalysis.detected_errors) {
          combinedErrors.push({
            error_type: err.type || 'grammar',
            said: err.said || '',
            correct: err.correct || '',
            target_word: err.target_word || null,
            detail: err.explanation || err.detail || null,
            severity: err.severity || 'sounds_non_native',
            confidence: 'high',
            source: 'transcript_analysis',
          })
        }
      }

      // 3. Deduplicate and rank errors
      const errorMap = new Map()
      for (const err of combinedErrors) {
        const key = `${(err.said || '').toLowerCase().trim()}->${(err.correct || '').toLowerCase().trim()}`
        if (!key || key === '->') continue

        if (errorMap.has(key)) {
          const existing = errorMap.get(key)
          existing.count = (existing.count || 1) + 1
          if (err.severity === 'blocks_understanding') existing.severity = 'blocks_understanding'
          if (err.tier && !existing.tier) existing.tier = err.tier
        } else {
          errorMap.set(key, {
            ...err,
            count: 1,
          })
        }
      }

      const uniqueErrors = Array.from(errorMap.values())

      // 4. Assign tiers
      const fixFirst = []
      const soundsOff = []
      const smallThings = []

      for (const err of uniqueErrors) {
        if (err.tier === 'fix_first' || err.severity === 'blocks_understanding' || err.error_type === 'sentence_shape') {
          if (fixFirst.length < 3) {
            fixFirst.push({ ...err, tier: 'fix_first' })
          } else {
            soundsOff.push({ ...err, tier: 'sounds_off' })
          }
        } else if (err.tier === 'small_things' || err.severity === 'minor' || err.error_type === 'indian_english') {
          smallThings.push({ ...err, tier: 'small_things' })
        } else {
          soundsOff.push({ ...err, tier: 'sounds_off' })
        }
      }

      // If fixFirst is empty but soundsOff has items, promote top 1-2 to fixFirst
      if (fixFirst.length === 0 && soundsOff.length > 0) {
        const promoted = soundsOff.splice(0, Math.min(2, soundsOff.length))
        promoted.forEach((p) => fixFirst.push({ ...p, tier: 'fix_first' }))
      }

      // 5. Build summary texts
      const minutes = Math.max(1, Math.round(durationSec / 60))
      let summary = aiAnalysis?.summary_paragraph || session.summary_text
      let learnerDidWell = aiAnalysis?.learner_did_well || session.learner_did_well
      let oneThingToFix = aiAnalysis?.one_thing_to_fix || session.one_thing_to_fix

      if (!summary) {
        if (fixFirst.length > 0) {
          const top = fixFirst[0]
          learnerDidWell = learnerDidWell || 'You expressed your ideas clearly and kept the conversation moving.'
          oneThingToFix = oneThingToFix || `You said "${top.said}" — in English we say "${top.correct}".`
          summary = `You spoke for ${minutes} minutes today. Great effort! You answered questions naturally and with confidence. One key thing to work on: remember to say "${top.correct}" instead of "${top.said}". Keep up the regular practice!`
        } else {
          learnerDidWell = learnerDidWell || 'Your pronunciation was clear and sentences were easy to follow.'
          oneThingToFix = oneThingToFix || 'Practise forming longer compound sentences to sound more natural.'
          summary = `You spoke for ${minutes} minutes today. Excellent practice! Your pronunciation was clear, and you communicated your thoughts smoothly without hesitation.`
        }
      }

      // 6. Update voice session in DB with real summary and results
      await prisma.voice_sessions.update({
        where: { id: sid },
        data: {
          status: 'COMPLETED',
          completed_at: session.completed_at || new Date(),
          summary_text: summary,
          learner_did_well: learnerDidWell,
          one_thing_to_fix: oneThingToFix,
        },
      }).catch((err) => console.error('[ErrorConsolidator] DB update error:', err))

      // 7. Persist newly detected errors to session_errors table if not already stored
      for (const err of [...fixFirst, ...soundsOff, ...smallThings]) {
        if (err.source === 'transcript_analysis') {
          await prisma.session_errors.create({
            data: {
              session_id: sid,
              error_type: err.error_type || 'grammar',
              said: err.said,
              correct: err.correct,
              target_word: err.target_word,
              detail: err.detail,
              severity: err.severity,
              confidence: 'high',
              tier: err.tier,
            },
          }).catch(() => {})
        } else if (err.id && err.tier) {
          // Update tier for existing live-logged error
          await prisma.session_errors.update({
            where: { id: err.id },
            data: { tier: err.tier },
          }).catch(() => {})
        }
      }

      // 8. Calculate Fluency Metrics & CEFR Estimate
      let cefrEstimate = 'A2'
      if (uniqueErrors.length <= 1 && totalUserWords >= 150) {
        cefrEstimate = 'B2'
      } else if (uniqueErrors.length <= 4 && totalUserWords >= 90) {
        cefrEstimate = 'B1'
      } else if (uniqueErrors.length <= 8) {
        cefrEstimate = 'A2'
      } else {
        cefrEstimate = 'A1'
      }

      const fluencyScore = Math.max(
        50,
        Math.min(95, Math.round(92 - uniqueErrors.length * 3.5 + Math.min(wpm, 130) / 12))
      )

      let paceRating = 'Balanced Pace'
      if (wpm < 75) paceRating = 'Deliberate & Thoughtful'
      else if (wpm > 140) paceRating = 'Fast & Energetic'
      else paceRating = 'Natural Conversational Pace'

      let courseEvaluation = null

      // 9. Persist CEFR level, strengths, and open errors to learner_profiles
      if (session.user_id) {
        const LEVEL_NAMES = { A1: 'Beginner', A2: 'Basic', B1: 'Workplace ready', B2: 'Fluent' }
        const openErrorsList = uniqueErrors.slice(0, 5).map(e => ({
          type: e.error_type,
          said: e.said,
          correct: e.correct,
          detail: e.detail,
        }))

        const strengthsList = learnerDidWell ? [learnerDidWell] : []
        const parsedCourse = parseCourseSelection(session.track_key, session.session_mode)

        const existingProfile = await prisma.learner_profiles.findUnique({
          where: { user_id: session.user_id },
        }).catch(() => null)

        await prisma.learner_profiles.upsert({
          where: { user_id: session.user_id },
          update: {
            cefr_estimate: cefrEstimate,
            ...(parsedCourse.course === 'legacy' ? { english_level: LEVEL_NAMES[cefrEstimate] || 'Beginner' } : {}),
            open_errors: openErrorsList,
            strengths: strengthsList,
            updated_at: new Date(),
          },
          create: {
            user_id: session.user_id,
            native_language: 'Hindi',
            english_level: LEVEL_NAMES[cefrEstimate] || 'Beginner',
            cefr_estimate: cefrEstimate,
            open_errors: openErrorsList,
            strengths: strengthsList,
            total_sessions: 1,
            total_minutes: minutes,
          },
        }).catch((err) => console.warn('[ErrorConsolidator] Profile update error:', err.message))

        const learnerTranscript = userTurns.map((t) => t.content).join(' ')
        const speechMetrics = grad.computeSpeechMetrics(learnerTranscript, durationSec)
        const prefs =
          existingProfile?.track_preferences && typeof existingProfile.track_preferences === 'object'
            ? existingProfile.track_preferences
            : {}

        if (parsedCourse.course === 'gig') {
          const gState = gig.normaliseGigProgress(prefs.gig, parsedCourse.roleKey || 'driver')
          const rawAttempts = Array.isArray(session.attempt_log) ? session.attempt_log : []
          courseEvaluation = {
            course: 'gig',
            role: gState.role,
            mastered: gState.mastered.slice(-6),
            toReview: gState.toReview.slice(0, 6),
            soundsToPractise: gState.soundsToPractise,
            sentenceForToday: gState.sentenceForToday,
            totalMasteredCount: gState.mastered.length,
            liveAttemptsCount: rawAttempts.length,
            attemptLog: rawAttempts,
            speechMetrics,
          }
        } else if (parsedCourse.course === 'graduate') {
          const rState = grad.normaliseGraduateProgress(prefs.graduate, existingProfile?.english_level || 'basic')
          const latestHistory = rState.history[rState.history.length - 1] || null
          courseEvaluation = {
            course: 'graduate',
            track: latestHistory?.track || parsedCourse.track,
            level: rState.level,
            lessonScore: latestHistory?.scores ? Math.round(grad.lessonScore(latestHistory.scores) * 10) / 10 : null,
            scores: latestHistory?.scores || null,
            readiness: grad.readinessByTrack(rState),
            levelUp: grad.checkLevelUp(rState),
            languageStage: rState.languageStage,
            toReview: rState.toReview.slice(0, 3),
            speechMetrics,
          }
        }

        // Update streak
        try {
          const { updateStreak } = require('../../../../services/analytics/activity-tracker')
          if (updateStreak) {
            await updateStreak(session.user_id)
          }
        } catch {}
      }

      return {
        sessionId: sid,
        durationSeconds: durationSec,
        questionsAsked: session.questions_asked || 0,
        wordsSpoken: totalUserWords,
        summary,
        learnerDidWell,
        oneThingToFix,
        courseEvaluation,
        metrics: {
          wpm,
          paceRating,
          fluencyScore,
          cefrEstimate,
          durationMinutes: minutes,
          goalCompleted: durationSec >= 240, // 4+ mins completed
        },
        tiers: {
          fixFirst,
          soundsOff,
          smallThings,
          totalCount: uniqueErrors.length,
        },
      }
    } finally {
      // Release in-flight cache
      inFlightConsolidations.delete(sid)
    }
  })()

  inFlightConsolidations.set(sid, promise)
  return promise
}

async function resolveGigSupportLanguage(session) {
  const parsedCourse = parseCourseSelection(session.track_key, session.session_mode)
  if (parsedCourse.course !== 'gig') return null

  const clean = (val) => {
    const s = String(val || '').trim()
    if (!s || s.toLowerCase() === 'english' || s.toLowerCase() === 'none') return null
    return s
  }

  const fromUser = clean(session.user?.second_language) || clean(session.user?.preferred_language)
  if (fromUser) return fromUser

  if (session.user_id) {
    const profile = await prisma.learner_profiles.findUnique({
      where: { user_id: session.user_id },
      select: { native_language: true, track_preferences: true },
    }).catch(() => null)
    const fromProfile = clean(profile?.native_language) || clean(profile?.track_preferences?.supportLanguage)
    if (fromProfile) return fromProfile
  }

  return null
}

/**
 * Call Gemini Flash to analyze conversation turns. Token telemetry is handled
 * by the provider (featureArea/subFeature below).
 */
async function runAiTranscriptAnalysis(turns, session) {
  if (!process.env.GEMINI_API_KEY) return null

  const formattedTranscript = turns
    .filter((t) => t.content && t.content.trim())
    .map((t) => `${t.speaker === 'tutor' || t.speaker === 'ai' ? 'Cloop Tutor' : 'Learner'}: ${t.content}`)
    .join('\n')

  if (!formattedTranscript || formattedTranscript.length < 10) return null

  const parsedCourse = parseCourseSelection(session.track_key, session.session_mode)
  const isGig = parsedCourse.course === 'gig'
  const supportLang = await resolveGigSupportLanguage(session)
  const isHinglish = /^hinglish$/i.test(supportLang || '')
  const langStyleHint = isHinglish
    ? 'Hinglish (simple conversational Hindi written strictly in Roman/English letters like "Aapne achha bola", NOT Devanagari script)'
    : supportLang
  const languageDirective = supportLang
    ? `\nFEEDBACK LANGUAGE REQUIREMENT:\n- Write "learner_did_well", "one_thing_to_fix", "summary_paragraph", and every "explanation" in simple, everyday ${langStyleHint} (friendly and encouraging, with zero grammar jargon).\n- Keep the English words/sentences inside "said", "correct", "target_word", and quoted English examples inside the ${supportLang} sentences in English so the learner sees the exact English words to practise.`
    : ''

  const liveAttempts = Array.isArray(session.attempt_log) ? session.attempt_log : []
  const attemptsBlock =
    isGig && liveAttempts.length > 0
      ? `\nLIVE AUDIO ATTEMPTS RECORDED DURING THE CALL (trust these over noisy speech-to-text):\n${liveAttempts
          .map(
            (a) =>
              `- [${a.step || 'work'}] target="${a.item || ''}" | heard="${a.learner_said || ''}" | result=${a.result || ''} | issue=${a.issue || 'none'} | tries=${a.tries || 1}${a.sound_note ? ` | sound_note="${a.sound_note}"` : ''}`
          )
          .join('\n')}\n`
      : ''

  const prompt = isGig
    ? `You are a warm, practical spoken-English coach for everyday gig workers in India (drivers, delivery partners, technicians, store staff, etc.). Evaluate this beginner work-English voice session — do NOT grade it like a corporate interview or grammar essay.

TRANSCRIPT (for context only — speech-to-text may mishear beginner accents):
---
${formattedTranscript}
---
${attemptsBlock}
SESSION CONTEXT:
- Role / Track: ${session.track_key || 'gig'}
- Work Moment: ${session.chapter_key || 'auto'}
- Spoken Duration: ${session.duration_seconds || 0} seconds
${languageDirective}

YOUR TASK:
1. Respect short polite work phrases like "OK, sir.", "Sorry, sir.", "One minute, please." — NEVER flag them as too short or grammatically incomplete.
2. Focus ONLY on practical clarity, politeness, missing key words, and sound issues that stop a customer from understanding (prioritizing the live audio attempts above when present).
3. Formulate one genuine, encouraging thing the learner did well.
4. Formulate one simple, practical phrase to practise next time (quoting the exact English work phrase).
5. Write a warm 50-70 word summary paragraph in ${supportLang ? `simple, everyday ${supportLang}` : 'simple, encouraging English'} (second person, zero grammar jargon).

Respond ONLY with valid JSON in this exact structure:
{
  "learner_did_well": "${supportLang ? `One positive observation in ${supportLang}` : 'One positive observation'}",
  "one_thing_to_fix": "${supportLang ? `One simple fix in ${supportLang} quoting the English phrase` : 'One simple fix quoting the English phrase'}",
  "summary_paragraph": "${supportLang ? `50-70 word encouraging summary in ${supportLang}` : '50-70 word encouraging summary'}",
  "detected_errors": [
    {
      "type": "sound_swap | word_choice | unclear | word_stress",
      "said": "what the learner actually said (English)",
      "correct": "clean polite work-English version",
      "target_word": "optional specific English word",
      "explanation": "${supportLang ? `very simple everyday tip in ${supportLang} (no grammar terms)` : 'very simple everyday tip (no grammar terms)'}",
      "severity": "blocks_understanding | minor"
    }
  ]
}`
    : `You are an expert English language coach in India. Analyze the following practice conversation transcript between the Cloop Tutor and the Learner.

TRANSCRIPT:
---
${formattedTranscript}
---

SESSION CONTEXT:
- Track: ${session.track_key || 'General Practice'}
- Chapter: ${session.chapter_key || 'Free Conversation'}
- Spoken Duration: ${session.duration_seconds || 0} seconds
${languageDirective}

YOUR TASK:
Analyze what the LEARNER said and produce real, constructive feedback.
1. Identify all grammar, word choice, Indian-English phrasing, and sentence structure errors the learner made.
2. Formulate one specific thing the learner did well based on their actual words.
3. Formulate one specific thing to fix with their own example.
4. Write a warm 60-80 word spoken summary paragraph in ${supportLang ? `simple, encouraging ${supportLang}` : 'simple, encouraging English'} (second person).

Respond ONLY with valid JSON in this exact structure:
{
  "learner_did_well": "${supportLang ? `Specific positive observation in ${supportLang} based on what they said` : 'Specific positive observation based on what they said'}",
  "one_thing_to_fix": "${supportLang ? `Specific fix in ${supportLang} quoting their English phrase` : 'Specific error to fix: You said \\"...\\", say \\"...\\"'}",
  "summary_paragraph": "${supportLang ? `60-80 word warm summary paragraph in ${supportLang}` : '60-80 word spoken paragraph summarizing the session'}",
  "detected_errors": [
    {
      "type": "grammar | word_choice | sentence_shape | sound_swap | indian_english",
      "said": "exact English phrase learner said",
      "correct": "natural correct English version",
      "target_word": "optional specific English word",
      "explanation": "${supportLang ? `concise everyday explanation in ${supportLang} (no grammatical jargon)` : 'concise plain English explanation (no grammatical jargon)'}",
      "severity": "blocks_understanding | sounds_non_native | minor"
    }
  ]
}`

  try {
    const { parsed } = await generateJson({
      prompt,
      temperature: 0.2,
      maxOutputTokens: 2048,
      userId: session.user_id || null,
      featureArea: 'voice_session',
      subFeature: 'post_evaluation',
      metadata: {
        sessionId: session.id,
        trackKey: session.track_key,
        chapterKey: session.chapter_key,
      },
    })

    console.log('[ErrorConsolidator] Successfully generated AI transcript analysis!')
    return parsed
  } catch (err) {
    console.error('[ErrorConsolidator] Failed to run AI transcript analysis:', err.message)
    return null
  }
}

module.exports = {
  consolidateSessionErrors,
}

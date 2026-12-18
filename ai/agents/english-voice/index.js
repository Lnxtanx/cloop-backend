/**
 * English Voice-to-Voice Agent
 *
 * Cloop's spoken-English tutor over Gemini Live duplex audio:
 *   - Track/chapter scene practices with real-time error logging
 *   - Post-session wrap-up report, conversation recording, telemetry
 *   - Legacy Eva speaking assessment (same transport, 5-question flow)
 *
 * Usage:
 *   const { createEnglishVoiceAgent } = require('../agents/english-voice')
 *   const agent = createEnglishVoiceAgent({ session, learnerProfile, client })
 *   await agent.start()
 *   agent.handleClientMessage(parsed)
 *   agent.handleClientClose()
 */

const { createEnglishVoiceAgent, LEGACY_ASSESSMENT_PROMPT } = require('./agent')
const {
	buildSessionPrompt,
	sanitizePrompt,
	paceForLevel,
	COURSE_CATALOG,
	GIG_TOOLS,
	GRAD_TOOLS,
	resolveLocalLanguage,
	resolveSpeakingRate,
	SPEAKING_RATES,
	speechLanguageCode,
	isBilingual,
	startingLanguageStage,
	nextLanguageStage,
	languageMixBlock,
	SPEECH_SPEEDS,
} = require('./prompts')
const courses = require('./courses')
const { LOG_ERROR_TOOL, ERROR_TYPES, ERROR_CATEGORIES } = require('./tools/voice-tools')
const { LEGACY_EVALUATION_TOOL } = require('./tools/legacy-assessment-tools')
const pcm = require('./audio/pcm')
const { createPcmTimeStretcher } = require('./audio/time-stretch')
const { uploadConversationAudio } = require('./audio/upload')
const sessionState = require('./state/session-state')
const { consolidateSessionErrors, processAssessment, DIMENSION_WEIGHTS, DIMENSIONS } = require('./evaluation')
const { getFluencyDashboardData, evaluateLearnerLevel, LEVEL_METADATA } = require('./reporting/dashboard')

module.exports = {
	createEnglishVoiceAgent,
	LEGACY_ASSESSMENT_PROMPT,

	// Prompts & course data
	buildSessionPrompt,
	sanitizePrompt,
	paceForLevel,
	COURSE_CATALOG,
	courses,
	resolveLocalLanguage,
	resolveSpeakingRate,
	SPEAKING_RATES,
	speechLanguageCode,
	isBilingual,
	startingLanguageStage,
	nextLanguageStage,
	languageMixBlock,
	SPEECH_SPEEDS,

	// Tool declarations
	LOG_ERROR_TOOL,
	GIG_TOOLS,
	GRAD_TOOLS,
	ERROR_TYPES,
	ERROR_CATEGORIES,
	LEGACY_EVALUATION_TOOL,

	// Audio + state helpers
	pcm,
	createPcmTimeStretcher,
	uploadConversationAudio,
	sessionState,

	// Post-session evaluation
	consolidateSessionErrors,
	processAssessment,
	DIMENSION_WEIGHTS,
	DIMENSIONS,

	// Fluency dashboard aggregation
	getFluencyDashboardData,
	evaluateLearnerLevel,
	LEVEL_METADATA,
}

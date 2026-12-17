/**
 * Two-Course English Curriculum, Evaluation Engine & Agent Integration Tests
 *
 * Run: node --test ai/agents/english-voice/courses/courses.test.js
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const { createEnglishVoiceAgent } = require('../agent')
const { GIG_TOOLS, GRAD_TOOLS } = require('../tools/voice-tools')
const { canEndSession, createSessionState } = require('../state/session-state')
const {
  resolveLocalLanguage,
  isBilingual,
  nextLanguageStage,
  speechLanguageCode,
} = require('../prompts/language-ladder')
const { gig, grad, parseCourseSelection } = require('./index')

function createFakeGeminiSession() {
  const calls = { clientContent: [], toolResponses: [], close: [] }
  return {
    calls,
    connect: async () => true,
    isOpen: () => true,
    sendAudio: () => {},
    sendClientContent: (text) => calls.clientContent.push(text),
    sendToolResponse: (responses) => calls.toolResponses.push(responses),
    close: (code, reason) => calls.close.push({ code, reason }),
  }
}

function createFakePrisma(initialPrefs = {}) {
  const calls = []
  const profileRow = {
    user_id: 7,
    native_language: 'Hindi',
    second_language: 'Marathi',
    english_level: 'Beginner',
    track_preferences: initialPrefs,
  }
  const db = {
    voice_sessions: {
      update: async (args) => { calls.push({ model: 'voice_sessions', op: 'update', args }); return {} },
    },
    voice_session_turns: {
      create: async (args) => { calls.push({ model: 'voice_session_turns', op: 'create', args }); return { id: 1 } },
    },
    session_errors: {
      create: async (args) => { calls.push({ model: 'session_errors', op: 'create', args }); return { id: 2 } },
    },
    learner_profiles: {
      findUnique: async () => profileRow,
      upsert: async (args) => { calls.push({ model: 'learner_profiles', op: 'upsert', args }); return {} },
    },
  }
  return { db, calls }
}

test('language ladder respects secondLanguage and treats "None" as English-only', () => {
  assert.equal(resolveLocalLanguage({ secondLanguage: 'Konkani' }), 'Konkani')
  assert.equal(isBilingual({ secondLanguage: 'Marathi' }), true)
  assert.equal(resolveLocalLanguage({ secondLanguage: 'None', nativeLanguage: 'Hindi' }), null)
  assert.equal(isBilingual({ secondLanguage: 'None', nativeLanguage: 'Hindi' }), false)
  assert.equal(speechLanguageCode('Konkani'), 'kok-IN')
  assert.equal(speechLanguageCode('None'), 'en-IN')

  const hold = nextLanguageStage({ stage: 1, streak: 0 }, { english_comprehension: 'strong', local_language_reliance: 'low' })
  assert.deepEqual(hold, { stage: 1, streak: 1 })
  const promoted = nextLanguageStage(hold, { english_comprehension: 'strong', local_language_reliance: 'low' })
  assert.deepEqual(promoted, { stage: 2, streak: 0 })
  const back = nextLanguageStage(promoted, { english_comprehension: 'struggled', local_language_reliance: 'high' })
  assert.deepEqual(back, { stage: 1, streak: 0 })
})

test('gig course plans lessons, uses secondLanguage, and merges mastered + review state', () => {
  const plan1 = gig.planGigSession('driver', {})
  assert.equal(plan1.role, 'driver')
  assert.equal(plan1.firstTime, true)
  assert.equal(plan1.newSentences.length, 3)

  const promptMarathi = gig.buildGigSystemPrompt('driver', { name: 'Raju', secondLanguage: 'Marathi' }, plan1)
  assert.match(promptMarathi, /\*\*Marathi\*\*/)

  const promptEngOnly = gig.buildGigSystemPrompt('driver', { name: 'Raju', secondLanguage: 'None' }, plan1)
  assert.match(promptEngOnly, /English-only support/)

  const next = gig.applyGigResult(
    { mastered: ['I'], toReview: ['existing_unreached', 'Thank you.'] },
    {
      mastered: [...plan1.newSentences.slice(0, 2), 'Thank you.'],
      to_review: ['OTP'],
      sounds_to_practise: ['can / cannot', 'fifteen / fifty'],
      sentence_for_today: 'I am at the pickup point.',
    },
    plan1
  )

  assert.equal(next.lessonsDone, 1)
  assert.ok(next.mastered.includes('Thank you.'))
  assert.ok(next.toReview.includes('existing_unreached'))
  assert.ok(next.toReview.includes('OTP'))
  assert.equal(next.toReview.includes('Thank you.'), false)
  assert.equal(next.sentenceForToday, 'I am at the pickup point.')
  assert.deepEqual(next.soundsToPractise, ['can / cannot', 'fifteen / fifty'])
})

test('graduate course CV keyword fallback, readiness scoring, and thin-CV level promotion', () => {
  const cv = grad.normaliseCvProfile({}, 'Priya Sharma B.Tech Computer Science Python React internship')
  assert.deepEqual(cv.target, { sector: 'it', role: 'software_trainee' })
  assert.equal(cv.targetSource, 'keywords')

  const plan = grad.planGraduateSession(null, cv, { name: 'Priya', level: 'basic' })
  assert.equal(plan.track, 'interview')
  assert.equal(plan.level, 'basic')
  assert.ok(plan.items.length >= 1)

  const evalRes = grad.applyGraduateResult(
    null,
    {
      items_done: plan.items.map((x) => x.id),
      task_completed: true,
      scores: { content: 4, structure: 4, fluency: 4, accuracy: 4 },
      to_review: ['I graduated in 2025.'],
      english_comprehension: 'strong',
      local_language_reliance: 'low',
    },
    plan
  )

  assert.equal(evalRes.lessonScore, 4)
  assert.equal(evalRes.readiness.interview, 75)
  assert.equal(evalRes.progress.languageStageStreak, 1)
  assert.equal(evalRes.levelUp.ready, false)

  // Thin-CV promotion should still work when all available items at level are mastered
  const promoState = {
    level: 'basic',
    available: { interview: 1, meetings: 1, roles: 1 },
    mastered: ['interview:tell_me_basic', 'meetings:standup', 'roles:it.software_trainee.standup_update'],
    history: [{ level: 'basic', track: 'interview', scores: { content: 4, structure: 4, fluency: 4, accuracy: 4 } }],
  }
  const check = grad.checkLevelUp(promoState)
  assert.equal(check.ready, true)
  assert.equal(check.next, 'intermediate')
  const promoted = grad.promoteLevel(promoState)
  assert.equal(promoted.level, 'intermediate')

  const metrics = grad.computeSpeechMetrics('Umm I basically built a React app and actually deployed it', 10)
  assert.equal(metrics.words, 11)
  assert.equal(metrics.wordsPerMinute, 66)
  assert.deepEqual(metrics.fillers, { umm: 1, basically: 1, actually: 1 })
})

test('session-state allows learner_stopped early exit before 270s lock', () => {
  const s = createSessionState({ sessionId: 1, userId: 1, startedAt: new Date() })
  assert.equal(canEndSession(s, 'learner_stopped').allowed, true)
  assert.equal(canEndSession(s, 'finished').allowed, false)
})

test('agent dispatches GIG_TOOLS (log_attempt + end_session) and persists gig evaluation', async () => {
  assert.deepEqual(parseCourseSelection('gig_role_delivery'), { course: 'gig', roleKey: 'delivery', track: null })

  const { db, calls } = createFakePrisma({ active_course: 'gig', gig: { role: 'delivery' } })
  const sent = []
  let captured = null
  const gemini = createFakeGeminiSession()

  const agent = createEnglishVoiceAgent({
    session: { sessionId: 55, userId: 7, userName: 'Ravi', isVoiceSession: true, trackKey: 'gig_role_delivery', chapterKey: 'auto', mode: 'gig' },
    learnerProfile: { name: 'Ravi', secondLanguage: 'Hindi', trackPreferences: { active_course: 'gig', gig: { role: 'delivery' } } },
    client: { send: (p) => sent.push(p), close: () => {} },
    deps: {
      prisma: db,
      createLiveSession: (opts) => { captured = opts; return gemini },
      recordTokenUsage: () => {},
      uploadConversationAudio: async () => null,
      consolidateSessionErrors: async () => {},
      timeCheckMs: 0,
    },
  })

  await agent.start()
  assert.equal(captured.tools[0], GIG_TOOLS)

  await captured.callbacks.onToolCall({
    functionCalls: [{
      id: 'att-1',
      name: 'log_attempt',
      args: { item: 'Delivery at the gate.', kind: 'sentence', step: 'new', learner_said: 'Delivery gate', result: 'needs_practice', issue: 'missing_word' },
    }],
  })
  assert.equal(gemini.calls.toolResponses[0][0].name, 'log_attempt')
  assert.ok(sent.some((m) => m.type === 'attempt_logged'))
  assert.ok(calls.some((c) => c.model === 'session_errors' && c.op === 'create'))

  await captured.callbacks.onToolCall({
    functionCalls: [{
      id: 'end-1',
      name: 'end_session',
      args: { reason: 'learner_stopped', mastered: ['OK, sir.'], to_review: ['OTP'], sounds_to_practise: ['gate'], sentence_for_today: 'I am at the gate with your order.', summary: 'Good start.' },
    }],
  })

  const completeMsg = sent.find((m) => m.type === 'session_complete')
  assert.ok(completeMsg)
  assert.equal(completeMsg.courseEvaluation.course, 'gig')
  assert.equal(completeMsg.courseEvaluation.sentenceForToday, 'I am at the gate with your order.')
  const profileUpsert = calls.find((c) => c.model === 'learner_profiles' && c.op === 'upsert')
  assert.ok(profileUpsert.args.update.track_preferences.gig.mastered.length >= 1)
})

test('agent dispatches GRAD_TOOLS and computes readiness + levelUp on end_session', async () => {
  const { db } = createFakePrisma({ active_course: 'graduate' })
  const sent = []
  let captured = null
  const gemini = createFakeGeminiSession()

  const agent = createEnglishVoiceAgent({
    session: { sessionId: 56, userId: 7, userName: 'Neha', isVoiceSession: true, trackKey: 'grad_interview', chapterKey: 'auto', mode: 'graduate' },
    learnerProfile: { name: 'Neha', secondLanguage: 'Hindi', englishLevel: 'basic', trackPreferences: { active_course: 'graduate' } },
    client: { send: (p) => sent.push(p), close: () => {} },
    deps: {
      prisma: db,
      createLiveSession: (opts) => { captured = opts; return gemini },
      recordTokenUsage: () => {},
      uploadConversationAudio: async () => null,
      consolidateSessionErrors: async () => {},
      timeCheckMs: 0,
    },
  })

  await agent.start()
  assert.equal(captured.tools[0], GRAD_TOOLS)

  await captured.callbacks.onToolCall({
    functionCalls: [{
      id: 'end-2',
      name: 'end_session',
      args: {
        reason: 'learner_stopped',
        items_done: agent.state.coursePlan.items.map((x) => x.id),
        task_completed: true,
        scores: { content: 4, structure: 4, fluency: 3, accuracy: 4 },
        learner_did_well: 'Clear introduction.',
        one_thing_to_fix: 'Use past tense.',
        to_review: ['I graduated in 2025.'],
        english_comprehension: 'strong',
        local_language_reliance: 'low',
        summary: 'Strong first interview session.',
      },
    }],
  })

  const completeMsg = sent.find((m) => m.type === 'session_complete')
  assert.ok(completeMsg)
  assert.equal(completeMsg.courseEvaluation.course, 'graduate')
  assert.equal(completeMsg.courseEvaluation.track, 'interview')
  assert.ok(completeMsg.courseEvaluation.readiness.interview > 0)
})

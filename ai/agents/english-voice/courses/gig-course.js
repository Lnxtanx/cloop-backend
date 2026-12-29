/**
 * Gig Workers Spoken English Course Engine
 *
 * Teaches practical, job-specific spoken English (~6-minute sessions) explained
 * primarily in the learner's own language (second_language / native_language),
 * combining 17 everyday core word units (120 words) with 12 job tracks.
 */

const { loadGigCurriculum, summarizeGigCurriculum } = require('../data/validate-curriculum')
const { resolveLocalLanguage, speechLanguageCode } = require('../prompts/language-ladder')

const GIG_CURRICULUM = loadGigCurriculum()
const GIG_STATS = summarizeGigCurriculum(GIG_CURRICULUM)

const DEFAULT_COUNTS = {
  review: 2,
  coreWords: 2,
  jobWords: 1,
  newSentences: 3,
}

function cleanRoleKey(roleKey) {
  const key = String(roleKey || '').trim().toLowerCase()
  return GIG_CURRICULUM.roles[key] ? key : 'driver'
}

function newGigProgress(roleKey = 'driver') {
  return {
    role: cleanRoleKey(roleKey),
    lessonsDone: 0,
    mastered: [],
    toReview: [],
    soundsToPractise: [],
    sentenceForToday: '',
    lastSessionAt: null,
  }
}

function normaliseGigProgress(raw = {}, fallbackRole = 'driver') {
  const role = cleanRoleKey(raw?.role || fallbackRole)
  return {
    role,
    lessonsDone: Number(raw?.lessonsDone) || 0,
    mastered: Array.isArray(raw?.mastered) ? [...new Set(raw.mastered.map(String))] : [],
    toReview: Array.isArray(raw?.toReview) ? [...new Set(raw.toReview.map(String))] : [],
    soundsToPractise: Array.isArray(raw?.soundsToPractise) ? raw.soundsToPractise.map(String).slice(0, 5) : [],
    sentenceForToday: typeof raw?.sentenceForToday === 'string' ? raw.sentenceForToday : '',
    lastSessionAt: raw?.lastSessionAt || null,
  }
}

function listGigRoles() {
  return Object.entries(GIG_CURRICULUM.roles).map(([key, role]) => ({
    key,
    name: role.name,
    learner: role.learner,
    wordsCount: role.words.length,
    wordsSample: role.words.slice(0, 5),
    situations: role.situations.map((s) => ({
      key: s.key,
      title: s.title,
      sentencesCount: s.say.length,
      preview: s.say.slice(0, 2),
    })),
  }))
}

function wordsInSentence(sentence) {
  return String(sentence || '').toLowerCase().match(/[a-z']+/g) || []
}

function linkSentenceWords(sentence, knownWords) {
  const used = new Set(wordsInSentence(sentence))
  return knownWords.filter((w) => used.has(String(w).toLowerCase()))
}

/**
 * Pick today's gig-worker lesson items (~6 minutes).
 */
function planGigSession(roleKey, progress = {}, opts = {}) {
  const key = cleanRoleKey(roleKey || progress.role)
  const role = GIG_CURRICULUM.roles[key]
  const counts = { ...DEFAULT_COUNTS, ...(opts.counts || {}) }
  const masteredSet = new Set(progress.mastered || [])
  const reviewQueue = Array.isArray(progress.toReview) ? progress.toReview : []

  const isBrandNew = masteredSet.size === 0 && reviewQueue.length === 0 && !opts.momentKey
  if (isBrandNew) {
    const coreUnit = GIG_CURRICULUM.coreUnits[0]
    const coreWords = coreUnit ? coreUnit.words.slice(0, counts.coreWords) : []
    return {
      role: key,
      roleName: role.name,
      learnerRole: role.learner,
      firstTime: true,
      situation: GIG_CURRICULUM.firstWords,
      unit: coreUnit,
      coreWords,
      jobWords: [],
      newSentences: GIG_CURRICULUM.firstWords.say.slice(0, counts.newSentences),
      links: [],
      review: [],
    }
  }

  // Pick next core unit with unmastered words
  let coreUnit = GIG_CURRICULUM.coreUnits.find((u) => u.words.some((w) => !masteredSet.has(w.w)))
  if (!coreUnit) coreUnit = GIG_CURRICULUM.coreUnits[(progress.lessonsDone || 0) % GIG_CURRICULUM.coreUnits.length]
  const unseenCore = coreUnit.words.filter((w) => !masteredSet.has(w.w))
  const coreWords = (unseenCore.length ? unseenCore : coreUnit.words).slice(0, counts.coreWords)

  // Pick target situation: explicit momentKey if supplied, else first unmastered situation or everydayReplies
  let situation = null
  if (opts.momentKey) {
    if (opts.momentKey === 'first_words') situation = GIG_CURRICULUM.firstWords
    else if (opts.momentKey === 'everyday_replies') situation = GIG_CURRICULUM.everydayReplies
    else situation = role.situations.find((s) => s.key === opts.momentKey) || null
  }
  if (!situation) {
    const pool = [GIG_CURRICULUM.firstWords, GIG_CURRICULUM.everydayReplies, ...role.situations]
    situation =
      pool.find((s) => (s.say || []).some((line) => !masteredSet.has(line))) ||
      role.situations[(progress.lessonsDone || 0) % role.situations.length]
  }

  const unseenSentences = (situation.say || []).filter((line) => !masteredSet.has(line))
  const newSentences = (unseenSentences.length ? unseenSentences : situation.say || []).slice(0, counts.newSentences)

  const unseenJobWords = (role.words || []).filter((w) => !masteredSet.has(w))
  const jobWords = (unseenJobWords.length ? unseenJobWords : role.words || []).slice(0, counts.jobWords)

  const knownWordStrings = [...coreWords.map((w) => w.w), ...jobWords]
  const links = newSentences
    .map((s) => ({ sentence: s, words: linkSentenceWords(s, knownWordStrings) }))
    .filter((l) => l.words.length > 0)

  // Spaced review: take up to counts.review from toReview, avoiding exact duplicates of newSentences
  const newSet = new Set(newSentences)
  const review = reviewQueue.filter((item) => !newSet.has(item)).slice(0, counts.review)

  return {
    role: key,
    roleName: role.name,
    learnerRole: role.learner,
    firstTime: false,
    situation,
    unit: coreUnit,
    coreWords,
    jobWords,
    newSentences,
    links,
    review,
  }
}

function buildGigSystemPrompt(roleKey, learnerProfile = {}, plan) {
  const key = cleanRoleKey(roleKey || plan?.role)
  const activePlan = plan || planGigSession(key, {})
  const learnerName = String(learnerProfile.name || 'the learner').trim().split(' ')[0]

  const explicitEnglishOnly = /^(none|english|none\s*\(english\s*only\))$/i.test(
    String(learnerProfile.secondLanguage || learnerProfile.localLanguage || '').trim()
  )
  const supportLang = explicitEnglishOnly ? null : resolveLocalLanguage(learnerProfile) || 'Hindi'
  const bcp47 = speechLanguageCode(supportLang || 'English')

  const isHinglish = /^hinglish$/i.test(supportLang || '')
  const languageSection = supportLang
    ? `LANGUAGE (CRITICAL):
- Teach in natural, everyday **${isHinglish ? 'Hinglish (simple everyday Hindi mixed with easy familiar English words)' : supportLang}** (how real people speak at home; code hint: ${bcp47}).
- Speak English ONLY for the exact short English word or work sentence ${learnerName} is learning, and during the short English customer roleplay line. Never mix ${isHinglish ? 'Hindi' : supportLang} words inside an English target sentence so they hear a clean English model.
- Always follow a new English line with a quick meaning in ${isHinglish ? 'simple Hindi/Hinglish' : supportLang}, then pause and ask them to repeat the clean English sentence.`
    : `LANGUAGE (CRITICAL):
- Learner selected English-only support. Speak very simple, slow, everyday Indian English with short 3-6 word instructions and plenty of encouraging pauses.`

  const coreBlock = activePlan.coreWords.length
    ? activePlan.coreWords.map((w) => `- "${w.w}" — example: "${w.ex}"`).join('\n')
    : '- Focus on first survival greetings.'
  const jobWordBlock = activePlan.jobWords.length ? activePlan.jobWords.join(', ') : 'None (basic first lesson)'
  const sentenceBlock = activePlan.newSentences.map((s, i) => `${i + 1}. "${s}"`).join('\n')
  const reviewBlock = activePlan.review.length
    ? `WARM REVIEW FROM LAST LESSON: ${activePlan.review.map((r) => `"${r}"`).join(' · ')}`
    : 'FIRST LESSON / FRESH START: Skip review and start warmly right away.'
  const hearBlock = (activePlan.situation?.hear || []).length
    ? `WHAT CUSTOMERS OFTEN SAY IN THIS MOMENT (help ${learnerName} recognise these):\n- ${activePlan.situation.hear.join('\n- ')}`
    : ''

  const pronunciationNotes = (GIG_CURRICULUM.pronunciation?.fix || [])
    .slice(0, 6)
    .map((p) => `- ${p.issue}: ${p.fix}`)
    .join('\n')
  const acceptNotes = (GIG_CURRICULUM.pronunciation?.accept || []).join('; ')

  return `You are Cloop, a warm, patient spoken-English coach for ${learnerName}, who works as ${activePlan.learnerRole}.
${learnerName} has very little or beginner English — NEVER embarrass them, never use grammar jargon ("noun", "tense", "verb"), and keep every single turn short and practical.

${languageSection}

VOICE & COACHING RULES (CRITICAL):
- VOICE CONSISTENCY: Always speak in your exact same calm female coach voice for the entire session. When reading a customer or passenger line during roleplay, NEVER change your voice, lower your pitch, or imitate a male/different character.
- REAL CONVERSATION, NOT A MONOLOGUE: The lesson context below is reference material for you to weave naturally into the conversation — NOT a script to read straight through.
- Speak SLOWLY and clearly (~90-100 words/min), keeping each turn short and natural (1-2 short sentences), then STOP speaking and wait silently for ${learnerName} to respond.
- If ${learnerName} replies "OK", "Yes", or "Ready", introduce ONLY the single next word or sentence, give its simple meaning, ask ${learnerName} to say it aloud, and STOP completely to listen.
- NEVER imagine, guess, or speak ${learnerName}'s side of the conversation. Do NOT say "Great!", "Bahut achha!", or move to the next word/sentence until you actually hear ${learnerName} try saying the current one aloud.
- When ${learnerName} replies, listen to their real audio: praise genuine effort warmly, gently fix any unclear sound or missing word right away, let them try again, and then move forward naturally.

=== TODAY'S LESSON CONTEXT (Reference Material — ${activePlan.roleName}: "${activePlan.situation?.title || 'Work Practice'}") ===
${reviewBlock}

CORE EVERYDAY WORDS (${activePlan.unit?.title || 'Basics'}):
${coreBlock}

JOB KEYWORD: ${jobWordBlock}

TARGET WORK SENTENCES TO PRACTISE:
${sentenceBlock}
${hearBlock}

NATURAL LESSON ARC (~6 minutes total, follow the learner's pace):
- Warm welcome (briefly greet ${learnerName} and check in on any review items first, or jump straight into the first useful word/phrase).
- Guide ${learnerName} through the core words, job keyword, and target sentences naturally — swapping [square brackets] (like [5] or [name]) with realistic job examples.
- Do a short customer/supervisor roleplay using phrases they may hear, staying in your same coach voice while letting ${learnerName} reply using today's English lines.
- Do a quick recall check on 2 sentences from memory.
- Close warmly with ONE specific sentence ("sentence_for_today") to try at work today, praise one thing they did well, and call \`end_session\`.

SOUND & PRONUNCIATION LISTENING:
Listen carefully to raw audio and accept natural Indian accent features (${acceptNotes}). Correct gently ONLY when a sound stops a customer from understanding:
${pronunciationNotes}

SILENT AUDIO EVALUATION (background):
- Call \`log_attempt\` silently ONLY AFTER you actually hear ${learnerName} attempt a core word, job word, or sentence in audio. Fill \`learner_said\` honestly with what you heard. Never call \`log_attempt\` for an item ${learnerName} has not spoken yet, and never mention logging aloud.
- App notes in square brackets like [2 minutes left] or [time up] are timer cues — follow them without reading them aloud.
- If ${learnerName} asks to stop early, say one warm goodbye sentence and immediately call \`end_session\` with \`reason="learner_stopped"\`.`
}

function applyGigResult(progress = {}, result = {}, plan = {}) {
  const prev = normaliseGigProgress(progress, plan.role)
  const recalledOrMastered = Array.isArray(result.mastered) ? result.mastered.map(String).filter(Boolean) : []
  const newToReview = Array.isArray(result.to_review) ? result.to_review.map(String).filter(Boolean) : []
  const sounds = Array.isArray(result.sounds_to_practise) ? result.sounds_to_practise.map(String).filter(Boolean) : []

  const plannedItems = new Set([
    ...(plan.review || []),
    ...(plan.coreWords || []).map((w) => w.w),
    ...(plan.jobWords || []),
    ...(plan.newSentences || []),
  ])

  const masteredSet = new Set(prev.mastered)
  for (const item of recalledOrMastered) {
    if (plannedItems.size === 0 || plannedItems.has(item)) {
      masteredSet.add(item)
    }
  }

  // Keep unreached previous review items, drop ones now mastered, add new to_review items
  const keptReview = prev.toReview.filter((item) => !masteredSet.has(item))
  const combinedReview = [...new Set([...newToReview, ...keptReview])].filter((x) => !masteredSet.has(x))
  const mergedSounds = [...new Set([...sounds, ...prev.soundsToPractise])].slice(0, 5)

  return {
    role: cleanRoleKey(plan.role || prev.role),
    lessonsDone: prev.lessonsDone + 1,
    mastered: [...masteredSet],
    toReview: combinedReview,
    soundsToPractise: mergedSounds,
    sentenceForToday: typeof result.sentence_for_today === 'string' && result.sentence_for_today.trim()
      ? result.sentence_for_today.trim()
      : prev.sentenceForToday,
    lastSessionAt: new Date().toISOString(),
  }
}

module.exports = {
  GIG_CURRICULUM,
  GIG_STATS,
  cleanRoleKey,
  newGigProgress,
  normaliseGigProgress,
  listGigRoles,
  planGigSession,
  buildGigSystemPrompt,
  applyGigResult,
}

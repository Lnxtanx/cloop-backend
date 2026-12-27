/**
 * Bilingual Language Ladder & Speech Speed Rules
 *
 * Supports teaching spoken English using any Indian or global support language
 * (from second_language / native_language), starting mostly in the learner's own
 * language at Stage 1 and progressively stepping up to English-only at Stage 5.
 * Learners with "None" or "English" use clean English-only instructions.
 */

const START_STAGE_BY_LEVEL = { basic: 1, intermediate: 2, advanced: 3 }
const SESSIONS_TO_PROMOTE = 2

const SPEAKING_RATES = Object.freeze({
  basic: 0.8,
  intermediate: 0.9,
  advanced: 1.0,
})

const SPEECH_SPEEDS = {
  basic:
    'SLOW (0.8x pace — about 90-100 words a minute). Short, simple sentences, every word crisp, and a full pause between sentences. Never run two sentences together. Pause before any English sentence you want them to repeat.',
  intermediate:
    'MEDIUM (0.9x pace — about 115-125 words a minute). Unhurried and clear, with a short pause between sentences.',
  advanced:
    'NORMAL (1.0x pace — natural conversational speed, about 145-160 words a minute, the way people talk in a normal conversation).',
}

const LANGUAGE_CODES = {
  hindi: 'hi-IN',
  hinglish: 'hi-IN',
  marathi: 'mr-IN',
  tamil: 'ta-IN',
  telugu: 'te-IN',
  kannada: 'kn-IN',
  malayalam: 'ml-IN',
  bengali: 'bn-IN',
  bangla: 'bn-IN',
  gujarati: 'gu-IN',
  punjabi: 'pa-IN',
  odia: 'or-IN',
  oriya: 'or-IN',
  urdu: 'ur-IN',
  assamese: 'as-IN',
  nepali: 'ne-NP',
  konkani: 'kok-IN',
  maithili: 'mai-IN',
  manipuri: 'mni-IN',
  kashmiri: 'ks-IN',
  sindhi: 'sd-IN',
  bhojpuri: 'bho-IN',
  sanskrit: 'sa-IN',
  spanish: 'es-ES',
  french: 'fr-FR',
  arabic: 'ar-SA',
  german: 'de-DE',
  portuguese: 'pt-BR',
  chinese: 'zh-CN',
  japanese: 'ja-JP',
  korean: 'ko-KR',
  russian: 'ru-RU',
  english: 'en-IN',
}

/**
 * Normalise a signup choice or level label to 'basic' | 'intermediate' | 'advanced'.
 */
function normaliseLevel(value) {
  const l = String(value || '').toLowerCase()
  if (/adv|fluent|c1|c2/.test(l)) return 'advanced'
  if (/inter|b1|b2|workplace/.test(l)) return 'intermediate'
  return 'basic'
}

/**
 * Resolve numeric audio playback rate for a voice session:
 *   - Gig Workers : 0.8 (beginner pace)
 *   - Graduate / General Basic        : 0.8
 *   - Graduate / General Intermediate : 0.9
 *   - Graduate / General Advanced     : 1.0
 */
function resolveSpeakingRate({ courseType = 'legacy', coursePlan = null, learnerProfile = {} } = {}) {
  if (courseType === 'gig') return SPEAKING_RATES.basic
  const levelKey =
    courseType === 'graduate' && coursePlan?.level
      ? normaliseLevel(coursePlan.level)
      : normaliseLevel(learnerProfile.speechSpeed || learnerProfile.englishLevel)
  return SPEAKING_RATES[levelKey] || SPEAKING_RATES.basic
}

/**
 * Resolve speech speed instructions from signup choice or fallback English level.
 */
function speechSpeedLine(learnerProfile = {}) {
  return SPEECH_SPEEDS[normaliseLevel(learnerProfile.speechSpeed || learnerProfile.englishLevel)]
}

/**
 * Resolve learner's non-English support language (checks localLanguage, secondLanguage, nativeLanguage).
 * Returns null if learner selected "None" or "English".
 */
function resolveLocalLanguage(learnerProfile = {}) {
  const candidates = [
    learnerProfile.localLanguage,
    learnerProfile.secondLanguage,
    learnerProfile.signupLanguage,
    learnerProfile.preferredLanguage,
    learnerProfile.nativeLanguage,
  ]
  for (const candidate of candidates) {
    const clean = String(candidate || '').trim()
    if (!clean) continue
    if (/^(none|english|none\s*\(english\s*only\))$/i.test(clean)) return null
    return clean
  }
  return null
}

/**
 * Resolve BCP-47 speech code for the learner's support language.
 */
function speechLanguageCode(langNameOrProfile) {
  const raw =
    typeof langNameOrProfile === 'object' && langNameOrProfile !== null
      ? resolveLocalLanguage(langNameOrProfile) || 'English'
      : String(langNameOrProfile || 'English').trim()
  const key = raw.toLowerCase().replace(/\s*\(.*\)$/, '').trim()
  return LANGUAGE_CODES[key] || 'en-IN'
}

/**
 * True when learner has a non-English support language selected.
 */
function isBilingual(learnerProfile = {}) {
  return Boolean(resolveLocalLanguage(learnerProfile))
}

/**
 * Determine today's starting language-mix stage (1..5).
 */
function startingLanguageStage(learnerProfile = {}) {
  const stored = Number(learnerProfile.languageStage)
  if (stored >= 1 && stored <= 5) return Math.round(stored)
  return START_STAGE_BY_LEVEL[normaliseLevel(learnerProfile.speechSpeed || learnerProfile.englishLevel)]
}

/**
 * Advance or step back language stage based on session comprehension and reliance.
 */
function nextLanguageStage({ stage = 1, streak = 0 } = {}, report = {}) {
  const curStage = Math.min(5, Math.max(1, Number(stage) || 1))
  const curStreak = Number(streak) || 0
  const ready = report.english_comprehension === 'strong' && report.local_language_reliance === 'low'
  const lost = report.english_comprehension === 'struggled' && report.local_language_reliance === 'high'

  if (lost) return { stage: Math.max(1, curStage - 1), streak: 0 }
  if (ready) {
    if (curStreak + 1 >= SESSIONS_TO_PROMOTE) return { stage: Math.min(5, curStage + 1), streak: 0 }
    return { stage: curStage, streak: curStreak + 1 }
  }
  return { stage: curStage, streak: 0 }
}

/**
 * Per-stage tutor rules for how much local language vs English to speak.
 */
function languageStageRules(stage, L) {
  switch (stage) {
    case 1:
      return `STAGE 1 of 5 — MOSTLY ${L.toUpperCase()} (about 70% ${L}, 30% English):
- Talk to them mainly in ${L}: greeting, setting the scene, instructions, encouragement, meanings, and explaining corrections are all in ${L}.
- Use English only for the short in-character lines of the situation and the exact sentences you want them to say. Keep that English very short and simple, then give its meaning in ${L}.
- They may reply in ${L} when they don't know the English. That's fine: give them the English sentence and have them say it.`
    case 2:
      return `STAGE 2 of 5 — HALF ${L.toUpperCase()}, HALF ENGLISH:
- Say your in-character lines in English. Add a short ${L} meaning only for a new or hard phrase, not for every line.
- Set the scene, explain corrections and rules, and encourage in ${L}.
- If they reply in ${L}, give the English version and have them say it.`
    case 3:
      return `STAGE 3 of 5 — MOSTLY ENGLISH (about 70% English):
- Speak English by default: the scene, the conversation and your encouragement.
- Switch to ${L} only to explain a grammar rule, give the meaning of a new word, or help when they're stuck. Then come straight back to English.
- If they slip into ${L}, give the English version and have them say it.`
    case 4:
      return `STAGE 4 of 5 — ENGLISH, WITH ${L.toUpperCase()} AS A SAFETY NET (about 90% English):
- English throughout, including corrections and rules (in simple English).
- Use ${L} only as a rescue: when they're still stuck after two tries, or they ask what something means. One short ${L} line, then back to English.`
    default:
      return `STAGE 5 of 5 — ENGLISH ONLY:
- Everything in English. Explain meanings with simpler English words first.
- Only if they directly ask for the ${L} meaning, give it in a few words and carry on in English.`
  }
}

/**
 * Full LANGUAGE MIX prompt block for bilingual sessions.
 */
function languageMixBlock(learnerProfile, learnerName) {
  const L = resolveLocalLanguage(learnerProfile)
  if (!L) return ''
  const stage = startingLanguageStage(learnerProfile)
  return `
LANGUAGE MIX — ENGLISH AND ${L.toUpperCase()} (today's starting stage: ${stage}):
${learnerName}'s support language is ${L}. You teach SPOKEN ENGLISH, using ${L} as your support language. You start with more ${L} and less English, and move toward English as ${learnerName} gets more fluent.

${languageStageRules(stage, L)}

RULES AT EVERY STAGE:
- The goal is spoken English. ${learnerName} always PRACTISES in English. ${L} is only for explaining, giving meanings and encouraging.
- Keep every English sentence you want them to say clean: never mix ${L} words into it. Say the English sentence, pause, then add ${L} if needed, so they hear a clear English model.
  e.g. [in ${L}: "Almost! In English we say:"] "I went to the market yesterday." [in ${L}: "Now you say it."]
- Speak everyday ${L} the way people really talk at home, not formal or bookish ${L}. Use a natural ${L} accent for ${L} and Indian English for English.
- The ${L} part counts toward your 1-2 sentence turn. Never say everything twice: a short English line plus a short ${L} meaning, then hand the turn back.
- Adjust during the session: if they clearly understand your English two or three times in a row without needing ${L}, move ONE stage toward English. If they seem lost, move ONE stage back toward ${L}. Stay within one stage of today's starting stage.
- Always say the corrected target sentences themselves in clean English.
- In end_session, report english_comprehension and local_language_reliance honestly. They decide how much English to use next time.`
}

module.exports = {
  START_STAGE_BY_LEVEL,
  SESSIONS_TO_PROMOTE,
  SPEAKING_RATES,
  SPEECH_SPEEDS,
  LANGUAGE_CODES,
  normaliseLevel,
  resolveSpeakingRate,
  speechSpeedLine,
  resolveLocalLanguage,
  speechLanguageCode,
  isBilingual,
  startingLanguageStage,
  nextLanguageStage,
  languageStageRules,
  languageMixBlock,
}

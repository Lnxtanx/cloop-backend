/**
 * English Voice-to-Voice — prompt surface
 */

const { COURSE_CATALOG } = require('./course-catalog')
const { buildSessionPrompt, sanitizePrompt, paceForLevel } = require('./session-prompt')
const languageLadder = require('./language-ladder')
const { LOG_ERROR_TOOL, GIG_TOOLS, GRAD_TOOLS, ERROR_TYPES, ERROR_CATEGORIES } = require('../tools/voice-tools')

module.exports = {
  buildSessionPrompt,
  sanitizePrompt,
  paceForLevel,
  ...languageLadder,
  LOG_ERROR_TOOL,
  GIG_TOOLS,
  GRAD_TOOLS,
  COURSE_CATALOG,
  ERROR_TYPES,
  ERROR_CATEGORIES,
}

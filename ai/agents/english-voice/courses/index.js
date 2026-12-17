/**
 * Cloop English Two-Course Registry & Prompt Router
 *
 * Unifies Gig Workers (~6 min local-language supported course),
 * Graduates (8 min adaptive CV + CEFR progression course), and
 * legacy fallback prompts behind one clean facade.
 */

const gig = require('./gig-course')
const grad = require('./graduate-course')
const { GIG_TOOLS, GRAD_TOOLS, LOG_ERROR_TOOL } = require('../tools/voice-tools')

function parseCourseSelection(trackKey = '', mode = '') {
  const tk = String(trackKey || '').trim().toLowerCase()
  const md = String(mode || '').trim().toLowerCase()

  if (tk === 'gig' || tk.startsWith('gig_') || md === 'gig') {
    const roleFromTrack = tk.startsWith('gig_role_') ? tk.slice('gig_role_'.length) : null
    return { course: 'gig', roleKey: roleFromTrack, track: null }
  }

  if (tk === 'grad' || tk === 'graduate' || tk.startsWith('grad_') || md === 'graduate') {
    const rawTrack = tk.startsWith('grad_') ? tk.slice('grad_'.length) : ''
    const gradTrack = grad.TRACKS.includes(rawTrack) ? rawTrack : null
    return { course: 'graduate', roleKey: null, track: gradTrack }
  }

  return { course: 'legacy', roleKey: null, track: null }
}

module.exports = {
  gig,
  grad,
  parseCourseSelection,
  GIG_TOOLS,
  GRAD_TOOLS,
  LOG_ERROR_TOOL,
}

/**
 * English Curriculum Loader & Schema Validator
 *
 * Validates both curated curriculum datasets:
 *   - gig-english-curriculum.json (12 job tracks + 17 core units / 120 core words)
 *   - graduate-english-curriculum.json (5 tracks across 3 CEFR levels + 12 sectors / 29 roles)
 */

const fs = require('fs')
const path = require('path')

const GIG_CURRICULUM_PATH = path.join(__dirname, 'gig-english-curriculum.json')
const GRADUATE_CURRICULUM_PATH = path.join(__dirname, 'graduate-english-curriculum.json')

const LEVELS = ['basic', 'intermediate', 'advanced']
const TRACKS = ['interview', 'workplace', 'meetings', 'presentations', 'roles']
const CV_SLOTS = ['name', 'degree', 'college', 'project', 'internship', 'skill', 'achievement', 'gap', 'role', 'sector']
const TEXT_SLOTS = [...CV_SLOTS, 'topic']

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
const isText = (v) => typeof v === 'string' && v.trim().length > 0
const keyOk = (k) => /^[a-z0-9_]+$/.test(String(k || ''))

function validateTextList(arr, at, errors, allowEmpty = false) {
  if (!Array.isArray(arr)) {
    errors.push(`${at} must be a list`)
    return
  }
  if (!allowEmpty && arr.length === 0) {
    errors.push(`${at} must not be empty`)
  }
  arr.forEach((item, idx) => {
    if (!isText(item)) errors.push(`${at}[${idx}] must be a non-empty string`)
  })
}

function validateKeyedList(arr, at, errors, checkItem) {
  if (!Array.isArray(arr) || arr.length === 0) {
    errors.push(`${at} must be a non-empty list`)
    return
  }
  const seen = new Set()
  arr.forEach((item, idx) => {
    const itemAt = `${at}[${idx}]`
    if (!isObj(item)) {
      errors.push(`${itemAt} must be an object`)
      return
    }
    if (!isText(item.key) || !keyOk(item.key)) {
      errors.push(`${itemAt}.key must use lowercase letters, digits, or _`)
    } else if (seen.has(item.key)) {
      errors.push(`${itemAt}.key duplicate "${item.key}"`)
    } else {
      seen.add(item.key)
    }
    if (checkItem) checkItem(item, item.key ? `${at}.${item.key}` : itemAt)
  })
}

function validateSlots(text, at, errors) {
  const matches = String(text || '').match(/\{([^}]+)\}/g) || []
  for (const raw of matches) {
    const token = raw.slice(1, -1)
    if (!TEXT_SLOTS.includes(token)) {
      errors.push(`${at} uses unknown placeholder ${raw}`)
    }
  }
}

function validateGigCurriculum(data) {
  const errors = []
  if (!isObj(data)) return ['Gig curriculum root must be a JSON object']

  for (const field of ['firstWords', 'everydayReplies']) {
    if (!isObj(data[field])) {
      errors.push(`${field} must be an object`)
    } else {
      validateTextList(data[field].say, `${field}.say`, errors)
      if (data[field].hear !== undefined) {
        validateTextList(data[field].hear, `${field}.hear`, errors, true)
      }
    }
  }

  validateKeyedList(data.coreUnits, 'coreUnits', errors, (unit, at) => {
    if (!isText(unit.title)) errors.push(`${at}.title is missing`)
    if (!Array.isArray(unit.words) || unit.words.length === 0) {
      errors.push(`${at}.words must hold at least one word`)
      return
    }
    unit.words.forEach((w, idx) => {
      if (!isObj(w) || !isText(w.w) || !isText(w.ex)) {
        errors.push(`${at}.words[${idx}] requires non-empty "w" and "ex"`)
      }
    })
  })

  if (!isObj(data.roles) || Object.keys(data.roles).length === 0) {
    errors.push('roles must be a non-empty map')
  } else {
    for (const [roleKey, role] of Object.entries(data.roles)) {
      const at = `roles.${roleKey}`
      if (!keyOk(roleKey)) errors.push(`${at} key must use lowercase letters, digits, or _`)
      if (!isObj(role)) {
        errors.push(`${at} must be an object`)
        continue
      }
      if (!isText(role.name)) errors.push(`${at}.name is missing`)
      if (!isText(role.learner)) errors.push(`${at}.learner is missing`)
      validateTextList(role.words, `${at}.words`, errors)
      validateKeyedList(role.situations, `${at}.situations`, errors, (sit, satAt) => {
        if (!isText(sit.title)) errors.push(`${satAt}.title is missing`)
        validateTextList(sit.say, `${satAt}.say`, errors)
        if (sit.hear !== undefined) validateTextList(sit.hear, `${satAt}.hear`, errors, true)
      })
    }
  }

  if (!isObj(data.pronunciation)) {
    errors.push('pronunciation object is missing')
  } else {
    if (!Array.isArray(data.pronunciation.fix) || data.pronunciation.fix.length === 0) {
      errors.push('pronunciation.fix must be a non-empty array')
    } else {
      data.pronunciation.fix.forEach((entry, idx) => {
        if (!isObj(entry) || !isText(entry.issue) || !isText(entry.fix)) {
          errors.push(`pronunciation.fix[${idx}] must include issue and fix`)
        }
      })
    }
    if (data.pronunciation.accept !== undefined) {
      validateTextList(data.pronunciation.accept, 'pronunciation.accept', errors, true)
    }
  }

  return errors
}

function validateGraduateCurriculum(data) {
  const errors = []
  if (!isObj(data)) return ['Graduate curriculum root must be a JSON object']

  if (!isObj(data.levels)) {
    errors.push('levels is missing')
  } else {
    for (const lvl of LEVELS) {
      const entry = data.levels[lvl]
      if (!isObj(entry)) {
        errors.push(`levels.${lvl} is missing`)
        continue
      }
      for (const f of ['name', 'cefr', 'speed']) {
        if (!isText(entry[f])) errors.push(`levels.${lvl}.${f} is missing`)
      }
    }
  }

  if (!isObj(data.rotation)) {
    errors.push('rotation is missing')
  } else {
    for (const lvl of LEVELS) {
      const rot = data.rotation[lvl]
      if (!Array.isArray(rot) || rot.length === 0 || rot.some((t) => !TRACKS.includes(t))) {
        errors.push(`rotation.${lvl} must list valid tracks (${TRACKS.join(', ')})`)
      }
    }
  }

  if (!isObj(data.scoring) || !isObj(data.scoring.weights) || !isObj(data.scoring.anchors)) {
    errors.push('scoring configuration is incomplete')
  }

  validateTextList(data.fillers, 'fillers', errors)

  validateKeyedList(data.interview, 'interview', errors, (q, at) => {
    if (!Array.isArray(q.levels) || q.levels.some((l) => !LEVELS.includes(l))) {
      errors.push(`${at}.levels must reference basic/intermediate/advanced`)
    }
    if (!isText(q.q)) errors.push(`${at}.q is missing`)
    else validateSlots(q.q, `${at}.q`, errors)
    if (!isText(q.shape)) errors.push(`${at}.shape is missing`)
    if (!Array.isArray(q.needs) || q.needs.some((n) => !CV_SLOTS.includes(n))) {
      errors.push(`${at}.needs contains unknown CV slot`)
    }
  })

  if (Array.isArray(data.interview)) {
    LEVELS.forEach((lvl) => {
      const hasThinQuestion = data.interview.some(
        (q) =>
          isObj(q) &&
          Array.isArray(q.levels) &&
          q.levels.includes(lvl) &&
          Array.isArray(q.needs) &&
          !q.needs.some((n) => !['role', 'sector'].includes(n))
      )
      if (!hasThinQuestion) {
        errors.push(`interview.${lvl} must include at least one thin-CV question`)
      }
    })
  }

  for (const track of ['workplace', 'meetings']) {
    if (!isObj(data[track])) {
      errors.push(`${track} is missing`)
      continue
    }
    LEVELS.forEach((lvl) => {
      validateKeyedList(data[track][lvl], `${track}.${lvl}`, errors, (u, at) => {
        if (!isText(u.title)) errors.push(`${at}.title is missing`)
        if (!isText(u.aiPlays)) errors.push(`${at}.aiPlays is missing`)
        if (!isText(u.scenario)) errors.push(`${at}.scenario is missing`)
        else validateSlots(u.scenario, `${at}.scenario`, errors)
        validateTextList(u.phrases, `${at}.phrases`, errors)
        ;(u.phrases || []).forEach((p, idx) => validateSlots(p, `${at}.phrases[${idx}]`, errors))
      })
    })
  }

  const pr = data.presentations
  if (!isObj(pr)) {
    errors.push('presentations is missing')
  } else {
    if (!Array.isArray(pr.roundsSeconds) || pr.roundsSeconds.length < 2) {
      errors.push('presentations.roundsSeconds must have at least 2 durations')
    }
    for (const lvl of ['intermediate', 'advanced']) {
      if (!isObj(pr.topics) || !isText(pr.topics[lvl])) {
        errors.push(`presentations.topics.${lvl} is missing`)
      } else {
        validateSlots(pr.topics[lvl], `presentations.topics.${lvl}`, errors)
      }
      validateKeyedList(pr[lvl], `presentations.${lvl}`, errors, (p, at) => {
        for (const f of ['title', 'technique', 'task']) {
          if (!isText(p[f])) errors.push(`${at}.${f} is missing`)
        }
        if (isText(p.task)) validateSlots(p.task, `${at}.task`, errors)
        validateTextList(p.phrases, `${at}.phrases`, errors)
        ;(p.phrases || []).forEach((ph, idx) => validateSlots(ph, `${at}.phrases[${idx}]`, errors))
      })
    }
  }

  if (!isObj(data.sectors) || Object.keys(data.sectors).length === 0) {
    errors.push('sectors must hold at least one sector')
  } else {
    for (const [sectorKey, sector] of Object.entries(data.sectors)) {
      const at = `sectors.${sectorKey}`
      if (!keyOk(sectorKey)) errors.push(`${at} key invalid`)
      if (!isObj(sector) || !isText(sector.name) || !isObj(sector.roles) || Object.keys(sector.roles).length === 0) {
        errors.push(`${at} must contain name and roles`)
        continue
      }
      for (const [roleKey, role] of Object.entries(sector.roles)) {
        const rat = `${at}.roles.${roleKey}`
        if (!keyOk(roleKey)) errors.push(`${rat} key invalid`)
        if (!isObj(role) || !isText(role.name)) {
          errors.push(`${rat}.name is missing`)
          continue
        }
        validateTextList(role.cvSignals, `${rat}.cvSignals`, errors)
        validateKeyedList(role.situations, `${rat}.situations`, errors, (sit, satAt) => {
          if (!LEVELS.includes(sit.level)) errors.push(`${satAt}.level invalid`)
          if (!isText(sit.title)) errors.push(`${satAt}.title missing`)
          if (!isText(sit.aiPlays)) errors.push(`${satAt}.aiPlays missing`)
          validateTextList(sit.phrases, `${satAt}.phrases`, errors)
        })
        if (Array.isArray(role.situations)) {
          LEVELS.forEach((lvl) => {
            if (!role.situations.some((s) => isObj(s) && s.level === lvl)) {
              errors.push(`${rat} missing ${lvl} situation`)
            }
          })
        }
      }
    }
  }

  const dt = data.defaultTarget
  if (!isObj(dt) || !data.sectors?.[dt.sector]?.roles?.[dt.role]) {
    errors.push('defaultTarget must exist inside sectors')
  }

  return errors
}

function loadJsonFile(filePath, validator, label) {
  const raw = fs.readFileSync(filePath, 'utf8')
  const parsed = JSON.parse(raw)
  const errs = validator(parsed)
  if (errs.length) {
    throw new Error(`${label} validation failed:\n- ${errs.join('\n- ')}`)
  }
  return parsed
}

function loadGigCurriculum(filePath = GIG_CURRICULUM_PATH) {
  return loadJsonFile(filePath, validateGigCurriculum, 'Gig curriculum')
}

function loadGraduateCurriculum(filePath = GRADUATE_CURRICULUM_PATH) {
  return loadJsonFile(filePath, validateGraduateCurriculum, 'Graduate curriculum')
}

function summarizeGigCurriculum(data) {
  const roles = Object.values(data.roles || {})
  const totalWords = (data.coreUnits || []).reduce((n, u) => n + u.words.length, 0)
  const totalMoments = roles.reduce((n, r) => n + r.situations.length, 0)
  const totalSentences = roles.reduce(
    (n, r) => n + r.situations.reduce((m, s) => m + s.say.length, 0),
    0
  )
  return {
    coreUnits: (data.coreUnits || []).length,
    coreWords: totalWords,
    jobs: roles.length,
    workMoments: totalMoments,
    jobSentences: totalSentences,
    firstWords: (data.firstWords?.say || []).length,
    everydayReplies: (data.everydayReplies?.say || []).length,
  }
}

function summarizeGraduateCurriculum(data) {
  const roles = Object.values(data.sectors || {}).flatMap((s) => Object.values(s.roles || {}))
  const totalSituations = roles.reduce((n, r) => n + r.situations.length, 0)
  return {
    interviewByLevel: Object.fromEntries(
      LEVELS.map((l) => [l, (data.interview || []).filter((q) => q.levels.includes(l)).length])
    ),
    workplaceByLevel: Object.fromEntries(LEVELS.map((l) => [l, (data.workplace?.[l] || []).length])),
    meetingsByLevel: Object.fromEntries(LEVELS.map((l) => [l, (data.meetings?.[l] || []).length])),
    presentationsByLevel: {
      intermediate: (data.presentations?.intermediate || []).length,
      advanced: (data.presentations?.advanced || []).length,
    },
    sectors: Object.keys(data.sectors || {}).length,
    roles: roles.length,
    roleSituations: totalSituations,
  }
}

module.exports = {
  GIG_CURRICULUM_PATH,
  GRADUATE_CURRICULUM_PATH,
  LEVELS,
  TRACKS,
  CV_SLOTS,
  TEXT_SLOTS,
  validateGigCurriculum,
  validateGraduateCurriculum,
  loadGigCurriculum,
  loadGraduateCurriculum,
  summarizeGigCurriculum,
  summarizeGraduateCurriculum,
}

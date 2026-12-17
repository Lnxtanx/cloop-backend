/**
 * Validate both Cloop English curriculum datasets.
 *
 * Run: npm run check:curriculum
 */

const {
  loadGigCurriculum,
  loadGraduateCurriculum,
  summarizeGigCurriculum,
  summarizeGraduateCurriculum,
} = require('../ai/agents/english-voice/data/validate-curriculum')

let failed = false

try {
  const gig = loadGigCurriculum()
  const stats = summarizeGigCurriculum(gig)
  console.log('Gig worker curriculum OK (gig-english-curriculum.json)')
  console.log(`- ${stats.coreUnits} core units, ${stats.coreWords} core words`)
  console.log(`- ${stats.jobs} jobs, ${stats.workMoments} work moments, ${stats.jobSentences} job sentences`)
  console.log(`- ${stats.firstWords} first words, ${stats.everydayReplies} everyday replies`)
} catch (err) {
  failed = true
  console.error('Gig worker curriculum check FAILED:\n' + err.message)
}

try {
  const grad = loadGraduateCurriculum()
  const stats = summarizeGraduateCurriculum(grad)
  console.log('Graduate curriculum OK (graduate-english-curriculum.json)')
  console.log(
    `- interview questions (basic / intermediate / advanced): ${stats.interviewByLevel.basic} / ${stats.interviewByLevel.intermediate} / ${stats.interviewByLevel.advanced}`
  )
  console.log(
    `- workplace units: ${stats.workplaceByLevel.basic} / ${stats.workplaceByLevel.intermediate} / ${stats.workplaceByLevel.advanced}; meeting units: ${stats.meetingsByLevel.basic} / ${stats.meetingsByLevel.intermediate} / ${stats.meetingsByLevel.advanced}`
  )
  console.log(
    `- presentation units (intermediate / advanced): ${stats.presentationsByLevel.intermediate} / ${stats.presentationsByLevel.advanced}`
  )
  console.log(`- ${stats.sectors} sectors, ${stats.roles} roles, ${stats.roleSituations} role situations`)
} catch (err) {
  failed = true
  console.error('Graduate curriculum check FAILED:\n' + err.message)
}

if (failed) process.exit(1)

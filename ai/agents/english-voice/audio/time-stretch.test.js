/**
 * Streaming WSOLA Time-Stretcher & Course Speaking Rate Tests
 *
 * Run: node --test ai/agents/english-voice/audio/time-stretch.test.js
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const { createPcmTimeStretcher } = require('./time-stretch')
const { resolveSpeakingRate, SPEAKING_RATES } = require('../prompts/language-ladder')
const { createEnglishVoiceAgent } = require('../agent')

function generateSinePcm16(freqHz, durationSec, sampleRate = 24000, amplitude = 12000) {
  const totalSamples = Math.round(durationSec * sampleRate)
  const buf = Buffer.alloc(totalSamples * 2)
  for (let i = 0; i < totalSamples; i++) {
    const sample = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate))
    buf.writeInt16LE(sample, i * 2)
  }
  return buf
}

function estimateFreqZeroCrossings(pcmBuf, sampleRate = 24000) {
  const samples = pcmBuf.length >> 1
  if (samples < 100) return 0
  // Trim 40ms from head and tail so flush boundaries don't skew zero crossings
  const skip = Math.min(960, Math.floor(samples / 6))
  let crossings = 0
  let prev = pcmBuf.readInt16LE(skip * 2)
  for (let i = skip + 1; i < samples - skip; i++) {
    const cur = pcmBuf.readInt16LE(i * 2)
    if (prev <= 0 && cur > 0) crossings++
    prev = cur
  }
  const activeSec = (samples - 2 * skip) / sampleRate
  return crossings / activeSec
}

function streamStretch(inputBuf, rate, chunkBytes = 1920) {
  const stretcher = createPcmTimeStretcher({ rate, sampleRate: 24000 })
  const out = []
  for (let off = 0; off < inputBuf.length; off += chunkBytes) {
    const slice = inputBuf.subarray(off, Math.min(off + chunkBytes, inputBuf.length))
    const chunk = stretcher.push(slice)
    if (chunk.length) out.push(chunk)
  }
  const tail = stretcher.flush()
  if (tail.length) out.push(tail)
  return Buffer.concat(out)
}

test('resolveSpeakingRate enforces 0.8 (Beginner/Gig), 0.9 (Intermediate), and 1.0 (Advanced)', () => {
  assert.deepEqual(SPEAKING_RATES, { basic: 0.8, intermediate: 0.9, advanced: 1.0 })

  // Gig Workers always uses beginner 0.8x speed
  assert.equal(resolveSpeakingRate({ courseType: 'gig', learnerProfile: { speechSpeed: 'Intermediate' } }), 0.8)

  // Graduates uses assigned CEFR level
  assert.equal(resolveSpeakingRate({ courseType: 'graduate', coursePlan: { level: 'basic' } }), 0.8)
  assert.equal(resolveSpeakingRate({ courseType: 'graduate', coursePlan: { level: 'intermediate' } }), 0.9)
  assert.equal(resolveSpeakingRate({ courseType: 'graduate', coursePlan: { level: 'advanced' } }), 1.0)

  // General / legacy voice sessions match learner profile level
  assert.equal(resolveSpeakingRate({ courseType: 'legacy', learnerProfile: { englishLevel: 'Beginner' } }), 0.8)
  assert.equal(resolveSpeakingRate({ courseType: 'legacy', learnerProfile: { englishLevel: 'Elementary' } }), 0.8)
  assert.equal(resolveSpeakingRate({ courseType: 'legacy', learnerProfile: { englishLevel: 'Intermediate' } }), 0.9)
  assert.equal(resolveSpeakingRate({ courseType: 'legacy', learnerProfile: { englishLevel: 'Workplace ready' } }), 0.9)
  assert.equal(resolveSpeakingRate({ courseType: 'legacy', learnerProfile: { englishLevel: 'Advanced' } }), 1.0)
  assert.equal(resolveSpeakingRate({ courseType: 'legacy', learnerProfile: { englishLevel: 'Fluent' } }), 1.0)
})

test('WSOLA time-stretcher slows 0.8x (~1.25x duration) & 0.9x (~1.111x duration) while preserving pitch', () => {
  const input = generateSinePcm16(220, 0.8, 24000) // 800ms at 220Hz pitch

  const out10 = streamStretch(input, 1.0)
  assert.equal(out10.equals(input), true)

  const out08 = streamStretch(input, 0.8, 1923) // odd chunk boundary test too!
  const ratio08 = out08.length / input.length
  const pitch08 = estimateFreqZeroCrossings(out08, 24000)
  assert.ok(ratio08 >= 1.22 && ratio08 <= 1.29, `Expected ~1.25x duration at 0.8x, got ${ratio08}`)
  assert.ok(Math.abs(pitch08 - 220) < 4, `Expected pitch ~220Hz at 0.8x, got ${pitch08}Hz`)

  const out09 = streamStretch(input, 0.9, 2401)
  const ratio09 = out09.length / input.length
  const pitch09 = estimateFreqZeroCrossings(out09, 24000)
  assert.ok(ratio09 >= 1.08 && ratio09 <= 1.15, `Expected ~1.111x duration at 0.9x, got ${ratio09}`)
  assert.ok(Math.abs(pitch09 - 220) < 4, `Expected pitch ~220Hz at 0.9x, got ${pitch09}Hz`)
})

test('WSOLA reset() clears pending samples cleanly on user interruption', () => {
  const stretcher = createPcmTimeStretcher({ rate: 0.8, sampleRate: 24000 })
  const input = generateSinePcm16(180, 0.1, 24000)
  stretcher.push(input)
  stretcher.reset()
  assert.equal(stretcher.flush().length, 0)
})

test('agent runtime delivers slowed audio (0.8x / 0.9x) and passthrough (1.0x) per course level', async () => {
  const inputPcm = generateSinePcm16(200, 0.5, 24000)

  async function runCourseAudio({ trackKey, mode, gradLevel }) {
    const sent = []
    let captured = null
    const agent = createEnglishVoiceAgent({
      session: { sessionId: 88, userId: 1, userName: 'Test', isVoiceSession: true, trackKey, chapterKey: 'auto', mode },
      learnerProfile: {
        name: 'Test',
        englishLevel: gradLevel || 'Beginner',
        trackPreferences: gradLevel ? { graduate: { level: gradLevel } } : {},
      },
      client: { send: (p) => sent.push(p), close: () => {} },
      deps: {
        prisma: {
          voice_sessions: { update: async () => ({}) },
          voice_session_turns: { create: async () => ({ id: 1 }) },
        },
        createLiveSession: (opts) => {
          captured = opts
          return { connect: async () => true, isOpen: () => true, sendClientContent: () => {}, sendToolResponse: () => {}, close: () => {} }
        },
        recordTokenUsage: () => {},
        timeCheckMs: 0,
      },
    })

    await agent.start()
    const chunkSize = 4800
    for (let off = 0; off < inputPcm.length; off += chunkSize) {
      await captured.callbacks.onAudio({
        data: inputPcm.subarray(off, Math.min(off + chunkSize, inputPcm.length)).toString('base64'),
        mimeType: 'audio/pcm;rate=24000',
      })
    }
    await captured.callbacks.onOutputTranscription('Hello.')
    await captured.callbacks.onTurnComplete()

    const outAudio = Buffer.concat(
      sent.filter((m) => m.type === 'audio' && m.data).map((m) => Buffer.from(m.data, 'base64'))
    )
    return { speakingRate: agent.state.speakingRate, ratio: outAudio.length / inputPcm.length }
  }

  const gigRes = await runCourseAudio({ trackKey: 'gig_role_driver', mode: 'gig' })
  assert.equal(gigRes.speakingRate, 0.8)
  assert.ok(gigRes.ratio >= 1.2 && gigRes.ratio <= 1.32)

  const gradInt = await runCourseAudio({ trackKey: 'grad_interview', mode: 'graduate', gradLevel: 'intermediate' })
  assert.equal(gradInt.speakingRate, 0.9)
  assert.ok(gradInt.ratio >= 1.08 && gradInt.ratio <= 1.18)

  const gradAdv = await runCourseAudio({ trackKey: 'grad_interview', mode: 'graduate', gradLevel: 'advanced' })
  assert.equal(gradAdv.speakingRate, 1.0)
  assert.equal(gradAdv.ratio, 1.0)
})

/**
 * Streaming Pitch-Preserving Time-Stretcher (WSOLA) for 16-bit PCM Mono Audio
 *
 * Gemini Live does not support a numeric `speakingRate` parameter in its setup
 * config (unknown fields close the socket with code 1007). This module slows
 * Gemini's 24kHz PCM16 audio output cleanly in real time while preserving the
 * tutor's natural pitch and formants:
 *   - Beginner / Gig Workers : 0.8x (1.25x duration)
 *   - Intermediate           : 0.9x (1.11x duration)
 *   - Advanced               : 1.0x (exact zero-copy passthrough)
 *
 * Algorithm: Waveform-Similarity Overlap-Add (WSOLA) with 50%-overlapping
 * periodic Hann windows (exact constant overlap-add unity gain, zero amplitude
 * modulation) and normalized cross-correlation phase alignment across pitch cycles.
 */

function makePeriodicHann(N) {
  const win = new Float32Array(N)
  for (let i = 0; i < N; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / N))
  }
  return win
}

function clampInt16(v) {
  const r = Math.round(v)
  if (r > 32767) return 32767
  if (r < -32768) return -32768
  return r
}

/**
 * Create a stateful streaming PCM16 time-stretcher.
 *
 * @param {object} [opts]
 * @param {number} [opts.rate=1.0] - playback speed multiplier (e.g. 0.8, 0.9, 1.0)
 * @param {number} [opts.sampleRate=24000] - input/output PCM sample rate
 */
function createPcmTimeStretcher({ rate = 1.0, sampleRate = 24000 } = {}) {
  const cleanRate = Number(rate) || 1.0
  const sr = Number(sampleRate) || 24000
  const isPassthrough = Math.abs(cleanRate - 1.0) < 0.01

  if (isPassthrough) {
    return {
      rate: 1.0,
      sampleRate: sr,
      isPassthrough: true,
      push: (buf) => (Buffer.isBuffer(buf) ? buf : Buffer.alloc(0)),
      flush: () => Buffer.alloc(0),
      reset: () => {},
    }
  }

  // Clamp speed to safe intelligible band [0.6, 1.4]
  const speed = Math.min(1.4, Math.max(0.6, cleanRate))

  // ~40ms window rounded to even integer for 50% overlap (exact COLA Hann sum = 1.0)
  const halfRaw = Math.max(120, Math.round(sr * 0.02))
  const Hs = halfRaw
  const N = Hs * 2
  const Ha = Math.max(1, Math.round(Hs * speed))
  const delta = Math.max(32, Math.round(sr * 0.006)) // +/-6ms search (~83Hz min pitch)
  const hann = makePeriodicHann(N)

  let inData = new Int16Array(Math.max(8192, N * 8))
  let baseIdx = 0
  let totalIn = 0
  let pendingByte = null

  let firstFrame = true
  let natStart = 0
  let nominalNext = 0
  let olaTail = new Float32Array(Hs)

  function len() {
    return totalIn - baseIdx
  }

  function ensureCapacity(extraSamples) {
    const needed = totalIn - baseIdx + extraSamples
    if (needed <= inData.length) return
    let newSize = inData.length * 2
    while (newSize < needed) newSize *= 2
    const next = new Int16Array(newSize)
    next.set(inData.subarray(0, totalIn - baseIdx))
    inData = next
  }

  function compactIfNeeded() {
    const safeKeepFrom = Math.min(
      totalIn,
      natStart,
      Math.max(0, Math.round(nominalNext) - delta)
    )
    const drop = safeKeepFrom - baseIdx
    if (drop >= 4096) {
      const remaining = totalIn - safeKeepFrom
      if (remaining > 0) {
        inData.copyWithin(0, drop, totalIn - baseIdx)
      }
      baseIdx = safeKeepFrom
    }
  }

  function sampleAt(globalIdx, allowZeroPad = false) {
    if (globalIdx < baseIdx) return 0
    if (globalIdx >= totalIn) return allowZeroPad ? 0 : 0
    return inData[globalIdx - baseIdx]
  }

  function findBestOffset(nomStart) {
    const minK = Math.max(baseIdx, nomStart - delta)
    const maxK = Math.min(totalIn - N, nomStart + delta)
    if (minK >= maxK) return Math.max(baseIdx, Math.min(totalIn - N, nomStart))

    // Check reference energy; avoid searching noise/silence segments
    let refEnergy = 0
    for (let j = 0; j < Hs; j += 2) {
      const s = sampleAt(natStart + j)
      refEnergy += s * s
    }
    if (refEnergy < 25 * (Hs / 2)) {
      return Math.max(minK, Math.min(maxK, nomStart))
    }

    let bestK = Math.max(minK, Math.min(maxK, nomStart))
    let bestScore = -1

    // Coarse step-2 scan
    for (let k = minK; k <= maxK; k += 2) {
      let dot = 0
      let candEnergy = 0
      for (let j = 0; j < Hs; j += 2) {
        const r = sampleAt(natStart + j)
        const c = sampleAt(k + j)
        dot += r * c
        candEnergy += c * c
      }
      if (dot > 0 && candEnergy > 0) {
        const score = (dot * dot) / candEnergy
        if (score > bestScore) {
          bestScore = score
          bestK = k
        }
      }
    }

    // Fine +/-1 sample refinement around coarse peak
    const fineMin = Math.max(minK, bestK - 1)
    const fineMax = Math.min(maxK, bestK + 1)
    for (let k = fineMin; k <= fineMax; k++) {
      let dot = 0
      let candEnergy = 0
      for (let j = 0; j < Hs; j++) {
        const r = sampleAt(natStart + j)
        const c = sampleAt(k + j)
        dot += r * c
        candEnergy += c * c
      }
      if (dot > 0 && candEnergy > 0) {
        const score = (dot * dot) / candEnergy
        if (score > bestScore) {
          bestScore = score
          bestK = k
        }
      }
    }

    return bestK
  }

  function renderFrames(isFlushing) {
    const outChunks = []

    if (firstFrame) {
      const minNeeded = isFlushing ? 2 : N
      if (len() < minNeeded) return Buffer.alloc(0)

      // Emit first Hs samples directly so initial consonant attack stays crisp
      const out = Buffer.alloc(Hs * 2)
      for (let i = 0; i < Hs; i++) {
        out.writeInt16LE(clampInt16(sampleAt(baseIdx + i, isFlushing)), i * 2)
      }
      for (let i = 0; i < Hs; i++) {
        olaTail[i] = hann[Hs + i] * sampleAt(baseIdx + Hs + i, isFlushing)
      }
      outChunks.push(out)
      firstFrame = false
      natStart = baseIdx + Hs
      nominalNext = baseIdx + Ha
    }

    while (true) {
      const nom = Math.round(nominalNext)
      if (!isFlushing) {
        const maxNeededIdx = Math.max(natStart + Hs, nom + delta + N)
        if (totalIn < maxNeededIdx) break
      } else {
        if (nom + Hs > totalIn) break
      }

      const k = isFlushing && totalIn - nom < N ? nom : findBestOffset(nom)
      const out = Buffer.alloc(Hs * 2)
      for (let i = 0; i < Hs; i++) {
        const val = olaTail[i] + hann[i] * sampleAt(k + i, isFlushing)
        out.writeInt16LE(clampInt16(val), i * 2)
        olaTail[i] = hann[Hs + i] * sampleAt(k + Hs + i, isFlushing)
      }
      outChunks.push(out)
      natStart = k + Hs
      nominalNext += Ha

      if (!isFlushing) compactIfNeeded()
    }

    if (isFlushing && !firstFrame) {
      const remainingSamples = Math.max(0, totalIn - natStart)
      const tailCount = Math.min(Hs, remainingSamples)
      if (tailCount > 0) {
        const tail = Buffer.alloc(tailCount * 2)
        for (let i = 0; i < tailCount; i++) {
          tail.writeInt16LE(clampInt16(olaTail[i] + hann[i] * sampleAt(natStart + i, true)), i * 2)
        }
        outChunks.push(tail)
      }
    }

    return outChunks.length ? Buffer.concat(outChunks) : Buffer.alloc(0)
  }

  function appendPcmBuffer(pcmBuffer) {
    if (!Buffer.isBuffer(pcmBuffer) || pcmBuffer.length === 0) return
    let buf = pcmBuffer
    if (pendingByte !== null) {
      buf = Buffer.concat([Buffer.from([pendingByte]), pcmBuffer])
      pendingByte = null
    }
    if (buf.length % 2 === 1) {
      pendingByte = buf[buf.length - 1]
      buf = buf.subarray(0, buf.length - 1)
    }
    const samples = buf.length >> 1
    if (samples <= 0) return

    ensureCapacity(samples)
    let writeAt = totalIn - baseIdx
    for (let i = 0; i < samples; i++) {
      inData[writeAt++] = buf.readInt16LE(i * 2)
    }
    totalIn += samples
  }

  function reset() {
    baseIdx = 0
    totalIn = 0
    pendingByte = null
    firstFrame = true
    natStart = 0
    nominalNext = 0
    olaTail.fill(0)
  }

  function push(pcmBuffer) {
    appendPcmBuffer(pcmBuffer)
    return renderFrames(false)
  }

  function flush() {
    if (totalIn === baseIdx) {
      reset()
      return Buffer.alloc(0)
    }
    const remaining = renderFrames(true)
    reset()
    return remaining
  }

  return {
    rate: speed,
    sampleRate: sr,
    isPassthrough: false,
    push,
    flush,
    reset,
  }
}

module.exports = {
  createPcmTimeStretcher,
}

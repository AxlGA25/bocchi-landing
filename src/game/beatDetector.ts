/**
 * Kessoku Jam — Analizador automático de ritmo (Beat / Onset Detection).
 *
 * Procesa un AudioBuffer decodificado usando ventanas cortas (~24 ms, salto de 12 ms),
 * separa energía grave (bombo/bajo) y transitorios medios/agudos (tarola/guitarra),
 * calcula flujo de energía logarítmico (onset flux) con umbral adaptativo local,
 * estima el BPM real y genera un chart musical de 4 carriles adaptado a la dificultad.
 */

import { DIFFICULTIES, type Difficulty, type Note, type Song } from './charts.ts'

export interface BeatAnalysisResult {
  song: Song
  detectedBpm: number
  noteCount: number
  audioDuration: number
}

interface OnsetPeak {
  t: number
  strength: number
  lowRatio: number // 0..1: predominancia de bombo/bajo frente a guitarra/tarola
}

interface DifficultyFilterConfig {
  sensitivity: number // multiplicador sobre desviación estándar local
  minGap: number // separación mínima entre notas consecutivas (s)
  minSameLane: number // separación mínima en el mismo carril (s)
  chordQuantile: number // umbral percentil para acordes dobles (1 = sin acordes)
  minChordGap: number // separación mínima entre dos acordes dobles (s)
  approach: number // velocidad de caída (s)
}

const FILTER_CONFIG: Record<Difficulty, DifficultyFilterConfig> = {
  easy: {
    sensitivity: 1.48,
    minGap: 0.36,
    minSameLane: 0.58,
    chordQuantile: 1.01, // solo notas individuales
    minChordGap: 99,
    approach: DIFFICULTIES.easy.approach,
  },
  normal: {
    sensitivity: 1.02,
    minGap: 0.21,
    minSameLane: 0.38,
    chordQuantile: 0.88, // top 12 % de golpes fuertes pueden ser dobles
    minChordGap: 0.95,
    approach: DIFFICULTIES.normal.approach,
  },
  hard: {
    sensitivity: 0.66,
    minGap: 0.115,
    minSameLane: 0.23,
    chordQuantile: 0.76, // top 24 % de golpes fuertes con notas dobles
    minChordGap: 0.4,
    approach: DIFFICULTIES.hard.approach,
  },
}

const CHORD_PAIRS: [number, number][] = [
  [0, 2],
  [1, 3],
  [0, 3],
  [1, 2],
  [0, 1],
  [2, 3],
]

const BURST_PATTERNS: number[][] = [
  [0, 1, 2, 3],
  [3, 2, 1, 0],
  [0, 2, 1, 3],
  [3, 1, 2, 0],
  [1, 2, 3, 1],
  [2, 1, 0, 2],
]

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const nextPaint = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => window.setTimeout(resolve, 0))
  })

/**
 * Analiza un AudioBuffer y construye el objeto Song sincronizado con la pista real.
 */
export async function analyzeAudioBuffer(
  buffer: AudioBuffer,
  difficulty: Difficulty,
  trackTitle?: string,
): Promise<BeatAnalysisResult> {
  // Ceder un frame para que la UI pinte "Analizando ritmo..." de inmediato
  await nextPaint()

  const sr = buffer.sampleRate
  const length = buffer.length
  const channels = buffer.numberOfChannels
  const audioDuration = buffer.duration

  // 1. Mezclar a mono
  const mono = new Float32Array(length)
  if (channels === 1) {
    mono.set(buffer.getChannelData(0))
  } else {
    const ch0 = buffer.getChannelData(0)
    const ch1 = buffer.getChannelData(1)
    for (let i = 0; i < length; i++) {
      mono[i] = (ch0[i] + ch1[i]) * 0.5
    }
  }

  // Ceder otro micro-turno en pistas largas (> 3 min) para mantener la animación fluida
  if (audioDuration > 120) await nextPaint()

  // 2. Energía por ventanas cortas (~24 ms ventana, ~12 ms salto) en 2 bandas:
  //    - Baja (< 180 Hz): bombo y bajo
  //    - Media/Alta + derivada (> 180 Hz): guitarra, tarola y ataque de púa
  const winSize = Math.max(256, Math.round(sr * 0.024))
  const hopSize = Math.max(128, Math.round(sr * 0.012))
  const numFrames = Math.max(1, Math.floor((length - winSize) / hopSize))

  const lowEnergy = new Float32Array(numFrames)
  const midEnergy = new Float32Array(numFrames)

  // Filtro IIR paso-bajo de 1 polo (~180 Hz)
  const rc = 1 / (2 * Math.PI * 180)
  const dtSample = 1 / sr
  const alpha = dtSample / (rc + dtSample)

  let lp = 0
  let prevSample = 0
  let sampleCursor = 0

  // Procesar muestras de forma continua manteniendo el estado del filtro IIR
  // usando bloques de hopSize y acumulando energía en ventanas deslizantes
  const hopLowSq = new Float32Array(numFrames + 2)
  const hopMidSq = new Float32Array(numFrames + 2)
  const totalHops = Math.min(numFrames + 2, Math.floor(length / hopSize))

  for (let h = 0; h < totalHops; h++) {
    let sumLow = 0
    let sumMid = 0
    const end = Math.min(length, sampleCursor + hopSize)
    for (let i = sampleCursor; i < end; i++) {
      const x = mono[i]
      lp += alpha * (x - lp)
      const hp = x - lp
      const transient = x - prevSample
      prevSample = x
      sumLow += lp * lp
      sumMid += hp * hp + transient * transient * 0.65
    }
    const count = Math.max(1, end - sampleCursor)
    hopLowSq[h] = sumLow / count
    hopMidSq[h] = sumMid / count
    sampleCursor = end
  }

  // Ventana de ~24 ms = combinación de 2 hops consecutivos de 12 ms
  for (let f = 0; f < numFrames; f++) {
    lowEnergy[f] = Math.sqrt((hopLowSq[f] + hopLowSq[f + 1]) * 0.5)
    midEnergy[f] = Math.sqrt((hopMidSq[f] + hopMidSq[f + 1]) * 0.5)
  }

  // 3. Flujo de energía logarítmico rectificado (Half-Wave Rectified Onset Flux)
  const rawFlux = new Float32Array(numFrames)
  const lowShare = new Float32Array(numFrames)
  const LOG_GAIN = 28

  for (let f = 1; f < numFrames; f++) {
    const dLow = Math.max(0, Math.log1p(LOG_GAIN * lowEnergy[f]) - Math.log1p(LOG_GAIN * lowEnergy[f - 1]))
    const dMid = Math.max(0, Math.log1p(LOG_GAIN * midEnergy[f]) - Math.log1p(LOG_GAIN * midEnergy[f - 1]))
    const total = dLow * 1.18 + dMid * 1.0
    rawFlux[f] = total
    lowShare[f] = total > 1e-6 ? (dLow * 1.18) / total : 0.5
  }

  // Suavizado ligero de 3 puntos para evitar picos dobles espurios en un mismo golpe
  const flux = new Float32Array(numFrames)
  for (let f = 1; f < numFrames - 1; f++) {
    flux[f] = rawFlux[f - 1] * 0.22 + rawFlux[f] * 0.56 + rawFlux[f + 1] * 0.22
  }

  // 4. Estimación automática de BPM por autocorrelación de la envolvente de onsets (88..184 BPM)
  const frameRate = sr / hopSize
  const detectedBpm = estimateBpm(flux, frameRate)

  // 5. Detección de picos con umbral adaptativo local (±0.75 s) usando sumas prefijas O(N)
  const cfg = FILTER_CONFIG[difficulty]
  let candidates = extractPeaks(flux, lowShare, frameRate, audioDuration, cfg.sensitivity)

  // Salvaguarda para pistas muy suaves o ambientales con pocos transitorios marcados
  const minDesiredNotes = Math.max(6, Math.floor(audioDuration * 0.45))
  if (candidates.length < minDesiredNotes) {
    candidates = extractPeaks(flux, lowShare, frameRate, audioDuration, cfg.sensitivity * 0.52)
  }
  if (candidates.length < 4 && audioDuration > 2) {
    candidates = buildFallbackPulsePeaks(audioDuration, detectedBpm)
  }

  // 6. Filtrado de densidad según dificultad (conservando el golpe más fuerte dentro de minGap)
  const selected = filterPeaksByMinGap(candidates, cfg.minGap)

  // 7. Asignación musical de carriles + acordes dobles en picos fuertes
  const seed = computeBufferSeed(mono, difficulty)
  const notes = assignMusicalLanes(selected, cfg, seed)

  const beat = 60 / detectedBpm
  const barLen = beat * 4
  const totalDuration = audioDuration + 0.45
  const bars = Math.max(1, Math.ceil(totalDuration / barLen))

  const song: Song = {
    difficulty,
    bpm: detectedBpm,
    beat,
    bars,
    countIn: 0, // el conteo previo ocurre durante el lead-in negativo antes de t = 0
    duration: totalDuration,
    approach: cfg.approach,
    notes,
    events: [],
    isCustomAudio: true,
    title: trackTitle,
  }

  return {
    song,
    detectedBpm,
    noteCount: notes.length,
    audioDuration,
  }
}

/* ---------- Funciones internas de DSP y patrón musical ---------- */

function extractPeaks(
  flux: Float32Array,
  lowShare: Float32Array,
  frameRate: number,
  audioDuration: number,
  sensitivity: number,
): OnsetPeak[] {
  const n = flux.length
  const prefix = new Float64Array(n + 1)
  const prefixSq = new Float64Array(n + 1)
  for (let i = 0; i < n; i++) {
    prefix[i + 1] = prefix[i] + flux[i]
    prefixSq[i + 1] = prefixSq[i] + flux[i] * flux[i]
  }

  const globalMean = prefix[n] / Math.max(1, n)
  const noiseFloor = Math.max(0.008, globalMean * 0.45)
  const radius = Math.max(12, Math.round(frameRate * 0.75))

  // Dejar un margen final de 0.35 s para que la última nota no quede cortada al acabar el archivo
  const minTime = 0.12
  const maxTime = Math.max(minTime + 0.2, audioDuration - 0.35)

  const peaks: OnsetPeak[] = []
  for (let i = 2; i < n - 2; i++) {
    const val = flux[i]
    if (val <= noiseFloor) continue
    if (!(val > flux[i - 1] && val >= flux[i + 1] && val >= flux[i - 2] && val >= flux[i + 2])) {
      continue
    }

    const t = i / frameRate
    if (t < minTime || t > maxTime) continue

    const a = Math.max(0, i - radius)
    const b = Math.min(n - 1, i + radius)
    const count = Math.max(1, b - a + 1)
    const mean = (prefix[b + 1] - prefix[a]) / count
    const variance = Math.max(0, (prefixSq[b + 1] - prefixSq[a]) / count - mean * mean)
    const std = Math.sqrt(variance)

    const threshold = mean + sensitivity * std
    if (val > threshold) {
      const strength = (val - mean) / (std + 1e-4)
      peaks.push({
        t,
        strength,
        lowRatio: lowShare[i],
      })
    }
  }

  return peaks
}

function filterPeaksByMinGap(peaks: OnsetPeak[], minGap: number): OnsetPeak[] {
  if (!peaks.length) return []
  const out: OnsetPeak[] = [peaks[0]]

  for (let i = 1; i < peaks.length; i++) {
    const cur = peaks[i]
    const prev = out[out.length - 1]
    if (cur.t - prev.t >= minGap) {
      out.push(cur)
    } else if (cur.strength > prev.strength * 1.08) {
      // Si hay dos picos muy juntos, conservar el golpe principal más fuerte
      out[out.length - 1] = cur
    }
  }

  return out
}

function estimateBpm(flux: Float32Array, frameRate: number): number {
  // Analizar hasta 75 segundos centrales de la canción para rapidez y estabilidad
  const maxFrames = Math.min(flux.length, Math.round(frameRate * 75))
  const startOffset = flux.length > maxFrames ? Math.floor((flux.length - maxFrames) * 0.25) : 0
  const len = maxFrames

  const minBpm = 88
  const maxBpm = 184
  const minLag = Math.max(2, Math.round((frameRate * 60) / maxBpm))
  const maxLag = Math.min(Math.floor(len / 2), Math.round((frameRate * 60) / minBpm))

  if (maxLag <= minLag) return 128

  let bestLag = Math.round((frameRate * 60) / 128)
  let bestScore = -1

  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0
    // Paso de 2 frames para acelerar la autocorrelación sin perder precisión
    for (let i = 0; i < len - lag; i += 2) {
      sum += flux[startOffset + i] * flux[startOffset + i + lag]
    }
    // Ligera preferencia perceptual hacia el rango rock/pop estándar (115–155 BPM)
    const bpmCandidate = (frameRate * 60) / lag
    const prior = 1 - Math.abs(bpmCandidate - 135) * 0.0012
    const score = sum * prior
    if (score > bestScore) {
      bestScore = score
      bestLag = lag
    }
  }

  const rawBpm = Math.round((frameRate * 60) / bestLag)
  return Math.max(minBpm, Math.min(maxBpm, rawBpm))
}

function buildFallbackPulsePeaks(duration: number, bpm: number): OnsetPeak[] {
  const beat = 60 / Math.max(80, bpm)
  const peaks: OnsetPeak[] = []
  for (let t = beat; t < duration - 0.4; t += beat) {
    peaks.push({ t, strength: 1.5, lowRatio: 0.5 })
  }
  return peaks
}

function computeBufferSeed(mono: Float32Array, diff: Difficulty): number {
  let hash = diff === 'easy' ? 0x13579bdf : diff === 'normal' ? 0x2468ace0 : 0xf0e1d2c3
  const step = Math.max(1, Math.floor(mono.length / 64))
  for (let i = 0; i < mono.length; i += step) {
    const q = Math.round((mono[i] + 1) * 5000)
    hash = Math.imul(hash ^ q, 0x01000193) >>> 0
  }
  return hash || 0xb0cc41
}

function assignMusicalLanes(
  peaks: OnsetPeak[],
  cfg: DifficultyFilterConfig,
  seed: number,
): Note[] {
  if (!peaks.length) return []
  const rnd = mulberry32(seed)

  // Calcular umbral de fuerza para acordes dobles según el cuantil de la pista
  let chordStrengthThreshold = Infinity
  if (cfg.chordQuantile <= 1) {
    const sorted = peaks.map((p) => p.strength).sort((a, b) => a - b)
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * cfg.chordQuantile))
    chordStrengthThreshold = sorted[idx] ?? Infinity
  }

  const notes: Note[] = []
  const lastLaneTime = [-10, -10, -10, -10]
  let lastLane = -1
  let sameLaneStreak = 0
  let lastChordTime = -10
  let activePattern = BURST_PATTERNS[0]
  let patternStep = 0
  let id = 0

  const pushNote = (t: number, lane: number) => {
    notes.push({ id: id++, t, lane })
    lastLaneTime[lane] = t
    if (lane === lastLane) {
      sameLaneStreak += 1
    } else {
      lastLane = lane
      sameLaneStreak = 1
    }
  }

  for (let i = 0; i < peaks.length; i++) {
    const p = peaks[i]
    const prevT = i > 0 ? peaks[i - 1].t : -10
    const dt = p.t - prevT

    // Acordes dobles en los golpes más intensos (Normal y Difícil)
    const wantsChord =
      p.strength >= chordStrengthThreshold &&
      p.t - lastChordTime >= cfg.minChordGap &&
      dt >= 0.16

    if (wantsChord) {
      const validPairs = CHORD_PAIRS.filter(
        ([a, b]) => p.t - lastLaneTime[a] >= cfg.minSameLane && p.t - lastLaneTime[b] >= cfg.minSameLane,
      )
      if (validPairs.length > 0) {
        const [a, b] = validPairs[Math.floor(rnd() * validPairs.length)]
        pushNote(p.t, a)
        pushNote(p.t, b)
        lastChordTime = p.t
        continue
      }
    }

    // Ráfagas rápidas (solos de guitarra / redobles): usar patrones fluidos en escalera/ola
    if (dt < 0.21) {
      if (patternStep === 0 || patternStep >= activePattern.length) {
        activePattern = BURST_PATTERNS[Math.floor(rnd() * BURST_PATTERNS.length)]
        patternStep = 0
      }
      let lane = activePattern[patternStep++]
      if (
        (lane === lastLane && sameLaneStreak >= 2) ||
        p.t - lastLaneTime[lane] < cfg.minSameLane * 0.75
      ) {
        lane = pickAvailableLane(p.t, lastLaneTime, cfg.minSameLane, lastLane, sameLaneStreak, p.lowRatio, rnd)
      }
      pushNote(p.t, lane)
      continue
    }

    patternStep = 0
    const lane = pickAvailableLane(p.t, lastLaneTime, cfg.minSameLane, lastLane, sameLaneStreak, p.lowRatio, rnd)
    pushNote(p.t, lane)
  }

  notes.sort((a, b) => a.t - b.t || a.lane - b.lane)
  notes.forEach((n, idx) => {
    n.id = idx
  })
  return notes
}

function pickAvailableLane(
  t: number,
  lastLaneTime: number[],
  minSameLane: number,
  lastLane: number,
  sameLaneStreak: number,
  lowRatio: number,
  rnd: () => number,
): number {
  // Evitar estrictamente repetir el mismo carril 3+ veces seguidas y respetar minSameLane
  const candidates = [0, 1, 2, 3].filter((l) => {
    if (sameLaneStreak >= 2 && l === lastLane) return false
    return t - lastLaneTime[l] >= minSameLane - 1e-5
  })

  const pool =
    candidates.length > 0
      ? candidates
      : [0, 1, 2, 3].filter((l) => !(sameLaneStreak >= 3 && l === lastLane))

  // Preferir cambio de carril para que el patrón se sienta dinámico
  const varied = pool.filter((l) => l !== lastLane)
  const usable = varied.length > 0 && rnd() < 0.86 ? varied : pool

  // Sesgo musical sutil: golpes graves (bombo/bajo) tienden a carriles 0/1, guitarra/tarola a 2/3
  const preferredHalf = lowRatio > 0.56 ? [0, 1] : [2, 3]
  const bandMatched = usable.filter((l) => preferredHalf.includes(l))
  const finalList = bandMatched.length > 0 && rnd() < 0.65 ? bandMatched : usable

  return finalList[Math.floor(rnd() * finalList.length)]
}

/**
 * Kessoku Jam — generación de canciones y charts.
 * Todo es procedural y determinista (semilla fija por dificultad):
 * la misma dificultad produce siempre la misma canción, sin archivos externos.
 */

export type Difficulty = 'easy' | 'normal' | 'hard'

export interface Note {
  id: number
  t: number // segundos desde el inicio de la canción
  lane: number // 0..3
}

export type EventKind = 'kick' | 'snare' | 'hat' | 'crash' | 'stick' | 'bass' | 'chord' | 'clean' | 'lead'

export interface MusicEvent {
  t: number
  kind: EventKind
  freqs?: number[]
  dur?: number
  vel?: number
}

export interface Song {
  difficulty: Difficulty
  bpm: number
  beat: number // duración de un pulso (s)
  bars: number
  countIn: number // fin de la cuenta regresiva (s)
  duration: number // fin total (s), incluye la cola del último acorde
  approach: number // segundos que tarda una nota en caer hasta la línea
  notes: Note[]
  events: MusicEvent[]
  isCustomAudio?: boolean
  title?: string
}

export interface DifficultyInfo {
  label: string
  subtitle: string
  bpm: number
  bars: number
  approach: number
  stars: number
  seed: number
}

export const DIFFICULTIES: Record<Difficulty, DifficultyInfo> = {
  easy: { label: 'Fácil', subtitle: 'Práctica en el clóset', bpm: 100, bars: 21, approach: 1.82, stars: 1, seed: 0xb0cc41 },
  normal: { label: 'Normal', subtitle: 'Ensayo en Starry', bpm: 120, bars: 27, approach: 1.48, stars: 2, seed: 0x57a77 },
  hard: { label: 'Difícil', subtitle: 'Modo Guitarhero', bpm: 150, bars: 33, approach: 1.18, stars: 3, seed: 0x6e7042 },
}

/* ---------- utilidades ---------- */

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

const mtof = (m: number) => 440 * Math.pow(2, (m - 69) / 12)

interface Chord { root: number; third: number } // root en MIDI (octava 3), third 3|4

// Re mayor: D – A – Bm – G (estrofa) y G – A – D – Bm (coro)
const D: Chord = { root: 50, third: 4 }
const A: Chord = { root: 45, third: 4 }
const Bm: Chord = { root: 47, third: 3 }
const G: Chord = { root: 43, third: 4 }
const VERSE = [D, A, Bm, G]
const CHORUS = [G, A, D, Bm]

const LANE_PAIRS: [number, number][] = [[0, 2], [1, 3], [0, 3], [1, 2], [0, 2], [1, 3], [0, 1], [2, 3]]

/* ---------- generador ---------- */

export function buildSong(difficulty: Difficulty): Song {
  const info = DIFFICULTIES[difficulty]
  const rnd = mulberry32(info.seed)
  const beat = 60 / info.bpm
  const barLen = beat * 4
  const notes: Note[] = []
  const events: MusicEvent[] = []
  const lastLaneTime = [-10, -10, -10, -10]
  let lastLane = -1
  let id = 0

  // separación mínima entre dos notas del mismo carril (evita "jacks" imposibles)
  const minSameLane = difficulty === 'hard' ? beat * 0.5 : beat * 0.75

  const freeLane = (t: number, avoid: number[] = []): number => {
    const options = [0, 1, 2, 3].filter((l) => !avoid.includes(l) && t - lastLaneTime[l] >= minSameLane - 1e-6)
    const pool = options.length ? options : [0, 1, 2, 3].filter((l) => !avoid.includes(l))
    // preferir no repetir el carril anterior
    const varied = pool.filter((l) => l !== lastLane)
    const list = varied.length ? varied : pool
    return list[Math.floor(rnd() * list.length)]
  }

  const addNote = (t: number, lane: number) => {
    notes.push({ id: id++, t, lane })
    lastLaneTime[lane] = t
    lastLane = lane
  }

  const addSingle = (t: number) => addNote(t, freeLane(t))

  const addDouble = (t: number) => {
    const ok = LANE_PAIRS.filter(([a, b]) => t - lastLaneTime[a] >= minSameLane && t - lastLaneTime[b] >= minSameLane)
    if (!ok.length) return addSingle(t)
    const [a, b] = ok[Math.floor(rnd() * ok.length)]
    addNote(t, a)
    addNote(t, b)
  }

  const addStair = (t0: number, step: number, count: number) => {
    const up = rnd() > 0.5
    const start = up ? 0 : 3
    for (let i = 0; i < count; i++) {
      const lane = up ? (start + i) % 4 : (start - i + 4) % 4
      addNote(t0 + i * step, lane)
    }
  }

  // bar 0 = cuenta regresiva; último bar = acorde final
  for (let bar = 0; bar < info.bars; bar++) {
    const t0 = bar * barLen
    const isCountIn = bar === 0
    const isFinal = bar === info.bars - 1
    const section = Math.floor((bar - 1) / 4)
    const chorus = section % 2 === 1
    const chord = (chorus ? CHORUS : VERSE)[(bar - 1 + 4) % 4]
    const sectionStart = (bar - 1) % 4 === 0

    /* ----- música ----- */
    if (isCountIn) {
      for (let b = 0; b < 4; b++) events.push({ t: t0 + b * beat, kind: 'stick', vel: b === 0 ? 1 : 0.7 })
      continue
    }

    const power = [mtof(chord.root), mtof(chord.root + 7), mtof(chord.root + 12)]
    const triad = [mtof(chord.root + 12), mtof(chord.root + 12 + chord.third), mtof(chord.root + 19)]

    if (isFinal) {
      events.push({ t: t0, kind: 'crash', vel: 1 })
      events.push({ t: t0, kind: 'kick', vel: 1 })
      events.push({ t: t0, kind: 'bass', freqs: [mtof(D.root - 12)], dur: barLen, vel: 1 })
      events.push({ t: t0, kind: difficulty === 'easy' ? 'clean' : 'chord', freqs: [mtof(50), mtof(57), mtof(62)], dur: barLen * 1.2, vel: 1 })
      // nota final: acorde de dos notas
      addNote(t0, 0)
      addNote(t0, 3)
      continue
    }

    if (sectionStart) events.push({ t: t0, kind: 'crash', vel: chorus ? 0.9 : 0.6 })

    for (let b = 0; b < 4; b++) {
      const tb = t0 + b * beat
      if (b === 0 || b === 2) events.push({ t: tb, kind: 'kick', vel: 1 })
      if (b === 1 || b === 3) events.push({ t: tb, kind: 'snare', vel: 0.9 })
      if (difficulty !== 'easy' && chorus && b === 2) events.push({ t: tb + beat * 0.5, kind: 'kick', vel: 0.8 })
      events.push({ t: tb, kind: 'hat', vel: 0.8 })
      if (difficulty !== 'easy') events.push({ t: tb + beat / 2, kind: 'hat', vel: 0.5 })

      // bajo en corcheas
      for (let e = 0; e < 2; e++) {
        events.push({ t: tb + e * beat * 0.5, kind: 'bass', freqs: [mtof(chord.root - 12)], dur: beat * 0.45, vel: e === 0 ? 1 : 0.75 })
      }
    }

    if (difficulty === 'easy') {
      events.push({ t: t0, kind: 'clean', freqs: triad, dur: beat * 2, vel: 0.9 })
      events.push({ t: t0 + beat * 2, kind: 'clean', freqs: triad, dur: beat * 2, vel: 0.75 })
    } else if (chorus) {
      events.push({ t: t0, kind: 'chord', freqs: power, dur: beat * 1.8, vel: 1 })
      for (let e = 4; e < 8; e++) events.push({ t: t0 + e * beat * 0.5, kind: 'chord', freqs: power, dur: beat * 0.4, vel: 0.8 })
    } else {
      for (let e = 0; e < 8; e++) events.push({ t: t0 + e * beat * 0.5, kind: 'chord', freqs: power, dur: beat * 0.35, vel: e % 2 ? 0.6 : 0.85 })
    }

    /* ----- chart ----- */
    const noteStart = notes.length
    for (let b = 0; b < 4; b++) {
      const tb = t0 + b * beat
      if (difficulty === 'easy') {
        const p = b === 0 ? 1 : chorus ? 0.85 : 0.65
        if (rnd() < p) addSingle(tb)
      } else if (difficulty === 'normal') {
        if (b === 0 || rnd() < 0.85) {
          if (chorus && (b === 0 || b === 2) && rnd() < 0.3) addDouble(tb)
          else addSingle(tb)
        }
        if (rnd() < (chorus ? 0.5 : 0.3)) addSingle(tb + beat / 2)
      } else {
        // difícil: semicorcheas en ráfaga, muchas notas dobles
        if (chorus && b % 2 === 1 && rnd() < 0.35) {
          addStair(tb, beat / 4, 4)
          continue
        }
        if (rnd() < 0.4) addDouble(tb)
        else addSingle(tb)
        if (rnd() < 0.75) {
          if (rnd() < 0.15) addDouble(tb + beat / 2)
          else addSingle(tb + beat / 2)
        }
      }
    }

    // melodía: cada nota del chart suena como un tono del acorde (el chart "es" la canción)
    const tones = [0, chord.third, 7, 12]
    for (let i = noteStart; i < notes.length; i++) {
      const n = notes[i]
      events.push({ t: n.t, kind: 'lead', freqs: [mtof(chord.root + 24 + tones[n.lane])], dur: beat * 0.5, vel: difficulty === 'hard' ? 0.55 : 0.75 })
    }
  }

  notes.sort((a, b) => a.t - b.t || a.lane - b.lane)
  notes.forEach((n, i) => { n.id = i })
  events.sort((a, b) => a.t - b.t)

  return {
    difficulty,
    bpm: info.bpm,
    beat,
    bars: info.bars,
    countIn: barLen,
    duration: info.bars * barLen + 0.6,
    approach: info.approach,
    notes,
    events,
  }
}

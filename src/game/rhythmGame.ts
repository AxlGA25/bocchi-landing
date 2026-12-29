/**
 * Kessoku Jam — Motor principal en HTML5 Canvas (4 carriles estilo osu!mania / Piano Tiles).
 * Maneja renderizado de alta densidad (DPR), notas anchas y legibles, ventanas amigables por
 * dificultad, haces de luz intensos al lograr PERFECT, partículas aditivas y estados de Bocchi.
 */

import type { AudioPlayer } from './audioPlayer.ts'
import { buildSong, DIFFICULTIES, type Difficulty, type Note, type Song } from './charts.ts'
import { SynthAudio, type HitGrade } from './synthAudio.ts'

export type BocchiMood = 'shy' | 'guitarhero' | 'glitch'
export type Rank = 'S' | 'A' | 'B' | 'C'

export interface CustomTrackRun {
  song: Song
  buffer: AudioBuffer
  trackKey: string
}

interface AudioDriver {
  pause(): void
  resume(): void
  stop(): void
  getSongTime(): number
  playHitSfx(lane: number, grade: HitGrade): void
  playTapSfx(lane: number): void
}

export interface GameSnapshot {
  score: number
  combo: number
  maxCombo: number
  accuracy: number // 0..100
  perfect: number
  good: number
  miss: number
  mood: BocchiMood
  progress: number // 0..1
  lastGrade: HitGrade | null
}

export interface GameResult extends GameSnapshot {
  difficulty: Difficulty
  rank: Rank
  highScore: number
  isNewRecord: boolean
}

export interface RhythmGameCallbacks {
  onHudUpdate: (snap: GameSnapshot) => void
  onFinish: (result: GameResult) => void
  onLaneJudge?: (lane: number, grade: HitGrade) => void
}

export const LANE_COLORS = ['#ff6eb4', '#38bdf8', '#facc15', '#a855f7'] as const
export const LANE_KEYS = ['D', 'F', 'J', 'K'] as const

interface TimingWindows {
  perfect: number
  good: number
  earlyMiss: number
}

// Ventanas de tiempo amigables y responsivas adaptadas por dificultad
const TIMING_BY_DIFF: Record<Difficulty, TimingWindows> = {
  easy: { perfect: 0.105, good: 0.195, earlyMiss: 0.265 },
  normal: { perfect: 0.09, good: 0.172, earlyMiss: 0.245 },
  hard: { perfect: 0.078, good: 0.15, earlyMiss: 0.22 },
}

const MAX_PARTICLES = 140
const STORAGE_PREFIX = 'bocchi_kessoku_hi_'

function buildStorageKey(diff: Difficulty, trackKey = ''): string {
  return trackKey ? `${STORAGE_PREFIX}${trackKey}_${diff}` : `${STORAGE_PREFIX}${diff}`
}

export function getHighScore(diff: Difficulty, trackKey = ''): number {
  try {
    const raw = window.localStorage.getItem(buildStorageKey(diff, trackKey))
    const n = raw ? Number.parseInt(raw, 10) : 0
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

export function saveHighScore(
  diff: Difficulty,
  score: number,
  trackKey = '',
): { highScore: number; isNewRecord: boolean } {
  const prev = getHighScore(diff, trackKey)
  if (score > prev) {
    try {
      window.localStorage.setItem(buildStorageKey(diff, trackKey), String(score))
    } catch {
      // ignore storage errors
    }
    return { highScore: score, isNewRecord: score > 0 }
  }
  return { highScore: prev, isNewRecord: false }
}

export function computeRank(accuracy: number): Rank {
  if (accuracy >= 92) return 'S'
  if (accuracy >= 80) return 'A'
  if (accuracy >= 65) return 'B'
  return 'C'
}

interface ActiveNote extends Note {
  judged: boolean
  hitGrade?: HitGrade
}

interface BurstParticle {
  x: number
  y: number
  vx: number
  vy: number
  life: number
  maxLife: number
  color: string
  size: number
  sparkle: boolean
}

interface HitRing {
  lane: number
  life: number
  maxLife: number
  color: string
  grade: HitGrade
  scaleMax: number
}

interface FloatingJudge {
  text: HitGrade
  color: string
  laneColor: string
  comboSnapshot: number
  life: number
  maxLife: number
}

export class RhythmGame {
  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D
  private synthAudio: SynthAudio
  private audioPlayer: AudioPlayer
  private audio: AudioDriver
  private cb: RhythmGameCallbacks

  private song: Song | null = null
  private notes: ActiveNote[] = []
  private difficulty: Difficulty = 'normal'
  private trackKey = ''

  private running = false
  private paused = false
  private rafId = 0
  private lastFrameMs = 0

  private width = 390
  private height = 600
  private hitY = 530

  // Estado de partida
  private score = 0
  private combo = 0
  private maxCombo = 0
  private perfect = 0
  private good = 0
  private miss = 0
  private consecutiveMisses = 0
  private mood: BocchiMood = 'shy'
  private lastGrade: HitGrade | null = null

  // Iluminación y feedback visual por carril
  private laneFlash = [0, 0, 0, 0] // brillo al presionar tecla
  private lanePerfectBeam = [0, 0, 0, 0] // haz vertical brillante a todo lo alto en PERFECT
  private laneGoodBeam = [0, 0, 0, 0] // brillo moderado en GOOD
  private laneMissFlash = [0, 0, 0, 0] // parpadeo rojo/glitch sutil en MISS
  private laneHeld = [false, false, false, false]
  private hitLineFlash = 0 // destello intenso en la línea de acierto
  private hitLineColor = '#facc15'

  private rings: HitRing[] = []
  private particles: BurstParticle[] = []
  private floatingJudge: FloatingJudge | null = null

  constructor(
    canvas: HTMLCanvasElement,
    synthAudio: SynthAudio,
    audioPlayer: AudioPlayer,
    callbacks: RhythmGameCallbacks,
  ) {
    this.canvas = canvas
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas 2D no disponible')
    this.ctx = context
    this.synthAudio = synthAudio
    this.audioPlayer = audioPlayer
    this.audio = synthAudio
    this.cb = callbacks
  }

  resize(): void {
    const rect = this.canvas.getBoundingClientRect()
    const w = Math.max(260, Math.floor(rect.width))
    const h = Math.max(280, Math.floor(rect.height))
    const dpr = Math.min(window.devicePixelRatio || 1, 2)

    this.width = w
    this.height = h
    this.hitY = Math.round(h * 0.885)

    this.canvas.width = Math.round(w * dpr)
    this.canvas.height = Math.round(h * dpr)
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  start(difficulty: Difficulty, customTrack?: CustomTrackRun): void {
    this.stop()
    this.difficulty = difficulty

    if (customTrack) {
      this.audio = this.audioPlayer
      this.song = customTrack.song
      this.trackKey = customTrack.trackKey
    } else {
      this.audio = this.synthAudio
      this.song = buildSong(difficulty)
      this.trackKey = ''
    }

    this.notes = this.song.notes.map((n) => ({ ...n, judged: false }))

    this.score = 0
    this.combo = 0
    this.maxCombo = 0
    this.perfect = 0
    this.good = 0
    this.miss = 0
    this.consecutiveMisses = 0
    this.mood = 'shy'
    this.lastGrade = null

    this.laneFlash = [0, 0, 0, 0]
    this.lanePerfectBeam = [0, 0, 0, 0]
    this.laneGoodBeam = [0, 0, 0, 0]
    this.laneMissFlash = [0, 0, 0, 0]
    this.laneHeld = [false, false, false, false]
    this.hitLineFlash = 0
    this.rings = []
    this.particles = []
    this.floatingJudge = null

    this.resize()
    this.running = true
    this.paused = false
    this.lastFrameMs = performance.now()

    this.emitHud(0)
    if (customTrack) {
      this.audioPlayer.start(customTrack.buffer, 1.5)
    } else {
      this.synthAudio.start(this.song)
    }
    this.rafId = requestAnimationFrame((now) => this.loop(now))
  }

  pause(): void {
    if (!this.running || this.paused) return
    this.paused = true
    this.laneHeld = [false, false, false, false]
    cancelAnimationFrame(this.rafId)
    this.rafId = 0
    this.audio.pause()
  }

  resume(): void {
    if (!this.running || !this.paused) return
    this.paused = false
    this.audio.resume()
    this.lastFrameMs = performance.now()
    this.rafId = requestAnimationFrame((now) => this.loop(now))
  }

  stop(): void {
    this.running = false
    this.paused = false
    cancelAnimationFrame(this.rafId)
    this.rafId = 0
    this.laneHeld = [false, false, false, false]
    this.synthAudio.stop()
    this.audioPlayer.stop()
  }

  isRunning(): boolean {
    return this.running
  }

  isPaused(): boolean {
    return this.paused
  }

  getDifficulty(): Difficulty {
    return this.difficulty
  }

  /** Recibe pulsación de carril (0..3) desde teclado o teclas táctiles tipo piano. */
  pressLane(lane: number): void {
    if (!this.running || this.paused || !this.song || lane < 0 || lane > 3) return
    this.laneHeld[lane] = true
    this.laneFlash[lane] = 1

    const t = this.audio.getSongTime()
    const win = TIMING_BY_DIFF[this.difficulty]

    // Buscar la nota no juzgada más cercana en este carril
    let best: ActiveNote | null = null
    let bestAbs = Infinity
    for (let i = 0; i < this.notes.length; i++) {
      const n = this.notes[i]
      if (n.judged || n.lane !== lane) continue
      const dt = t - n.t
      if (dt < -win.earlyMiss) break
      const abs = Math.abs(dt)
      if (abs < bestAbs) {
        bestAbs = abs
        best = n
      }
    }

    if (!best) {
      // Toque en vacío: clic táctil suave sin penalizar combo
      this.audio.playTapSfx(lane)
      return
    }

    if (bestAbs <= win.perfect) {
      best.judged = true
      best.hitGrade = 'PERFECT'
      this.registerJudgment(lane, 'PERFECT')
    } else if (bestAbs <= win.good) {
      best.judged = true
      best.hitGrade = 'GOOD'
      this.registerJudgment(lane, 'GOOD')
    } else if (bestAbs <= win.earlyMiss) {
      best.judged = true
      best.hitGrade = 'MISS'
      this.registerJudgment(lane, 'MISS')
    } else {
      this.audio.playTapSfx(lane)
    }
  }

  releaseLane(lane: number): void {
    if (lane >= 0 && lane <= 3) {
      this.laneHeld[lane] = false
    }
  }

  /** Permite tocar directamente sobre el canvas para activar el carril correspondiente. */
  pressAtCanvasX(clientX: number): number {
    const rect = this.canvas.getBoundingClientRect()
    if (rect.width <= 0) return -1
    const rel = (clientX - rect.left) / rect.width
    const lane = Math.max(0, Math.min(3, Math.floor(rel * 4)))
    this.pressLane(lane)
    return lane
  }

  /* ---------- Lógica de juicio y estado ---------- */

  private registerJudgment(lane: number, grade: HitGrade): void {
    this.lastGrade = grade
    if (grade === 'PERFECT') {
      this.score += 300
      this.combo += 1
      this.perfect += 1
      this.consecutiveMisses = 0
    } else if (grade === 'GOOD') {
      this.score += 150
      this.combo += 1
      this.good += 1
      this.consecutiveMisses = 0
    } else {
      this.combo = 0
      this.miss += 1
      this.consecutiveMisses += 1
    }

    if (this.combo > this.maxCombo) this.maxCombo = this.combo

    // Actualizar reacción en vivo de Bocchi
    if (this.consecutiveMisses >= 3) {
      this.mood = 'glitch'
    } else if (this.combo >= 15) {
      this.mood = 'guitarhero'
    } else {
      this.mood = 'shy'
    }

    this.audio.playHitSfx(lane, grade)
    this.cb.onLaneJudge?.(lane, grade)
    this.spawnFeedback(lane, grade)
    this.emitHud()
  }

  private getAccuracy(): number {
    const total = this.perfect + this.good + this.miss
    if (total === 0) return 100
    const weighted = this.perfect * 300 + this.good * 150
    return Math.round((weighted / (total * 300)) * 1000) / 10
  }

  private emitHud(progressOverride?: number): void {
    const progress =
      progressOverride ??
      (this.song ? Math.max(0, Math.min(1, this.audio.getSongTime() / this.song.duration)) : 0)

    this.cb.onHudUpdate({
      score: this.score,
      combo: this.combo,
      maxCombo: this.maxCombo,
      accuracy: this.getAccuracy(),
      perfect: this.perfect,
      good: this.good,
      miss: this.miss,
      mood: this.mood,
      progress,
      lastGrade: this.lastGrade,
    })
  }

  private spawnFeedback(lane: number, grade: HitGrade): void {
    const laneW = this.width / 4
    const cx = lane * laneW + laneW / 2
    const cy = this.hitY
    const laneColor = LANE_COLORS[lane]

    if (grade === 'PERFECT') {
      // Haz vertical intenso a todo el carril + destello fuerte en la línea de acierto
      this.lanePerfectBeam[lane] = 1
      this.hitLineFlash = 1
      this.hitLineColor = laneColor

      // Doble anillo expansivo luminoso
      this.rings.push({
        lane,
        life: 0,
        maxLife: 0.36,
        color: laneColor,
        grade,
        scaleMax: 0.62,
      })
      this.rings.push({
        lane,
        life: 0,
        maxLife: 0.22,
        color: '#ffffff',
        grade,
        scaleMax: 0.42,
      })
    } else if (grade === 'GOOD') {
      this.laneGoodBeam[lane] = 1
      this.hitLineFlash = Math.max(this.hitLineFlash, 0.45)
      this.hitLineColor = laneColor

      this.rings.push({
        lane,
        life: 0,
        maxLife: 0.26,
        color: laneColor,
        grade,
        scaleMax: 0.46,
      })
    } else {
      this.laneMissFlash[lane] = 1
    }

    // Partículas luminosas
    const count = grade === 'PERFECT' ? 24 : grade === 'GOOD' ? 10 : 5
    for (let i = 0; i < count; i++) {
      if (this.particles.length >= MAX_PARTICLES) this.particles.shift()

      if (grade === 'MISS') {
        const angle = Math.PI * (0.2 + Math.random() * 0.6)
        const speed = 45 + Math.random() * 65
        this.particles.push({
          x: cx + (Math.random() - 0.5) * laneW * 0.5,
          y: cy,
          vx: Math.cos(angle) * speed * (Math.random() < 0.5 ? -1 : 1),
          vy: Math.abs(Math.sin(angle)) * speed,
          life: 0,
          maxLife: 0.22 + Math.random() * 0.12,
          color: '#fb7185',
          size: 2.2 + Math.random() * 1.5,
          sparkle: false,
        })
        continue
      }

      const angle = -Math.PI * (0.08 + Math.random() * 0.84)
      const speed = (grade === 'PERFECT' ? 150 : 95) + Math.random() * (grade === 'PERFECT' ? 210 : 120)
      const palettePick =
        grade === 'PERFECT'
          ? i % 4 === 0
            ? '#ffffff'
            : i % 3 === 0
              ? '#facc15'
              : laneColor
          : i % 3 === 0
            ? '#ffffff'
            : laneColor

      this.particles.push({
        x: cx + (Math.random() - 0.5) * laneW * 0.62,
        y: cy + (Math.random() - 0.5) * 8,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - (grade === 'PERFECT' ? 45 : 22),
        life: 0,
        maxLife: (grade === 'PERFECT' ? 0.34 : 0.24) + Math.random() * 0.24,
        color: palettePick,
        size: (grade === 'PERFECT' ? 3.6 : 2.6) + Math.random() * (grade === 'PERFECT' ? 3.2 : 2),
        sparkle: grade === 'PERFECT' && i % 3 === 0,
      })
    }

    const judgeColor =
      grade === 'PERFECT' ? '#fde047' : grade === 'GOOD' ? '#38bdf8' : '#fb7185'

    this.floatingJudge = {
      text: grade,
      color: judgeColor,
      laneColor,
      comboSnapshot: this.combo,
      life: 0,
      maxLife: grade === 'PERFECT' ? 0.64 : 0.52,
    }
  }

  /* ---------- Loop principal ---------- */

  private loop(nowMs: number): void {
    if (!this.running || this.paused || !this.song) return

    const dt = Math.min(0.05, Math.max(0.001, (nowMs - this.lastFrameMs) / 1000))
    this.lastFrameMs = nowMs

    const songTime = this.audio.getSongTime()
    const lateGoodWindow = TIMING_BY_DIFF[this.difficulty].good

    // Auto-MISS para notas que pasaron la ventana completa de GOOD
    for (let i = 0; i < this.notes.length; i++) {
      const n = this.notes[i]
      if (n.judged) continue
      if (songTime - n.t > lateGoodWindow + 0.015) {
        n.judged = true
        n.hitGrade = 'MISS'
        this.registerJudgment(n.lane, 'MISS')
      } else if (n.t > songTime) {
        break
      }
    }

    this.updateEffects(dt)
    this.render(songTime)

    // Actualizar barra de progreso suavemente
    const progress = Math.max(0, Math.min(1, songTime / this.song.duration))
    this.cb.onHudUpdate({
      score: this.score,
      combo: this.combo,
      maxCombo: this.maxCombo,
      accuracy: this.getAccuracy(),
      perfect: this.perfect,
      good: this.good,
      miss: this.miss,
      mood: this.mood,
      progress,
      lastGrade: this.lastGrade,
    })

    // Fin de canción cuando pasa la duración y todas las notas fueron juzgadas
    const allJudged = this.notes.every((n) => n.judged)
    if (songTime >= this.song.duration && allJudged) {
      this.finishSong()
      return
    }

    this.rafId = requestAnimationFrame((next) => this.loop(next))
  }

  private updateEffects(dt: number): void {
    for (let l = 0; l < 4; l++) {
      const holdFloor = this.laneHeld[l] ? 0.65 : 0
      this.laneFlash[l] = Math.max(holdFloor, this.laneFlash[l] - dt * 5.4)
      this.lanePerfectBeam[l] = Math.max(0, this.lanePerfectBeam[l] - dt * 3.7) // ~270 ms de haz brillante
      this.laneGoodBeam[l] = Math.max(0, this.laneGoodBeam[l] - dt * 4.8) // ~210 ms
      this.laneMissFlash[l] = Math.max(0, this.laneMissFlash[l] - dt * 4.5) // ~220 ms
    }

    this.hitLineFlash = Math.max(0, this.hitLineFlash - dt * 5.2)

    for (let i = this.rings.length - 1; i >= 0; i--) {
      this.rings[i].life += dt
      if (this.rings[i].life >= this.rings[i].maxLife) this.rings.splice(i, 1)
    }

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i]
      p.life += dt
      p.x += p.vx * dt
      p.y += p.vy * dt
      p.vy += 430 * dt
      if (p.life >= p.maxLife) this.particles.splice(i, 1)
    }

    if (this.floatingJudge) {
      this.floatingJudge.life += dt
      if (this.floatingJudge.life >= this.floatingJudge.maxLife) {
        this.floatingJudge = null
      }
    }
  }

  private finishSong(): void {
    const accuracy = this.getAccuracy()
    const rank = computeRank(accuracy)
    const { highScore, isNewRecord } = saveHighScore(this.difficulty, this.score, this.trackKey)
    const result: GameResult = {
      difficulty: this.difficulty,
      score: this.score,
      combo: this.combo,
      maxCombo: this.maxCombo,
      accuracy,
      perfect: this.perfect,
      good: this.good,
      miss: this.miss,
      mood: this.mood,
      progress: 1,
      lastGrade: this.lastGrade,
      rank,
      highScore,
      isNewRecord,
    }
    this.stop()
    this.cb.onFinish(result)
  }

  /* ---------- Renderizado Canvas ---------- */

  private render(songTime: number): void {
    if (!this.song) return
    const ctx = this.ctx
    const w = this.width
    const h = this.height
    const laneW = w / 4
    const hitY = this.hitY

    // Fondo profundo con tinte según el estado de Bocchi
    ctx.clearRect(0, 0, w, h)
    const bgGrad = ctx.createLinearGradient(0, 0, 0, h)
    if (this.mood === 'guitarhero') {
      bgGrad.addColorStop(0, 'rgba(34, 15, 44, 0.94)')
      bgGrad.addColorStop(1, 'rgba(13, 10, 23, 0.98)')
    } else if (this.mood === 'glitch') {
      bgGrad.addColorStop(0, 'rgba(38, 12, 24, 0.95)')
      bgGrad.addColorStop(1, 'rgba(11, 10, 18, 0.98)')
    } else {
      bgGrad.addColorStop(0, 'rgba(14, 12, 24, 0.94)')
      bgGrad.addColorStop(1, 'rgba(10, 9, 17, 0.98)')
    }
    ctx.fillStyle = bgGrad
    ctx.fillRect(0, 0, w, h)

    // Carriles base, iluminación al presionar y haces intensos de acierto
    for (let l = 0; l < 4; l++) {
      const x = l * laneW
      const color = LANE_COLORS[l]

      // Contraste sutil entre carriles pares/impares para lectura rápida
      ctx.fillStyle = l % 2 === 1 ? 'rgba(255, 255, 255, 0.022)' : 'rgba(255, 255, 255, 0.006)'
      ctx.fillRect(x, 0, laneW, h)

      // 1) Brillo inmediato al presionar/mantener la tecla de piano
      const press = this.laneFlash[l]
      if (press > 0.01) {
        const pressGrad = ctx.createLinearGradient(0, hitY - h * 0.55, 0, h)
        pressGrad.addColorStop(0, 'rgba(0, 0, 0, 0)')
        pressGrad.addColorStop(0.72, this.hexAlpha(color, press * 0.22))
        pressGrad.addColorStop(1, this.hexAlpha(color, press * 0.44))
        ctx.fillStyle = pressGrad
        ctx.fillRect(x + 1, hitY - h * 0.55, laneW - 2, h * 0.55 + (h - hitY))
      }

      // 2) GOOD: brillo moderado en el carril
      const goodB = this.laneGoodBeam[l]
      if (goodB > 0.01) {
        ctx.save()
        ctx.globalCompositeOperation = 'lighter'
        const gBeam = ctx.createLinearGradient(0, hitY - h * 0.68, 0, h)
        gBeam.addColorStop(0, 'rgba(0, 0, 0, 0)')
        gBeam.addColorStop(0.75, this.hexAlpha(color, goodB * 0.26))
        gBeam.addColorStop(0.92, this.hexAlpha(color, goodB * 0.42))
        gBeam.addColorStop(1, this.hexAlpha(color, goodB * 0.24))
        ctx.fillStyle = gBeam
        ctx.fillRect(x + 1, hitY - h * 0.68, laneW - 2, h)
        ctx.restore()
      }

      // 3) PERFECT: haz de luz vertical brillante que alumbra TODO el carril de arriba abajo
      const perfB = this.lanePerfectBeam[l]
      if (perfB > 0.01) {
        ctx.save()
        ctx.globalCompositeOperation = 'lighter'

        // Columna completa de neón
        const pBeam = ctx.createLinearGradient(0, 0, 0, h)
        pBeam.addColorStop(0, this.hexAlpha(color, perfB * 0.16))
        pBeam.addColorStop(0.45, this.hexAlpha(color, perfB * 0.3))
        pBeam.addColorStop(0.86, this.hexAlpha(color, perfB * 0.64))
        pBeam.addColorStop(0.91, this.hexAlpha('#ffffff', perfB * 0.52))
        pBeam.addColorStop(1, this.hexAlpha(color, perfB * 0.4))
        ctx.fillStyle = pBeam
        ctx.fillRect(x + 1, 0, laneW - 2, h)

        // Núcleo láser central blanco-dorado dentro del carril
        const coreW = Math.max(12, laneW * 0.38)
        const coreX = x + (laneW - coreW) / 2
        const coreGrad = ctx.createLinearGradient(0, 0, 0, h)
        coreGrad.addColorStop(0, 'rgba(255, 255, 255, 0)')
        coreGrad.addColorStop(0.5, this.hexAlpha('#ffffff', perfB * 0.2))
        coreGrad.addColorStop(0.88, this.hexAlpha('#ffffff', perfB * 0.55))
        coreGrad.addColorStop(1, 'rgba(255, 255, 255, 0)')
        ctx.fillStyle = coreGrad
        ctx.fillRect(coreX, 0, coreW, h)

        // Rieles laterales encendidos del carril
        ctx.strokeStyle = this.hexAlpha(color, perfB * 0.85)
        ctx.lineWidth = 2
        ctx.beginPath()
        ctx.moveTo(x + 1, 0)
        ctx.lineTo(x + 1, h)
        ctx.moveTo(x + laneW - 1, 0)
        ctx.lineTo(x + laneW - 1, h)
        ctx.stroke()

        ctx.restore()
      }

      // 4) MISS: parpadeo rojo/glitch sutil en el carril
      const missF = this.laneMissFlash[l]
      if (missF > 0.01) {
        const flicker = Math.sin(missF * 28) > -0.2 ? 1 : 0.45
        const mGrad = ctx.createLinearGradient(0, hitY - h * 0.42, 0, h)
        mGrad.addColorStop(0, 'rgba(251, 113, 133, 0)')
        mGrad.addColorStop(1, this.hexAlpha('#fb7185', missF * 0.28 * flicker))
        ctx.fillStyle = mGrad
        ctx.fillRect(x + 1, hitY - h * 0.42, laneW - 2, h * 0.42 + (h - hitY))
      }

      // Divisor vertical entre carriles
      if (l > 0) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(x, 0)
        ctx.lineTo(x, h)
        ctx.stroke()
      }
    }

    // Líneas guía de compás que caen con la música
    const barDuration = this.song.beat * 4
    const approach = this.song.approach
    const minBar = this.song.isCustomAudio ? 0 : 1
    const firstBar = Math.max(minBar, Math.floor((songTime - 0.3) / barDuration))
    const lastBar = Math.min(this.song.bars, Math.ceil((songTime + approach) / barDuration))
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.065)'
    ctx.lineWidth = 1
    for (let b = firstBar; b <= lastBar; b++) {
      const bt = b * barDuration
      const y = hitY - ((bt - songTime) / approach) * hitY
      if (y >= 0 && y <= h) {
        ctx.beginPath()
        ctx.moveTo(0, y)
        ctx.lineTo(w, y)
        ctx.stroke()
      }
    }

    // Línea de acierto luminosa abajo + destello intenso al acertar
    ctx.save()
    const baseGlow = this.mood === 'guitarhero' ? '#facc15' : '#ff6eb4'
    ctx.shadowColor = this.hitLineFlash > 0.15 ? this.hitLineColor : baseGlow
    ctx.shadowBlur = 16 + this.hitLineFlash * 26
    ctx.strokeStyle = this.hexAlpha('#ffffff', 0.48 + this.hitLineFlash * 0.52)
    ctx.lineWidth = 2.2 + this.hitLineFlash * 2.4
    ctx.beginPath()
    ctx.moveTo(0, hitY)
    ctx.lineTo(w, hitY)
    ctx.stroke()

    if (this.hitLineFlash > 0.05) {
      ctx.globalCompositeOperation = 'lighter'
      const flareH = 14 + this.hitLineFlash * 22
      const lineFlare = ctx.createLinearGradient(0, hitY - flareH, 0, hitY + flareH)
      lineFlare.addColorStop(0, 'rgba(255, 255, 255, 0)')
      lineFlare.addColorStop(0.5, this.hexAlpha(this.hitLineColor, this.hitLineFlash * 0.48))
      lineFlare.addColorStop(1, 'rgba(255, 255, 255, 0)')
      ctx.fillStyle = lineFlare
      ctx.fillRect(0, hitY - flareH, w, flareH * 2)
    }
    ctx.restore()

    // Dimensiones amplias y legibles para notas y receptores
    const notePad = Math.max(4, Math.round(laneW * 0.055))
    const noteH = Math.max(24, Math.min(34, Math.round(h * 0.052)))
    const noteRadius = 9

    // Receptores en cada carril sobre la línea de acierto
    for (let l = 0; l < 4; l++) {
      const missJitter =
        this.laneMissFlash[l] > 0.05 ? Math.sin(this.laneMissFlash[l] * 40) * 3.5 * this.laneMissFlash[l] : 0
      const x = l * laneW + notePad + missJitter
      const rw = laneW - notePad * 2
      const color = this.laneMissFlash[l] > 0.25 ? '#fb7185' : LANE_COLORS[l]
      const boost = Math.max(this.laneFlash[l], this.lanePerfectBeam[l], this.laneGoodBeam[l] * 0.8)
      const active = boost > 0.15

      ctx.save()
      if (active) {
        ctx.shadowColor = color
        ctx.shadowBlur = 14 + boost * 14
      }
      ctx.fillStyle = this.hexAlpha(color, active ? 0.24 + boost * 0.26 : 0.1)
      ctx.strokeStyle = this.hexAlpha(active ? '#ffffff' : color, active ? 0.95 : 0.52)
      ctx.lineWidth = active ? 2.5 : 1.6
      this.roundRect(ctx, x, hitY - noteH / 2, rw, noteH, noteRadius)
      ctx.fill()
      ctx.stroke()
      ctx.restore()
    }

    // Notas visibles cayendo + barra conectora para acordes dobles
    const visibleNotes: { note: ActiveNote; y: number }[] = []
    for (let i = 0; i < this.notes.length; i++) {
      const n = this.notes[i]
      if (n.judged) continue
      const dt = n.t - songTime
      if (dt > approach + 0.06) break
      if (dt < -0.24) continue
      const y = hitY - (dt / approach) * hitY
      visibleNotes.push({ note: n, y })
    }

    for (let i = 0; i < visibleNotes.length - 1; i++) {
      const a = visibleNotes[i]
      const b = visibleNotes[i + 1]
      if (Math.abs(a.note.t - b.note.t) < 0.004) {
        const ax = a.note.lane * laneW + laneW / 2
        const bx = b.note.lane * laneW + laneW / 2
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.48)'
        ctx.lineWidth = 3
        ctx.beginPath()
        ctx.moveTo(ax, a.y)
        ctx.lineTo(bx, b.y)
        ctx.stroke()
      }
    }

    // Dibujar fichas/notas grandes y luminosas
    for (let i = 0; i < visibleNotes.length; i++) {
      const { note, y } = visibleNotes[i]
      const x = note.lane * laneW + notePad
      const nw = laneW - notePad * 2
      const color = LANE_COLORS[note.lane]

      ctx.save()
      ctx.shadowColor = color
      ctx.shadowBlur = 16

      const grad = ctx.createLinearGradient(x, y - noteH / 2, x, y + noteH / 2)
      grad.addColorStop(0, '#ffffff')
      grad.addColorStop(0.24, color)
      grad.addColorStop(1, color)

      ctx.fillStyle = grad
      this.roundRect(ctx, x, y - noteH / 2, nw, noteH, noteRadius)
      ctx.fill()

      // Borde exterior nítido + brillo cristalino superior
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)'
      ctx.lineWidth = 1.2
      ctx.stroke()

      ctx.fillStyle = 'rgba(255, 255, 255, 0.62)'
      this.roundRect(ctx, x + 4, y - noteH / 2 + 2.5, nw - 8, 4.5, 2.5)
      ctx.fill()
      ctx.restore()
    }

    // Anillos y destellos de impacto (modo aditivo para que brillen de verdad)
    ctx.save()
    ctx.globalCompositeOperation = 'lighter'

    for (let l = 0; l < 4; l++) {
      const perfB = this.lanePerfectBeam[l]
      if (perfB > 0.05) {
        // Estrella / destello horizontal-vertical en el punto exacto de impacto
        const cx = l * laneW + laneW / 2
        const rx = laneW * 0.62 * perfB
        const ry = 18 * perfB
        const radial = ctx.createRadialGradient(cx, hitY, 2, cx, hitY, rx)
        radial.addColorStop(0, this.hexAlpha('#ffffff', perfB * 0.9))
        radial.addColorStop(0.4, this.hexAlpha(LANE_COLORS[l], perfB * 0.65))
        radial.addColorStop(1, 'rgba(0, 0, 0, 0)')
        ctx.fillStyle = radial
        ctx.beginPath()
        ctx.ellipse(cx, hitY, rx, ry, 0, 0, Math.PI * 2)
        ctx.fill()
      }
    }

    for (let i = 0; i < this.rings.length; i++) {
      const r = this.rings[i]
      const p = r.life / r.maxLife
      const cx = r.lane * laneW + laneW / 2
      const radius = laneW * (0.2 + p * r.scaleMax)
      ctx.strokeStyle = this.hexAlpha(r.color, (1 - p) * 0.95)
      ctx.lineWidth = (1 - p) * 4.5 + 1.2
      ctx.beginPath()
      ctx.arc(cx, hitY, radius, 0, Math.PI * 2)
      ctx.stroke()
    }

    // Partículas luminosas
    for (let i = 0; i < this.particles.length; i++) {
      const pt = this.particles[i]
      const alpha = Math.max(0, 1 - pt.life / pt.maxLife)
      const r = pt.size * (0.45 + alpha * 0.65)
      ctx.fillStyle = this.hexAlpha(pt.color, alpha)

      if (pt.sparkle) {
        // Destello en cruz tipo estrella para PERFECT
        ctx.beginPath()
        ctx.moveTo(pt.x - r * 1.6, pt.y)
        ctx.lineTo(pt.x + r * 1.6, pt.y)
        ctx.moveTo(pt.x, pt.y - r * 1.6)
        ctx.lineTo(pt.x, pt.y + r * 1.6)
        ctx.strokeStyle = this.hexAlpha(pt.color, alpha)
        ctx.lineWidth = 1.6
        ctx.stroke()
      }

      ctx.beginPath()
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()

    // Cuenta regresiva inicial (4 pulsos de baqueta en synth, o lead-in 3-2-1 en pista real)
    if (this.song.isCustomAudio && songTime < 0) {
      const countNum = Math.min(3, Math.max(1, Math.ceil(-songTime * 2)))
      const phase = (-songTime * 2) % 1
      const scale = 1 + phase * 0.2
      const label = (this.song.title ?? DIFFICULTIES[this.difficulty].subtitle).slice(0, 30)
      ctx.save()
      ctx.translate(w / 2, h * 0.36)
      ctx.scale(scale, scale)
      ctx.font = '700 46px "Space Grotesk", sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillStyle = this.hexAlpha('#38bdf8', 0.55 + phase * 0.45)
      ctx.fillText(String(countNum), 0, 0)
      ctx.font = '500 12px "JetBrains Mono", monospace'
      ctx.fillStyle = 'rgba(241, 238, 247, 0.75)'
      ctx.fillText(`♪ ${label}`, 0, 40)
      ctx.restore()
    } else if (songTime >= 0 && songTime < this.song.countIn) {
      const beatIdx = Math.floor(songTime / this.song.beat)
      const countNum = Math.max(1, 4 - beatIdx)
      const beatPhase = (songTime % this.song.beat) / this.song.beat
      const scale = 1 + (1 - beatPhase) * 0.22
      ctx.save()
      ctx.translate(w / 2, h * 0.36)
      ctx.scale(scale, scale)
      ctx.font = '700 50px "Space Grotesk", sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillStyle = this.hexAlpha('#ff6eb4', 1 - beatPhase * 0.45)
      ctx.fillText(String(countNum), 0, 0)
      ctx.font = '500 12px "JetBrains Mono", monospace'
      ctx.fillStyle = 'rgba(241, 238, 247, 0.68)'
      ctx.fillText(DIFFICULTIES[this.difficulty].subtitle.toUpperCase(), 0, 40)
      ctx.restore()
    }

    // Juicio flotante con animación pop/glow en PERFECT y jitter sutil en MISS
    if (this.floatingJudge) {
      const fj = this.floatingJudge
      const p = fj.life / fj.maxLife
      const alpha = p < 0.72 ? 1 : 1 - (p - 0.72) / 0.28
      const lift = Math.min(1, p * 3.2) * 12

      let scale = 1
      let jitterX = 0
      if (fj.text === 'PERFECT') {
        // Pop elástico llamativo: entra grande (1.5x) y asienta con rebote suave
        scale = p < 0.14 ? 1.5 - (p / 0.14) * 0.42 : 1.08 - Math.min(0.08, (p - 0.14) * 0.14)
      } else if (fj.text === 'GOOD') {
        scale = p < 0.14 ? 1.24 - (p / 0.14) * 0.24 : 1
      } else {
        jitterX = Math.sin(p * 42) * 4.5 * (1 - p)
      }

      ctx.save()
      ctx.translate(w / 2 + jitterX, h * 0.4 - lift)
      ctx.scale(scale, scale)
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'

      const fontSize = fj.text === 'PERFECT' ? 32 : 26
      ctx.font = `700 ${fontSize}px "Space Grotesk", sans-serif`
      ctx.shadowColor = fj.text === 'PERFECT' ? fj.laneColor : fj.color
      ctx.shadowBlur = fj.text === 'PERFECT' ? 28 : 14

      if (fj.text === 'PERFECT') {
        // Contorno luminoso + relleno dorado brillante
        ctx.strokeStyle = this.hexAlpha('#ffffff', alpha * 0.85)
        ctx.lineWidth = 2.5
        ctx.strokeText('✦ PERFECT ✦', 0, 0)
        ctx.fillStyle = this.hexAlpha(fj.color, alpha)
        ctx.fillText('✦ PERFECT ✦', 0, 0)
      } else {
        ctx.fillStyle = this.hexAlpha(fj.color, alpha)
        ctx.fillText(fj.text, 0, 0)
      }

      if (fj.comboSnapshot >= 2) {
        ctx.shadowColor = fj.laneColor
        ctx.shadowBlur = fj.text === 'PERFECT' ? 12 : 0
        ctx.font = '700 15px "JetBrains Mono", monospace'
        ctx.fillStyle = this.hexAlpha('#ffffff', alpha * 0.94)
        ctx.fillText(`${fj.comboSnapshot} COMBO`, 0, 27)
      }
      ctx.restore()
    }

    // Barras de glitch sutiles cuando Bocchi se derrite (3+ fallos seguidos)
    if (this.mood === 'glitch') {
      const slices = 3
      for (let s = 0; s < slices; s++) {
        const gy = ((Math.sin(songTime * 19 + s * 2.3) + 1) * 0.5) * h
        ctx.fillStyle = s % 2 === 0 ? 'rgba(255, 110, 180, 0.08)' : 'rgba(56, 189, 248, 0.08)'
        ctx.fillRect(0, gy, w, 4 + s * 2)
      }
    }
  }

  private roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    const rad = Math.min(r, w / 2, h / 2)
    ctx.beginPath()
    ctx.moveTo(x + rad, y)
    ctx.arcTo(x + w, y, x + w, y + h, rad)
    ctx.arcTo(x + w, y + h, x, y + h, rad)
    ctx.arcTo(x, y + h, x, y, rad)
    ctx.arcTo(x, y, x + w, y, rad)
    ctx.closePath()
  }

  private hexAlpha(hex: string, alpha: number): string {
    const a = Math.max(0, Math.min(1, alpha))
    const clean = hex.replace('#', '')
    const num = Number.parseInt(clean, 16)
    const r = (num >> 16) & 255
    const g = (num >> 8) & 255
    const b = num & 255
    return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`
  }
}

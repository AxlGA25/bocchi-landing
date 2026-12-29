/**
 * Kessoku Jam — Motor principal en HTML5 Canvas (4 carriles estilo osu!mania / Piano Tiles).
 * Maneja renderizado de alta densidad (DPR), física de caída sincronizada con Web Audio,
 * ventanas de juicio exactas, partículas de impacto y estados de emoción de Bocchi.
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
}

export const LANE_COLORS = ['#ff6eb4', '#38bdf8', '#facc15', '#a855f7'] as const
export const LANE_KEYS = ['D', 'F', 'J', 'K'] as const

const PERFECT_WINDOW = 0.068 // ±68 ms -> PERFECT (+300)
const GOOD_WINDOW = 0.138 // ±138 ms -> GOOD (+150)
const EARLY_MISS_WINDOW = 0.205 // pulsación demasiado temprana consume nota como MISS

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
}

interface HitRing {
  lane: number
  life: number
  maxLife: number
  color: string
  grade: HitGrade
}

interface FloatingJudge {
  text: HitGrade
  color: string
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

  private width = 360
  private height = 600
  private hitY = 510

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

  // Feedback visual
  private laneFlash = [0, 0, 0, 0]
  private laneHeld = [false, false, false, false]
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
    const w = Math.max(240, Math.floor(rect.width))
    const h = Math.max(280, Math.floor(rect.height))
    const dpr = Math.min(window.devicePixelRatio || 1, 2)

    this.width = w
    this.height = h
    this.hitY = Math.round(h * 0.86)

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
    this.laneHeld = [false, false, false, false]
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

  /** Recibe pulsación de carril (0..3) desde teclado o panel táctil multitouch. */
  pressLane(lane: number): void {
    if (!this.running || this.paused || !this.song || lane < 0 || lane > 3) return
    this.laneHeld[lane] = true
    this.laneFlash[lane] = 1

    const t = this.audio.getSongTime()

    // Buscar la nota no juzgada más cercana en este carril
    let best: ActiveNote | null = null
    let bestAbs = Infinity
    for (let i = 0; i < this.notes.length; i++) {
      const n = this.notes[i]
      if (n.judged || n.lane !== lane) continue
      const dt = t - n.t
      if (dt < -EARLY_MISS_WINDOW) break // las siguientes están aún más lejos en el futuro
      const abs = Math.abs(dt)
      if (abs < bestAbs) {
        bestAbs = abs
        best = n
      }
    }

    if (!best) return

    if (bestAbs <= PERFECT_WINDOW) {
      best.judged = true
      best.hitGrade = 'PERFECT'
      this.registerJudgment(lane, 'PERFECT')
    } else if (bestAbs <= GOOD_WINDOW) {
      best.judged = true
      best.hitGrade = 'GOOD'
      this.registerJudgment(lane, 'GOOD')
    } else if (bestAbs <= EARLY_MISS_WINDOW) {
      best.judged = true
      best.hitGrade = 'MISS'
      this.registerJudgment(lane, 'MISS')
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
    const color = grade === 'MISS' ? '#fb7185' : LANE_COLORS[lane]

    this.rings.push({
      lane,
      life: 0,
      maxLife: grade === 'PERFECT' ? 0.34 : 0.24,
      color,
      grade,
    })

    const count = grade === 'PERFECT' ? 14 : grade === 'GOOD' ? 7 : 4
    for (let i = 0; i < count; i++) {
      const angle = -Math.PI * (0.15 + Math.random() * 0.7)
      const speed = (grade === 'PERFECT' ? 140 : 90) + Math.random() * 140
      this.particles.push({
        x: cx + (Math.random() - 0.5) * laneW * 0.45,
        y: cy,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - (grade === 'MISS' ? -40 : 30),
        life: 0,
        maxLife: 0.28 + Math.random() * 0.22,
        color,
        size: grade === 'PERFECT' ? 3.5 + Math.random() * 2.5 : 2.5 + Math.random() * 2,
      })
    }

    const judgeColor =
      grade === 'PERFECT' ? '#facc15' : grade === 'GOOD' ? '#38bdf8' : '#fb7185'

    this.floatingJudge = {
      text: grade,
      color: judgeColor,
      comboSnapshot: this.combo,
      life: 0,
      maxLife: 0.55,
    }
  }

  /* ---------- Loop principal ---------- */

  private loop(nowMs: number): void {
    if (!this.running || this.paused || !this.song) return

    const dt = Math.min(0.05, Math.max(0.001, (nowMs - this.lastFrameMs) / 1000))
    this.lastFrameMs = nowMs

    const songTime = this.audio.getSongTime()

    // Auto-MISS para notas que pasaron la ventana de tiempo
    for (let i = 0; i < this.notes.length; i++) {
      const n = this.notes[i]
      if (n.judged) continue
      if (songTime - n.t > GOOD_WINDOW + 0.012) {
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
      const target = this.laneHeld[l] ? 0.55 : 0
      this.laneFlash[l] = Math.max(target, this.laneFlash[l] - dt * 4.8)
    }

    for (let i = this.rings.length - 1; i >= 0; i--) {
      this.rings[i].life += dt
      if (this.rings[i].life >= this.rings[i].maxLife) this.rings.splice(i, 1)
    }

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i]
      p.life += dt
      p.x += p.vx * dt
      p.y += p.vy * dt
      p.vy += 420 * dt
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
      bgGrad.addColorStop(0, 'rgba(30, 14, 38, 0.92)')
      bgGrad.addColorStop(1, 'rgba(14, 11, 24, 0.98)')
    } else if (this.mood === 'glitch') {
      bgGrad.addColorStop(0, 'rgba(34, 12, 22, 0.94)')
      bgGrad.addColorStop(1, 'rgba(11, 10, 18, 0.98)')
    } else {
      bgGrad.addColorStop(0, 'rgba(14, 12, 23, 0.92)')
      bgGrad.addColorStop(1, 'rgba(11, 10, 18, 0.98)')
    }
    ctx.fillStyle = bgGrad
    ctx.fillRect(0, 0, w, h)

    // Haces luminosos de cada carril al pulsar + divisores verticales
    for (let l = 0; l < 4; l++) {
      const x = l * laneW
      const color = LANE_COLORS[l]

      // Fondo sutil alternado
      if (l % 2 === 1) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.014)'
        ctx.fillRect(x, 0, laneW, h)
      }

      // Haz de pulsación
      const flash = this.laneFlash[l]
      if (flash > 0.01) {
        const beam = ctx.createLinearGradient(0, hitY - h * 0.65, 0, hitY + 24)
        beam.addColorStop(0, 'rgba(0, 0, 0, 0)')
        beam.addColorStop(0.85, this.hexAlpha(color, flash * 0.24))
        beam.addColorStop(1, this.hexAlpha(color, flash * 0.42))
        ctx.fillStyle = beam
        ctx.fillRect(x + 1, hitY - h * 0.65, laneW - 2, h * 0.65 + 24)
      }

      // Divisor de carril
      if (l > 0) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)'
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
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)'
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

    // Línea de acierto luminosa abajo
    ctx.save()
    ctx.shadowColor = this.mood === 'guitarhero' ? '#facc15' : '#ff6eb4'
    ctx.shadowBlur = 16
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.42)'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(0, hitY)
    ctx.lineTo(w, hitY)
    ctx.stroke()
    ctx.restore()

    // Receptores en cada carril sobre la línea de acierto
    const notePad = Math.max(6, laneW * 0.1)
    const noteH = Math.max(16, Math.min(24, h * 0.035))
    for (let l = 0; l < 4; l++) {
      const x = l * laneW + notePad
      const rw = laneW - notePad * 2
      const color = LANE_COLORS[l]
      const active = this.laneFlash[l] > 0.15

      ctx.fillStyle = this.hexAlpha(color, active ? 0.32 : 0.09)
      ctx.strokeStyle = this.hexAlpha(color, active ? 0.95 : 0.48)
      ctx.lineWidth = active ? 2.2 : 1.4
      this.roundRect(ctx, x, hitY - noteH / 2, rw, noteH, 7)
      ctx.fill()
      ctx.stroke()

      // Etiqueta sutil de tecla en el receptor
      ctx.fillStyle = this.hexAlpha('#ffffff', active ? 0.9 : 0.3)
      ctx.font = '600 11px "JetBrains Mono", monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(LANE_KEYS[l], l * laneW + laneW / 2, hitY + noteH * 1.25)
    }

    // Detectar acordes (2 notas al mismo tiempo) para dibujar una barra conectora sutil
    const visibleNotes: { note: ActiveNote; y: number }[] = []
    for (let i = 0; i < this.notes.length; i++) {
      const n = this.notes[i]
      if (n.judged) continue
      const dt = n.t - songTime
      if (dt > approach + 0.05) break
      if (dt < -0.22) continue
      const y = hitY - (dt / approach) * hitY
      visibleNotes.push({ note: n, y })
    }

    for (let i = 0; i < visibleNotes.length - 1; i++) {
      const a = visibleNotes[i]
      const b = visibleNotes[i + 1]
      if (Math.abs(a.note.t - b.note.t) < 0.004) {
        const ax = a.note.lane * laneW + laneW / 2
        const bx = b.note.lane * laneW + laneW / 2
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.38)'
        ctx.lineWidth = 2.5
        ctx.beginPath()
        ctx.moveTo(ax, a.y)
        ctx.lineTo(bx, b.y)
        ctx.stroke()
      }
    }

    // Dibujar notas cayendo
    for (let i = 0; i < visibleNotes.length; i++) {
      const { note, y } = visibleNotes[i]
      const x = note.lane * laneW + notePad
      const nw = laneW - notePad * 2
      const color = LANE_COLORS[note.lane]

      ctx.save()
      ctx.shadowColor = color
      ctx.shadowBlur = 14

      const grad = ctx.createLinearGradient(x, y - noteH / 2, x, y + noteH / 2)
      grad.addColorStop(0, '#ffffff')
      grad.addColorStop(0.28, color)
      grad.addColorStop(1, color)

      ctx.fillStyle = grad
      this.roundRect(ctx, x, y - noteH / 2, nw, noteH, 7)
      ctx.fill()

      // Brillo superior cristalino
      ctx.fillStyle = 'rgba(255, 255, 255, 0.55)'
      this.roundRect(ctx, x + 3, y - noteH / 2 + 2, nw - 6, 3.5, 2)
      ctx.fill()
      ctx.restore()
    }

    // Anillos de impacto
    for (let i = 0; i < this.rings.length; i++) {
      const r = this.rings[i]
      const p = r.life / r.maxLife
      const cx = r.lane * laneW + laneW / 2
      const radius = laneW * (0.24 + p * 0.42)
      ctx.strokeStyle = this.hexAlpha(r.color, (1 - p) * 0.9)
      ctx.lineWidth = (1 - p) * 4 + 1
      ctx.beginPath()
      ctx.arc(cx, hitY, radius, 0, Math.PI * 2)
      ctx.stroke()
    }

    // Partículas
    for (let i = 0; i < this.particles.length; i++) {
      const pt = this.particles[i]
      const alpha = Math.max(0, 1 - pt.life / pt.maxLife)
      ctx.fillStyle = this.hexAlpha(pt.color, alpha)
      ctx.beginPath()
      ctx.arc(pt.x, pt.y, pt.size * alpha, 0, Math.PI * 2)
      ctx.fill()
    }

    // Cuenta regresiva inicial (4 pulsos de baqueta en synth, o lead-in 3-2-1 en pista real)
    if (this.song.isCustomAudio && songTime < 0) {
      const countNum = Math.min(3, Math.max(1, Math.ceil(-songTime * 2)))
      const phase = (-songTime * 2) % 1
      const scale = 1 + phase * 0.18
      const label = (this.song.title ?? DIFFICULTIES[this.difficulty].subtitle).slice(0, 30)
      ctx.save()
      ctx.translate(w / 2, h * 0.36)
      ctx.scale(scale, scale)
      ctx.font = '700 44px "Space Grotesk", sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillStyle = this.hexAlpha('#38bdf8', 0.55 + phase * 0.45)
      ctx.fillText(String(countNum), 0, 0)
      ctx.font = '500 12px "JetBrains Mono", monospace'
      ctx.fillStyle = 'rgba(241, 238, 247, 0.72)'
      ctx.fillText(`♪ ${label}`, 0, 38)
      ctx.restore()
    } else if (songTime >= 0 && songTime < this.song.countIn) {
      const beatIdx = Math.floor(songTime / this.song.beat)
      const countNum = Math.max(1, 4 - beatIdx)
      const beatPhase = (songTime % this.song.beat) / this.song.beat
      const scale = 1 + (1 - beatPhase) * 0.22
      ctx.save()
      ctx.translate(w / 2, h * 0.36)
      ctx.scale(scale, scale)
      ctx.font = '700 48px "Space Grotesk", sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillStyle = this.hexAlpha('#ff6eb4', 1 - beatPhase * 0.45)
      ctx.fillText(String(countNum), 0, 0)
      ctx.font = '500 12px "JetBrains Mono", monospace'
      ctx.fillStyle = 'rgba(241, 238, 247, 0.65)'
      ctx.fillText(DIFFICULTIES[this.difficulty].subtitle.toUpperCase(), 0, 38)
      ctx.restore()
    }

    // Juicio flotante (PERFECT / GOOD / MISS + Combo)
    if (this.floatingJudge) {
      const fj = this.floatingJudge
      const p = fj.life / fj.maxLife
      const alpha = p < 0.7 ? 1 : 1 - (p - 0.7) / 0.3
      const lift = Math.min(1, p * 3.5) * 10
      ctx.save()
      ctx.translate(w / 2, h * 0.42 - lift)
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.font = '700 26px "Space Grotesk", sans-serif'
      ctx.shadowColor = fj.color
      ctx.shadowBlur = 14
      ctx.fillStyle = this.hexAlpha(fj.color, alpha)
      ctx.fillText(fj.text, 0, 0)

      if (fj.comboSnapshot >= 2) {
        ctx.shadowBlur = 0
        ctx.font = '600 14px "JetBrains Mono", monospace'
        ctx.fillStyle = this.hexAlpha('#f1eef7', alpha * 0.9)
        ctx.fillText(`${fj.comboSnapshot} COMBO`, 0, 24)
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

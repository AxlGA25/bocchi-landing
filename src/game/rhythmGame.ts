/**
 * Kessoku Jam — Motor principal en HTML5 Canvas de alto rendimiento (60+ FPS constantes en móvil y PC).
 * Optimizaciones clave:
 * - Cero `ctx.shadowBlur` y cero `createLinearGradient` / `createRadialGradient` dentro del render loop.
 * - Sprites pre-renderizados en offscreen canvas (notas con halo neón, receptores, destellos y textos de juicio).
 * - Tope inteligente de DPR (máx. 1.5 en móvil, 2.0 en escritorio) y contexto opaco (`alpha: false`).
 * - Object pools fijos sin allocaciones por frame (máx. 40 partículas activas, ~8–10 por PERFECT).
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

const TIMING_BY_DIFF: Record<Difficulty, TimingWindows> = {
  easy: { perfect: 0.105, good: 0.195, earlyMiss: 0.265 },
  normal: { perfect: 0.09, good: 0.172, earlyMiss: 0.245 },
  hard: { perfect: 0.078, good: 0.15, earlyMiss: 0.22 },
}

const MAX_PARTICLES = 40
const MAX_RINGS = 10
const MAX_VISIBLE_NOTES = 64
const GLOW_PAD = 10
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

function hexRgba(hex: string, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha))
  const num = Number.parseInt(hex.slice(1), 16)
  const r = (num >> 16) & 255
  const g = (num >> 8) & 255
  const b = num & 255
  return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`
}

function traceRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.arcTo(x + w, y, x + w, y + h, rad)
  ctx.arcTo(x + w, y + h, x, y + h, rad)
  ctx.arcTo(x, y + h, x, y, rad)
  ctx.arcTo(x, y, x + w, y, rad)
  ctx.closePath()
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
  haloColor: string
  size: number
  sparkle: boolean
}

interface HitRing {
  lane: number
  life: number
  maxLife: number
  color: string
  scaleMax: number
}

interface FloatingJudge {
  text: HitGrade
  comboSnapshot: number
  life: number
  maxLife: number
}

interface CachedGradients {
  bgShy: CanvasGradient
  bgGuitarhero: CanvasGradient
  bgGlitch: CanvasGradient
  pressBeam: CanvasGradient[]
  goodBeam: CanvasGradient[]
  perfectBeam: CanvasGradient[]
  perfectCore: CanvasGradient
  missBeam: CanvasGradient
  hitLineFlare: CanvasGradient[]
}

interface SpriteBox {
  canvas: HTMLCanvasElement
  logicalW: number
  logicalH: number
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
  private firstUnjudgedIdx = 0
  private difficulty: Difficulty = 'normal'
  private trackKey = ''

  private running = false
  private paused = false
  private rafId = 0
  private lastFrameMs = 0

  private isMobile = false
  private dpr = 1
  private width = 390
  private height = 600
  private hitY = 530
  private notePad = 6
  private noteH = 28

  // Caché de gradientes y sprites offscreen (cero shadowBlur en runtime)
  private grads: CachedGradients | null = null
  private noteSprites: SpriteBox[] = []
  private receptorIdleSprites: SpriteBox[] = []
  private receptorActiveSprites: SpriteBox[] = []
  private receptorMissSprite: SpriteBox | null = null
  private flareSprites: SpriteBox[] = []
  private judgeSprites: Record<HitGrade, SpriteBox> | null = null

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

  // Iluminación por carril
  private laneFlash = [0, 0, 0, 0]
  private lanePerfectBeam = [0, 0, 0, 0]
  private laneGoodBeam = [0, 0, 0, 0]
  private laneMissFlash = [0, 0, 0, 0]
  private laneHeld = [false, false, false, false]
  private hitLineFlash = 0
  private hitLineLane = 0

  // Object pools pre-asignados (cero GC por frame)
  private particlePool: BurstParticle[] = Array.from({ length: MAX_PARTICLES }, () => ({
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    life: 0,
    maxLife: 1,
    color: '#ffffff',
    haloColor: 'rgba(255, 255, 255, 0.25)',
    size: 3,
    sparkle: false,
  }))
  private activeParticles = 0

  private ringPool: HitRing[] = Array.from({ length: MAX_RINGS }, () => ({
    lane: 0,
    life: 0,
    maxLife: 1,
    color: '#ffffff',
    scaleMax: 0.5,
  }))
  private activeRings = 0

  private visibleIdxBuf = new Int32Array(MAX_VISIBLE_NOTES)
  private visibleYBuf = new Float32Array(MAX_VISIBLE_NOTES)

  private floatingJudge: FloatingJudge = {
    text: 'PERFECT',
    comboSnapshot: 0,
    life: 1,
    maxLife: 1,
  }
  private hasFloatingJudge = false

  private hudSnapshot: GameSnapshot = {
    score: 0,
    combo: 0,
    maxCombo: 0,
    accuracy: 100,
    perfect: 0,
    good: 0,
    miss: 0,
    mood: 'shy',
    progress: 0,
    lastGrade: null,
  }

  constructor(
    canvas: HTMLCanvasElement,
    synthAudio: SynthAudio,
    audioPlayer: AudioPlayer,
    callbacks: RhythmGameCallbacks,
  ) {
    this.canvas = canvas
    // alpha: false evita que el compositor mezcle transparencia con el DOM detrás a 60 FPS
    const context = canvas.getContext('2d', { alpha: false }) ?? canvas.getContext('2d')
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

    this.isMobile =
      window.innerWidth < 768 || window.matchMedia('(pointer: coarse)').matches
    const maxDpr = this.isMobile ? 1.5 : 2
    const dpr = Math.min(window.devicePixelRatio || 1, maxDpr)

    this.dpr = dpr
    this.width = w
    this.height = h
    this.hitY = Math.round(h * 0.885)

    const laneW = w / 4
    this.notePad = Math.max(4, Math.round(laneW * 0.055))
    this.noteH = Math.max(24, Math.min(34, Math.round(h * 0.052)))

    this.canvas.width = Math.round(w * dpr)
    this.canvas.height = Math.round(h * dpr)
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    this.buildRenderCache()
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
    this.firstUnjudgedIdx = 0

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
    this.activeParticles = 0
    this.activeRings = 0
    this.hasFloatingJudge = false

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

    let best: ActiveNote | null = null
    let bestAbs = Infinity
    for (let i = this.firstUnjudgedIdx; i < this.notes.length; i++) {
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
      this.audio.playTapSfx(lane)
      return
    }

    if (bestAbs <= win.perfect) {
      best.judged = true
      best.hitGrade = 'PERFECT'
      this.advanceUnjudgedCursor()
      this.registerJudgment(lane, 'PERFECT')
    } else if (bestAbs <= win.good) {
      best.judged = true
      best.hitGrade = 'GOOD'
      this.advanceUnjudgedCursor()
      this.registerJudgment(lane, 'GOOD')
    } else if (bestAbs <= win.earlyMiss) {
      best.judged = true
      best.hitGrade = 'MISS'
      this.advanceUnjudgedCursor()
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

  pressAtCanvasX(clientX: number): number {
    const rect = this.canvas.getBoundingClientRect()
    if (rect.width <= 0) return -1
    const rel = (clientX - rect.left) / rect.width
    const lane = Math.max(0, Math.min(3, Math.floor(rel * 4)))
    this.pressLane(lane)
    return lane
  }

  private advanceUnjudgedCursor(): void {
    while (
      this.firstUnjudgedIdx < this.notes.length &&
      this.notes[this.firstUnjudgedIdx].judged
    ) {
      this.firstUnjudgedIdx++
    }
  }

  /* ---------- Pre-cálculo de gradientes y sprites offscreen ---------- */

  private buildRenderCache(): void {
    const ctx = this.ctx
    const w = this.width
    const h = this.height
    const hitY = this.hitY
    const laneW = w / 4
    const nw = Math.max(16, laneW - this.notePad * 2)
    const nh = this.noteH
    const noteRadius = 9

    const bgShy = ctx.createLinearGradient(0, 0, 0, h)
    bgShy.addColorStop(0, '#0e0c18')
    bgShy.addColorStop(1, '#090811')

    const bgGuitarhero = ctx.createLinearGradient(0, 0, 0, h)
    bgGuitarhero.addColorStop(0, '#220f2c')
    bgGuitarhero.addColorStop(1, '#0c0916')

    const bgGlitch = ctx.createLinearGradient(0, 0, 0, h)
    bgGlitch.addColorStop(0, '#250c18')
    bgGlitch.addColorStop(1, '#0b0a12')

    const pressTop = hitY - h * 0.54
    const goodTop = hitY - h * 0.68
    const missTop = hitY - h * 0.42
    const flareHalf = 34

    const pressBeam: CanvasGradient[] = []
    const goodBeam: CanvasGradient[] = []
    const perfectBeam: CanvasGradient[] = []
    const hitLineFlare: CanvasGradient[] = []

    for (let l = 0; l < 4; l++) {
      const c = LANE_COLORS[l]

      const pg = ctx.createLinearGradient(0, pressTop, 0, h)
      pg.addColorStop(0, 'rgba(0, 0, 0, 0)')
      pg.addColorStop(0.7, hexRgba(c, 0.24))
      pg.addColorStop(1, hexRgba(c, 0.48))
      pressBeam.push(pg)

      const gg = ctx.createLinearGradient(0, goodTop, 0, h)
      gg.addColorStop(0, 'rgba(0, 0, 0, 0)')
      gg.addColorStop(0.72, hexRgba(c, 0.28))
      gg.addColorStop(0.9, hexRgba(c, 0.46))
      gg.addColorStop(1, hexRgba(c, 0.25))
      goodBeam.push(gg)

      const pfg = ctx.createLinearGradient(0, 0, 0, h)
      pfg.addColorStop(0, hexRgba(c, 0.18))
      pfg.addColorStop(0.45, hexRgba(c, 0.34))
      pfg.addColorStop(0.85, hexRgba(c, 0.72))
      pfg.addColorStop(0.89, 'rgba(255, 255, 255, 0.75)')
      pfg.addColorStop(1, hexRgba(c, 0.45))
      perfectBeam.push(pfg)

      const hfg = ctx.createLinearGradient(0, hitY - flareHalf, 0, hitY + flareHalf)
      hfg.addColorStop(0, 'rgba(255, 255, 255, 0)')
      hfg.addColorStop(0.38, hexRgba(c, 0.34))
      hfg.addColorStop(0.5, 'rgba(255, 255, 255, 0.85)')
      hfg.addColorStop(0.62, hexRgba(c, 0.34))
      hfg.addColorStop(1, 'rgba(255, 255, 255, 0)')
      hitLineFlare.push(hfg)
    }

    const perfectCore = ctx.createLinearGradient(0, 0, 0, h)
    perfectCore.addColorStop(0, 'rgba(255, 255, 255, 0)')
    perfectCore.addColorStop(0.48, 'rgba(255, 255, 255, 0.24)')
    perfectCore.addColorStop(0.88, 'rgba(255, 255, 255, 0.72)')
    perfectCore.addColorStop(1, 'rgba(255, 255, 255, 0.12)')

    const missBeam = ctx.createLinearGradient(0, missTop, 0, h)
    missBeam.addColorStop(0, 'rgba(251, 113, 133, 0)')
    missBeam.addColorStop(1, 'rgba(251, 113, 133, 0.32)')

    this.grads = {
      bgShy,
      bgGuitarhero,
      bgGlitch,
      pressBeam,
      goodBeam,
      perfectBeam,
      perfectCore,
      missBeam,
      hitLineFlare,
    }

    // Construir sprites offscreen para notas, receptores y destellos (sin shadowBlur en runtime)
    this.noteSprites = []
    this.receptorIdleSprites = []
    this.receptorActiveSprites = []
    this.flareSprites = []

    for (let l = 0; l < 4; l++) {
      const color = LANE_COLORS[l]
      this.noteSprites.push(this.bakeNoteSprite(nw, nh, noteRadius, color))
      this.receptorIdleSprites.push(this.bakeReceptorSprite(nw, nh, noteRadius, color, false))
      this.receptorActiveSprites.push(this.bakeReceptorSprite(nw, nh, noteRadius, color, true))
      this.flareSprites.push(this.bakeFlareSprite(Math.ceil(laneW * 1.3), 44, color))
    }
    this.receptorMissSprite = this.bakeReceptorSprite(nw, nh, noteRadius, '#fb7185', false)

    this.judgeSprites = {
      PERFECT: this.bakeJudgeSprite('✦ PERFECT ✦', '#fde047', '#ff6eb4', 31),
      GOOD: this.bakeJudgeSprite('GOOD', '#38bdf8', '#38bdf8', 25),
      MISS: this.bakeJudgeSprite('MISS', '#fb7185', '#fb7185', 25),
    }
  }

  private createOffscreen(logicalW: number, logicalH: number): {
    box: SpriteBox
    sctx: CanvasRenderingContext2D
  } {
    const c = document.createElement('canvas')
    c.width = Math.max(1, Math.ceil(logicalW * this.dpr))
    c.height = Math.max(1, Math.ceil(logicalH * this.dpr))
    const sctx = c.getContext('2d')!
    sctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    return {
      box: { canvas: c, logicalW, logicalH },
      sctx,
    }
  }

  private bakeNoteSprite(nw: number, nh: number, rad: number, color: string): SpriteBox {
    const lw = nw + GLOW_PAD * 2
    const lh = nh + GLOW_PAD * 2
    const { box, sctx } = this.createOffscreen(lw, lh)
    const ox = GLOW_PAD
    const oy = GLOW_PAD

    // Halo neón multicapa pre-renderizado (reemplaza shadowBlur con costo 0 en el juego)
    const halos: [number, number][] = [
      [7, 0.09],
      [4.5, 0.18],
      [2, 0.34],
    ]
    for (let i = 0; i < halos.length; i++) {
      const [grow, alpha] = halos[i]
      sctx.fillStyle = hexRgba(color, alpha)
      traceRoundRect(sctx, ox - grow, oy - grow, nw + grow * 2, nh + grow * 2, rad + grow * 0.6)
      sctx.fill()
    }

    // Cuerpo luminoso de la ficha
    const grad = sctx.createLinearGradient(ox, oy, ox, oy + nh)
    grad.addColorStop(0, '#ffffff')
    grad.addColorStop(0.25, color)
    grad.addColorStop(1, color)
    sctx.fillStyle = grad
    traceRoundRect(sctx, ox, oy, nw, nh, rad)
    sctx.fill()

    sctx.strokeStyle = 'rgba(255, 255, 255, 0.78)'
    sctx.lineWidth = 1.2
    sctx.stroke()

    // Brillo cristalino superior
    sctx.fillStyle = 'rgba(255, 255, 255, 0.65)'
    traceRoundRect(sctx, ox + 4, oy + 2.5, Math.max(4, nw - 8), 4.2, 2.2)
    sctx.fill()

    return box
  }

  private bakeReceptorSprite(
    nw: number,
    nh: number,
    rad: number,
    color: string,
    active: boolean,
  ): SpriteBox {
    const lw = nw + GLOW_PAD * 2
    const lh = nh + GLOW_PAD * 2
    const { box, sctx } = this.createOffscreen(lw, lh)
    const ox = GLOW_PAD
    const oy = GLOW_PAD

    if (active) {
      sctx.fillStyle = hexRgba(color, 0.18)
      traceRoundRect(sctx, ox - 5, oy - 5, nw + 10, nh + 10, rad + 4)
      sctx.fill()
      sctx.fillStyle = hexRgba(color, 0.32)
      traceRoundRect(sctx, ox - 2, oy - 2, nw + 4, nh + 4, rad + 2)
      sctx.fill()
    }

    sctx.fillStyle = hexRgba(color, active ? 0.44 : 0.11)
    sctx.strokeStyle = active ? 'rgba(255, 255, 255, 0.96)' : hexRgba(color, 0.56)
    sctx.lineWidth = active ? 2.4 : 1.6
    traceRoundRect(sctx, ox, oy, nw, nh, rad)
    sctx.fill()
    sctx.stroke()

    return box
  }

  private bakeFlareSprite(lw: number, lh: number, color: string): SpriteBox {
    const { box, sctx } = this.createOffscreen(lw, lh)
    const cx = lw / 2
    const cy = lh / 2
    const rx = lw / 2
    const ry = lh / 2

    sctx.save()
    sctx.translate(cx, cy)
    sctx.scale(1, ry / rx)
    const rg = sctx.createRadialGradient(0, 0, 1, 0, 0, rx)
    rg.addColorStop(0, 'rgba(255, 255, 255, 0.95)')
    rg.addColorStop(0.35, hexRgba(color, 0.7))
    rg.addColorStop(0.75, hexRgba(color, 0.22))
    rg.addColorStop(1, 'rgba(0, 0, 0, 0)')
    sctx.fillStyle = rg
    sctx.beginPath()
    sctx.arc(0, 0, rx, 0, Math.PI * 2)
    sctx.fill()
    sctx.restore()

    return box
  }

  private bakeJudgeSprite(
    label: string,
    fillHex: string,
    glowHex: string,
    fontSize: number,
  ): SpriteBox {
    const lw = 256
    const lh = 56
    const { box, sctx } = this.createOffscreen(lw, lh)
    const cx = lw / 2
    const cy = lh / 2

    sctx.font = `700 ${fontSize}px "Space Grotesk", system-ui, sans-serif`
    sctx.textAlign = 'center'
    sctx.textBaseline = 'middle'

    // Halo suave pre-horneado alrededor de las letras (sin shadowBlur en el loop)
    sctx.lineJoin = 'round'
    sctx.strokeStyle = hexRgba(glowHex, 0.22)
    sctx.lineWidth = 11
    sctx.strokeText(label, cx, cy)

    sctx.strokeStyle = hexRgba(glowHex, 0.42)
    sctx.lineWidth = 6
    sctx.strokeText(label, cx, cy)

    if (label.includes('PERFECT')) {
      sctx.strokeStyle = 'rgba(255, 255, 255, 0.9)'
      sctx.lineWidth = 2.4
      sctx.strokeText(label, cx, cy)
    }

    sctx.fillStyle = fillHex
    sctx.fillText(label, cx, cy)
    return box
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

    const s = this.hudSnapshot
    s.score = this.score
    s.combo = this.combo
    s.maxCombo = this.maxCombo
    s.accuracy = this.getAccuracy()
    s.perfect = this.perfect
    s.good = this.good
    s.miss = this.miss
    s.mood = this.mood
    s.progress = progress
    s.lastGrade = this.lastGrade
    this.cb.onHudUpdate(s)
  }

  private allocParticle(): BurstParticle {
    if (this.activeParticles < MAX_PARTICLES) {
      return this.particlePool[this.activeParticles++]
    }
    // Si llega al tope de 40, reciclar una partícula existente sin allocar memoria
    const idx = Math.floor(Math.random() * MAX_PARTICLES)
    return this.particlePool[idx]
  }

  private allocRing(): HitRing {
    if (this.activeRings < MAX_RINGS) {
      return this.ringPool[this.activeRings++]
    }
    return this.ringPool[0]
  }

  private spawnFeedback(lane: number, grade: HitGrade): void {
    const laneW = this.width / 4
    const cx = lane * laneW + laneW / 2
    const cy = this.hitY
    const laneColor = LANE_COLORS[lane]

    if (grade === 'PERFECT') {
      this.lanePerfectBeam[lane] = 1
      this.hitLineFlash = 1
      this.hitLineLane = lane

      const r1 = this.allocRing()
      r1.lane = lane
      r1.life = 0
      r1.maxLife = 0.34
      r1.color = laneColor
      r1.scaleMax = 0.6

      const r2 = this.allocRing()
      r2.lane = lane
      r2.life = 0
      r2.maxLife = 0.2
      r2.color = '#ffffff'
      r2.scaleMax = 0.4
    } else if (grade === 'GOOD') {
      this.laneGoodBeam[lane] = 1
      if (this.hitLineFlash < 0.45) {
        this.hitLineFlash = 0.45
        this.hitLineLane = lane
      }

      const r1 = this.allocRing()
      r1.lane = lane
      r1.life = 0
      r1.maxLife = 0.24
      r1.color = laneColor
      r1.scaleMax = 0.45
    } else {
      this.laneMissFlash[lane] = 1
    }

    // Cantidad contenida y brillante (~8 en móvil, 10 en escritorio por PERFECT; tope global 40)
    const count =
      grade === 'PERFECT'
        ? this.isMobile
          ? 8
          : 10
        : grade === 'GOOD'
          ? this.isMobile
            ? 4
            : 6
          : 3

    for (let i = 0; i < count; i++) {
      const pt = this.allocParticle()
      pt.life = 0

      if (grade === 'MISS') {
        const angle = Math.PI * (0.22 + Math.random() * 0.56)
        const speed = 45 + Math.random() * 60
        pt.x = cx + (Math.random() - 0.5) * laneW * 0.45
        pt.y = cy
        pt.vx = Math.cos(angle) * speed * (Math.random() < 0.5 ? -1 : 1)
        pt.vy = Math.abs(Math.sin(angle)) * speed
        pt.maxLife = 0.2 + Math.random() * 0.1
        pt.color = '#fb7185'
        pt.haloColor = 'rgba(251, 113, 133, 0.25)'
        pt.size = 2.5
        pt.sparkle = false
        continue
      }

      const angle = -Math.PI * (0.1 + Math.random() * 0.8)
      const speed = (grade === 'PERFECT' ? 145 : 95) + Math.random() * (grade === 'PERFECT' ? 185 : 110)
      const pick =
        grade === 'PERFECT'
          ? i % 3 === 0
            ? '#ffffff'
            : i % 2 === 0
              ? '#fde047'
              : laneColor
          : i % 3 === 0
            ? '#ffffff'
            : laneColor

      pt.x = cx + (Math.random() - 0.5) * laneW * 0.58
      pt.y = cy + (Math.random() - 0.5) * 6
      pt.vx = Math.cos(angle) * speed
      pt.vy = Math.sin(angle) * speed - (grade === 'PERFECT' ? 42 : 20)
      pt.maxLife = (grade === 'PERFECT' ? 0.32 : 0.22) + Math.random() * 0.18
      pt.color = pick
      pt.haloColor = hexRgba(laneColor, 0.32)
      pt.size = (grade === 'PERFECT' ? 3.8 : 2.8) + Math.random() * 2.2
      pt.sparkle = grade === 'PERFECT' && i % 2 === 0
    }

    this.floatingJudge.text = grade
    this.floatingJudge.comboSnapshot = this.combo
    this.floatingJudge.life = 0
    this.floatingJudge.maxLife = grade === 'PERFECT' ? 0.6 : 0.48
    this.hasFloatingJudge = true
  }

  /* ---------- Loop principal ---------- */

  private loop(nowMs: number): void {
    if (!this.running || this.paused || !this.song) return

    const dt = Math.min(0.05, Math.max(0.001, (nowMs - this.lastFrameMs) / 1000))
    this.lastFrameMs = nowMs

    const songTime = this.audio.getSongTime()
    const lateGoodWindow = TIMING_BY_DIFF[this.difficulty].good

    // Auto-MISS O(1) usando el cursor firstUnjudgedIdx
    for (let i = this.firstUnjudgedIdx; i < this.notes.length; i++) {
      const n = this.notes[i]
      if (n.judged) continue
      if (songTime - n.t > lateGoodWindow + 0.015) {
        n.judged = true
        n.hitGrade = 'MISS'
        this.advanceUnjudgedCursor()
        this.registerJudgment(n.lane, 'MISS')
      } else if (n.t > songTime) {
        break
      }
    }

    this.updateEffects(dt)
    this.render(songTime)
    this.emitHud()

    if (songTime >= this.song.duration && this.firstUnjudgedIdx >= this.notes.length) {
      this.finishSong()
      return
    }

    this.rafId = requestAnimationFrame((next) => this.loop(next))
  }

  private updateEffects(dt: number): void {
    for (let l = 0; l < 4; l++) {
      const holdFloor = this.laneHeld[l] ? 0.65 : 0
      this.laneFlash[l] = Math.max(holdFloor, this.laneFlash[l] - dt * 5.6)
      this.lanePerfectBeam[l] = Math.max(0, this.lanePerfectBeam[l] - dt * 3.8)
      this.laneGoodBeam[l] = Math.max(0, this.laneGoodBeam[l] - dt * 5.0)
      this.laneMissFlash[l] = Math.max(0, this.laneMissFlash[l] - dt * 4.6)
    }

    this.hitLineFlash = Math.max(0, this.hitLineFlash - dt * 5.4)

    // Compactación swap-with-last O(1) sin splice()
    let rIdx = 0
    while (rIdx < this.activeRings) {
      const r = this.ringPool[rIdx]
      r.life += dt
      if (r.life >= r.maxLife) {
        this.activeRings--
        if (rIdx < this.activeRings) {
          const last = this.ringPool[this.activeRings]
          this.ringPool[this.activeRings] = r
          this.ringPool[rIdx] = last
        }
      } else {
        rIdx++
      }
    }

    let pIdx = 0
    while (pIdx < this.activeParticles) {
      const p = this.particlePool[pIdx]
      p.life += dt
      if (p.life >= p.maxLife) {
        this.activeParticles--
        if (pIdx < this.activeParticles) {
          const last = this.particlePool[this.activeParticles]
          this.particlePool[this.activeParticles] = p
          this.particlePool[pIdx] = last
        }
      } else {
        p.x += p.vx * dt
        p.y += p.vy * dt
        p.vy += 430 * dt
        pIdx++
      }
    }

    if (this.hasFloatingJudge) {
      this.floatingJudge.life += dt
      if (this.floatingJudge.life >= this.floatingJudge.maxLife) {
        this.hasFloatingJudge = false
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

  /* ---------- Renderizado Canvas ultra-rápido (cero shadowBlur / cero allocs) ---------- */

  private render(songTime: number): void {
    if (!this.song || !this.grads) return
    const ctx = this.ctx
    const grads = this.grads
    const w = this.width
    const h = this.height
    const laneW = w / 4
    const hitY = this.hitY

    ctx.globalAlpha = 1
    ctx.fillStyle =
      this.mood === 'guitarhero'
        ? grads.bgGuitarhero
        : this.mood === 'glitch'
          ? grads.bgGlitch
          : grads.bgShy
    ctx.fillRect(0, 0, w, h)

    const pressTop = hitY - h * 0.54
    const pressH = h - pressTop
    const goodTop = hitY - h * 0.68
    const goodH = h - goodTop
    const missTop = hitY - h * 0.42
    const missH = h - missTop

    // Carriles base + haces pre-cacheados modulados solo con globalAlpha
    for (let l = 0; l < 4; l++) {
      const x = l * laneW

      if (l % 2 === 1) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.02)'
        ctx.fillRect(x, 0, laneW, h)
      }

      const press = this.laneFlash[l]
      if (press > 0.015) {
        ctx.globalAlpha = press
        ctx.fillStyle = grads.pressBeam[l]
        ctx.fillRect(x + 1, pressTop, laneW - 2, pressH)
      }

      const goodB = this.laneGoodBeam[l]
      if (goodB > 0.015) {
        ctx.globalAlpha = goodB
        ctx.fillStyle = grads.goodBeam[l]
        ctx.fillRect(x + 1, goodTop, laneW - 2, goodH)
      }

      const perfB = this.lanePerfectBeam[l]
      if (perfB > 0.015) {
        ctx.globalAlpha = perfB
        ctx.fillStyle = grads.perfectBeam[l]
        ctx.fillRect(x + 1, 0, laneW - 2, h)

        const coreW = Math.max(12, laneW * 0.36)
        ctx.fillStyle = grads.perfectCore
        ctx.fillRect(x + (laneW - coreW) * 0.5, 0, coreW, h)

        // Rieles laterales encendidos
        ctx.fillStyle = LANE_COLORS[l]
        ctx.fillRect(x, 0, 2, h)
        ctx.fillRect(x + laneW - 2, 0, 2, h)
      }

      const missF = this.laneMissFlash[l]
      if (missF > 0.015) {
        const flicker = Math.sin(missF * 28) > -0.2 ? 1 : 0.45
        ctx.globalAlpha = missF * flicker
        ctx.fillStyle = grads.missBeam
        ctx.fillRect(x + 1, missTop, laneW - 2, missH)
      }
    }

    ctx.globalAlpha = 1

    // Divisores verticales en un solo path batch
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)'
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let l = 1; l < 4; l++) {
      const x = l * laneW
      ctx.moveTo(x, 0)
      ctx.lineTo(x, h)
    }
    ctx.stroke()

    // Líneas guía de compás en un solo path batch
    const barDuration = this.song.beat * 4
    const approach = this.song.approach
    const minBar = this.song.isCustomAudio ? 0 : 1
    const firstBar = Math.max(minBar, Math.floor((songTime - 0.3) / barDuration))
    const lastBar = Math.min(this.song.bars, Math.ceil((songTime + approach) / barDuration))
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)'
    ctx.beginPath()
    for (let b = firstBar; b <= lastBar; b++) {
      const bt = b * barDuration
      const y = hitY - ((bt - songTime) / approach) * hitY
      if (y >= 0 && y <= h) {
        ctx.moveTo(0, y)
        ctx.lineTo(w, y)
      }
    }
    ctx.stroke()

    // Línea de acierto luminosa (halo barato con rectángulo semitransparente + línea central)
    const baseGlowColor = this.mood === 'guitarhero' ? 'rgba(250, 204, 21, 0.22)' : 'rgba(255, 110, 180, 0.22)'
    ctx.fillStyle = baseGlowColor
    ctx.fillRect(0, hitY - 4, w, 8)

    if (this.hitLineFlash > 0.03) {
      ctx.globalAlpha = this.hitLineFlash
      ctx.fillStyle = grads.hitLineFlare[this.hitLineLane]
      ctx.fillRect(0, hitY - 34, w, 68)
      ctx.globalAlpha = 1
    }

    ctx.fillStyle = this.hitLineFlash > 0.15 ? '#ffffff' : 'rgba(255, 255, 255, 0.62)'
    ctx.fillRect(0, hitY - 1.2, w, 2.4)

    // Receptores usando sprites offscreen pre-horneados
    const notePad = this.notePad
    const noteH = this.noteH
    for (let l = 0; l < 4; l++) {
      const missJitter =
        this.laneMissFlash[l] > 0.05
          ? Math.sin(this.laneMissFlash[l] * 40) * 3.5 * this.laneMissFlash[l]
          : 0
      const drawX = l * laneW + notePad - GLOW_PAD + missJitter
      const drawY = hitY - noteH * 0.5 - GLOW_PAD

      const idleBox =
        this.laneMissFlash[l] > 0.25 && this.receptorMissSprite
          ? this.receptorMissSprite
          : this.receptorIdleSprites[l]
      ctx.drawImage(idleBox.canvas, drawX, drawY, idleBox.logicalW, idleBox.logicalH)

      const boost = Math.max(
        this.laneFlash[l],
        this.lanePerfectBeam[l],
        this.laneGoodBeam[l] * 0.8,
      )
      if (boost > 0.05) {
        const activeBox = this.receptorActiveSprites[l]
        ctx.globalAlpha = Math.min(1, boost)
        ctx.drawImage(activeBox.canvas, drawX, drawY, activeBox.logicalW, activeBox.logicalH)
        ctx.globalAlpha = 1
      }
    }

    // Recolectar notas visibles en buffers tipados pre-asignados (0 allocaciones)
    let visCount = 0
    for (let i = this.firstUnjudgedIdx; i < this.notes.length; i++) {
      const n = this.notes[i]
      if (n.judged) continue
      const dt = n.t - songTime
      if (dt > approach + 0.06) break
      if (dt < -0.24) continue
      if (visCount < MAX_VISIBLE_NOTES) {
        this.visibleIdxBuf[visCount] = i
        this.visibleYBuf[visCount] = hitY - (dt / approach) * hitY
        visCount++
      }
    }

    // Barras conectoras de acordes dobles en un solo path
    if (visCount > 1) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.48)'
      ctx.lineWidth = 3
      ctx.beginPath()
      for (let i = 0; i < visCount - 1; i++) {
        const a = this.notes[this.visibleIdxBuf[i]]
        const b = this.notes[this.visibleIdxBuf[i + 1]]
        if (Math.abs(a.t - b.t) < 0.004) {
          ctx.moveTo(a.lane * laneW + laneW * 0.5, this.visibleYBuf[i])
          ctx.lineTo(b.lane * laneW + laneW * 0.5, this.visibleYBuf[i + 1])
        }
      }
      ctx.stroke()
    }

    // Dibujar notas con un simple drawImage del sprite offscreen (incluye halo neón)
    for (let i = 0; i < visCount; i++) {
      const note = this.notes[this.visibleIdxBuf[i]]
      const y = this.visibleYBuf[i]
      const sp = this.noteSprites[note.lane]
      const drawX = note.lane * laneW + notePad - GLOW_PAD
      const drawY = y - noteH * 0.5 - GLOW_PAD
      ctx.drawImage(sp.canvas, drawX, drawY, sp.logicalW, sp.logicalH)
    }

    // Destellos de impacto en la línea de acierto (sprites pre-renderizados + globalAlpha)
    for (let l = 0; l < 4; l++) {
      const perfB = this.lanePerfectBeam[l]
      if (perfB > 0.04) {
        const fl = this.flareSprites[l]
        const fw = fl.logicalW * (0.65 + perfB * 0.35)
        const fh = fl.logicalH * (0.65 + perfB * 0.35)
        const cx = l * laneW + laneW * 0.5
        ctx.globalAlpha = perfB
        ctx.drawImage(fl.canvas, cx - fw * 0.5, hitY - fh * 0.5, fw, fh)
      }
    }

    // Anillos expansivos (doble trazo barato sin shadowBlur)
    for (let i = 0; i < this.activeRings; i++) {
      const r = this.ringPool[i]
      const p = r.life / r.maxLife
      const inv = 1 - p
      const cx = r.lane * laneW + laneW * 0.5
      const radius = laneW * (0.2 + p * r.scaleMax)

      ctx.strokeStyle = r.color
      ctx.globalAlpha = inv * 0.26
      ctx.lineWidth = inv * 8 + 3
      ctx.beginPath()
      ctx.arc(cx, hitY, radius, 0, Math.PI * 2)
      ctx.stroke()

      ctx.globalAlpha = inv * 0.92
      ctx.lineWidth = inv * 3 + 1.2
      ctx.stroke()
    }

    // Partículas rápidas (bloques/diamantes brillantes con halo barato sin shadowBlur ni lighter)
    for (let i = 0; i < this.activeParticles; i++) {
      const pt = this.particlePool[i]
      const alpha = 1 - pt.life / pt.maxLife
      const r = pt.size * (0.45 + alpha * 0.65)

      // Halo exterior económico
      ctx.globalAlpha = alpha * 0.38
      ctx.fillStyle = pt.haloColor
      const hr = r * 1.9
      ctx.fillRect(pt.x - hr, pt.y - hr, hr * 2, hr * 2)

      // Núcleo brillante
      ctx.globalAlpha = alpha
      ctx.fillStyle = pt.color
      ctx.fillRect(pt.x - r * 0.85, pt.y - r * 0.85, r * 1.7, r * 1.7)

      if (pt.sparkle) {
        const arm = r * 2.1
        ctx.fillRect(pt.x - arm, pt.y - 0.8, arm * 2, 1.6)
        ctx.fillRect(pt.x - 0.8, pt.y - arm, 1.6, arm * 2)
      }
    }

    ctx.globalAlpha = 1

    // Cuenta regresiva inicial (solo corre durante los primeros ~1.5–2 s)
    if (this.song.isCustomAudio && songTime < 0) {
      const countNum = Math.min(3, Math.max(1, Math.ceil(-songTime * 2)))
      const phase = (-songTime * 2) % 1
      const scale = 1 + phase * 0.18
      const label = (this.song.title ?? DIFFICULTIES[this.difficulty].subtitle).slice(0, 30)
      ctx.save()
      ctx.translate(w * 0.5, h * 0.36)
      ctx.scale(scale, scale)
      ctx.font = '700 46px "Space Grotesk", sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.globalAlpha = 0.55 + phase * 0.45
      ctx.fillStyle = '#38bdf8'
      ctx.fillText(String(countNum), 0, 0)
      ctx.globalAlpha = 0.78
      ctx.font = '500 12px "JetBrains Mono", monospace'
      ctx.fillStyle = '#f1eef7'
      ctx.fillText(`♪ ${label}`, 0, 40)
      ctx.restore()
    } else if (songTime >= 0 && songTime < this.song.countIn) {
      const beatIdx = Math.floor(songTime / this.song.beat)
      const countNum = Math.max(1, 4 - beatIdx)
      const beatPhase = (songTime % this.song.beat) / this.song.beat
      const scale = 1 + (1 - beatPhase) * 0.2
      ctx.save()
      ctx.translate(w * 0.5, h * 0.36)
      ctx.scale(scale, scale)
      ctx.font = '700 50px "Space Grotesk", sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.globalAlpha = 1 - beatPhase * 0.45
      ctx.fillStyle = '#ff6eb4'
      ctx.fillText(String(countNum), 0, 0)
      ctx.globalAlpha = 0.72
      ctx.font = '500 12px "JetBrains Mono", monospace'
      ctx.fillStyle = '#f1eef7'
      ctx.fillText(DIFFICULTIES[this.difficulty].subtitle.toUpperCase(), 0, 40)
      ctx.restore()
    }

    // Juicio flotante usando sprite offscreen pre-horneado (animación pop/glow con 0 shadowBlur)
    if (this.hasFloatingJudge && this.judgeSprites) {
      const fj = this.floatingJudge
      const p = fj.life / fj.maxLife
      const alpha = p < 0.72 ? 1 : 1 - (p - 0.72) / 0.28
      const lift = Math.min(1, p * 3.2) * 12

      let scale = 1
      let jitterX = 0
      if (fj.text === 'PERFECT') {
        scale = p < 0.14 ? 1.48 - (p / 0.14) * 0.4 : 1.08 - Math.min(0.08, (p - 0.14) * 0.14)
      } else if (fj.text === 'GOOD') {
        scale = p < 0.14 ? 1.22 - (p / 0.14) * 0.22 : 1
      } else {
        jitterX = Math.sin(p * 42) * 4.5 * (1 - p)
      }

      const sp = this.judgeSprites[fj.text]
      const dw = sp.logicalW * scale
      const dh = sp.logicalH * scale
      const cx = w * 0.5 + jitterX
      const cy = h * 0.4 - lift

      ctx.globalAlpha = alpha
      ctx.drawImage(sp.canvas, cx - dw * 0.5, cy - dh * 0.5, dw, dh)

      if (fj.comboSnapshot >= 2) {
        ctx.font = '700 15px "JetBrains Mono", monospace'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillStyle = '#ffffff'
        ctx.fillText(`${fj.comboSnapshot} COMBO`, cx, cy + 26)
      }
      ctx.globalAlpha = 1
    }

    // Barras de glitch sutiles cuando Bocchi se derrite (3+ fallos seguidos)
    if (this.mood === 'glitch') {
      for (let s = 0; s < 3; s++) {
        const gy = ((Math.sin(songTime * 19 + s * 2.3) + 1) * 0.5) * h
        ctx.fillStyle = s % 2 === 0 ? 'rgba(255, 110, 180, 0.08)' : 'rgba(56, 189, 248, 0.08)'
        ctx.fillRect(0, gy, w, 4 + s * 2)
      }
    }
  }
}

/**
 * Kessoku Jam — Sintetizador Web Audio API (100 % procedural, sin archivos externos).
 * Sincroniza el reloj maestro del juego con AudioContext.currentTime y programa
 * batería, bajo, guitarra rítmica y melodía con un lookahead scheduler sin lag.
 */

import type { EventKind, MusicEvent, Song } from './charts.ts'

export type HitGrade = 'PERFECT' | 'GOOD' | 'MISS'

const LANE_HIT_FREQS = [587.33, 659.25, 739.99, 880.0] // D5, E5, F#5, A5

export class SynthAudio {
  private ctx: AudioContext | null = null
  private masterGain: GainNode | null = null
  private musicBus: GainNode | null = null
  private sfxBus: GainNode | null = null
  private noiseBuffer: AudioBuffer | null = null
  private driveCurve: Float32Array<ArrayBuffer> | null = null

  private muted = false
  private playing = false
  private paused = false

  private song: Song | null = null
  private eventIdx = 0
  private startCtxTime = 0
  private pauseSongElapsed = 0
  private fallbackStartMs = 0
  private schedulerId = 0

  /** Desbloquea / inicializa AudioContext dentro de un gesto del usuario (clic en Jugar). */
  unlock(): void {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!AudioCtx) return
      try {
        this.ctx = new AudioCtx()
      } catch {
        this.ctx = null
        return
      }

      const comp = this.ctx.createDynamicsCompressor()
      comp.threshold.value = -14
      comp.knee.value = 18
      comp.ratio.value = 6
      comp.attack.value = 0.003
      comp.release.value = 0.16

      this.masterGain = this.ctx.createGain()
      this.masterGain.gain.value = this.muted ? 0 : 0.85

      this.musicBus = this.ctx.createGain()
      this.musicBus.gain.value = 0.78

      this.sfxBus = this.ctx.createGain()
      this.sfxBus.gain.value = 0.6

      this.musicBus.connect(comp)
      this.sfxBus.connect(comp)
      comp.connect(this.masterGain)
      this.masterGain.connect(this.ctx.destination)

      this.noiseBuffer = this.buildNoiseBuffer(this.ctx)
      this.driveCurve = this.buildDriveCurve(2.6)
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume()
    }
  }

  start(song: Song): void {
    this.unlock()
    this.stop()

    this.song = song
    this.eventIdx = 0
    this.playing = true
    this.paused = false
    this.pauseSongElapsed = 0

    // Pequeño margen inicial de 60 ms para que el primer pulso de baquetas suene limpio
    const leadIn = 0.06
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume()
      this.startCtxTime = this.ctx.currentTime + leadIn
    }
    this.fallbackStartMs = performance.now() + leadIn * 1000

    this.tickScheduler()
    this.schedulerId = window.setInterval(() => this.tickScheduler(), 25)
  }

  pause(): void {
    if (!this.playing || this.paused) return
    this.pauseSongElapsed = this.getSongTime()
    this.paused = true
    window.clearInterval(this.schedulerId)
    this.schedulerId = 0
    if (this.ctx && this.ctx.state === 'running') {
      void this.ctx.suspend()
    }
  }

  resume(): void {
    if (!this.playing || !this.paused || !this.song) return
    this.paused = false
    if (this.ctx) {
      void this.ctx.resume()
      this.startCtxTime = this.ctx.currentTime - this.pauseSongElapsed
    }
    this.fallbackStartMs = performance.now() - this.pauseSongElapsed * 1000
    // Saltar eventos que ya hayan quedado atrás
    while (this.eventIdx < this.song.events.length && this.song.events[this.eventIdx].t < this.pauseSongElapsed - 0.02) {
      this.eventIdx++
    }
    this.tickScheduler()
    this.schedulerId = window.setInterval(() => this.tickScheduler(), 25)
  }

  stop(): void {
    this.playing = false
    this.paused = false
    window.clearInterval(this.schedulerId)
    this.schedulerId = 0
    this.song = null

    // Reiniciar bus de música para cortar colas de reverb/acordes al instante al cerrar o reiniciar
    if (this.ctx && this.musicBus && this.masterGain) {
      try {
        const now = this.ctx.currentTime
        this.musicBus.gain.cancelScheduledValues(now)
        this.musicBus.gain.setValueAtTime(0.0001, now)
        this.musicBus.disconnect()
      } catch {
        // ignore
      }
      // Recrear bus limpio conectado a la cadena existente
      const comp = this.ctx.createDynamicsCompressor()
      comp.threshold.value = -14
      comp.knee.value = 18
      comp.ratio.value = 6
      comp.attack.value = 0.003
      comp.release.value = 0.16

      if (this.sfxBus) {
        try { this.sfxBus.disconnect() } catch { /* ignore */ }
      }
      this.musicBus = this.ctx.createGain()
      this.musicBus.gain.value = 0.78
      this.sfxBus = this.ctx.createGain()
      this.sfxBus.gain.value = 0.6

      this.musicBus.connect(comp)
      this.sfxBus.connect(comp)
      comp.connect(this.masterGain)

      if (this.ctx.state === 'suspended') {
        void this.ctx.resume()
      }
    }
  }

  /** Tiempo exacto de la canción en segundos, sincronizado con AudioContext.currentTime. */
  getSongTime(): number {
    if (!this.playing) return 0
    if (this.paused) return this.pauseSongElapsed
    if (this.ctx && this.ctx.state === 'running') {
      return this.ctx.currentTime - this.startCtxTime
    }
    return (performance.now() - this.fallbackStartMs) / 1000
  }

  isMuted(): boolean {
    return this.muted
  }

  setMuted(value: boolean): void {
    this.muted = value
    if (this.ctx && this.masterGain) {
      const now = this.ctx.currentTime
      this.masterGain.gain.cancelScheduledValues(now)
      this.masterGain.gain.setTargetAtTime(value ? 0 : 0.85, now, 0.015)
    }
  }

  toggleMute(): boolean {
    this.setMuted(!this.muted)
    return this.muted
  }

  /** Feedback sonoro sutil al acertar o fallar un carril. */
  playHitSfx(lane: number, grade: HitGrade): void {
    if (!this.ctx || !this.sfxBus || this.muted || this.ctx.state !== 'running') return
    const now = this.ctx.currentTime
    if (grade === 'MISS') {
      const osc = this.ctx.createOscillator()
      const g = this.ctx.createGain()
      osc.type = 'sawtooth'
      osc.frequency.setValueAtTime(155, now)
      osc.frequency.exponentialRampToValueAtTime(82, now + 0.11)
      g.gain.setValueAtTime(0.14, now)
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.12)
      osc.connect(g).connect(this.sfxBus)
      osc.start(now)
      osc.stop(now + 0.13)
      return
    }

    const base = LANE_HIT_FREQS[lane] ?? 659.25
    const osc = this.ctx.createOscillator()
    const g = this.ctx.createGain()
    osc.type = grade === 'PERFECT' ? 'triangle' : 'sine'
    osc.frequency.setValueAtTime(base * 2, now)
    osc.frequency.exponentialRampToValueAtTime(base, now + 0.045)
    const peak = grade === 'PERFECT' ? 0.18 : 0.11
    g.gain.setValueAtTime(peak, now)
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.075)
    osc.connect(g).connect(this.sfxBus)
    osc.start(now)
    osc.stop(now + 0.08)
  }

  /* ---------- Scheduler ---------- */

  private tickScheduler(): void {
    if (!this.playing || this.paused || !this.song || !this.ctx || !this.musicBus) return
    if (this.ctx.state !== 'running') return

    const lookahead = 0.14 // 140 ms por delante
    const horizon = this.ctx.currentTime + lookahead - this.startCtxTime
    const events = this.song.events

    while (this.eventIdx < events.length && events[this.eventIdx].t <= horizon) {
      const ev = events[this.eventIdx]
      const when = Math.max(this.ctx.currentTime, this.startCtxTime + ev.t)
      this.scheduleEvent(ev, when)
      this.eventIdx++
    }
  }

  private scheduleEvent(ev: MusicEvent, when: number): void {
    const vel = ev.vel ?? 0.8
    const dur = ev.dur ?? 0.25
    const freqs = ev.freqs ?? [440]
    const kind: EventKind = ev.kind

    switch (kind) {
      case 'stick':
        this.playStick(when, vel)
        break
      case 'kick':
        this.playKick(when, vel)
        break
      case 'snare':
        this.playSnare(when, vel)
        break
      case 'hat':
        this.playHat(when, vel, 0.055)
        break
      case 'crash':
        this.playCrash(when, vel)
        break
      case 'bass':
        this.playBass(when, freqs[0], dur, vel)
        break
      case 'clean':
        this.playCleanChord(when, freqs, dur, vel)
        break
      case 'chord':
        this.playRockChord(when, freqs, dur, vel)
        break
      case 'lead':
        this.playLead(when, freqs[0], dur, vel)
        break
    }
  }

  /* ---------- Voces sintetizadas ---------- */

  private playStick(when: number, vel: number): void {
    if (!this.ctx || !this.musicBus) return
    const osc = this.ctx.createOscillator()
    const g = this.ctx.createGain()
    osc.type = 'triangle'
    osc.frequency.setValueAtTime(1250, when)
    osc.frequency.exponentialRampToValueAtTime(620, when + 0.035)
    g.gain.setValueAtTime(0.32 * vel, when)
    g.gain.exponentialRampToValueAtTime(0.001, when + 0.045)
    osc.connect(g).connect(this.musicBus)
    osc.start(when)
    osc.stop(when + 0.05)
  }

  private playKick(when: number, vel: number): void {
    if (!this.ctx || !this.musicBus) return
    const osc = this.ctx.createOscillator()
    const g = this.ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(148, when)
    osc.frequency.exponentialRampToValueAtTime(44, when + 0.09)
    g.gain.setValueAtTime(0.62 * vel, when)
    g.gain.exponentialRampToValueAtTime(0.001, when + 0.22)
    osc.connect(g).connect(this.musicBus)
    osc.start(when)
    osc.stop(when + 0.23)
  }

  private playSnare(when: number, vel: number): void {
    if (!this.ctx || !this.musicBus) return
    if (this.noiseBuffer) {
      const src = this.ctx.createBufferSource()
      src.buffer = this.noiseBuffer
      const hp = this.ctx.createBiquadFilter()
      hp.type = 'highpass'
      hp.frequency.value = 1300
      const g = this.ctx.createGain()
      g.gain.setValueAtTime(0.34 * vel, when)
      g.gain.exponentialRampToValueAtTime(0.001, when + 0.16)
      src.connect(hp).connect(g).connect(this.musicBus)
      src.start(when)
      src.stop(when + 0.17)
    }

    const body = this.ctx.createOscillator()
    const bg = this.ctx.createGain()
    body.type = 'triangle'
    body.frequency.setValueAtTime(210, when)
    body.frequency.exponentialRampToValueAtTime(105, when + 0.07)
    bg.gain.setValueAtTime(0.26 * vel, when)
    bg.gain.exponentialRampToValueAtTime(0.001, when + 0.09)
    body.connect(bg).connect(this.musicBus)
    body.start(when)
    body.stop(when + 0.1)
  }

  private playHat(when: number, vel: number, dur: number): void {
    if (!this.ctx || !this.musicBus || !this.noiseBuffer) return
    const src = this.ctx.createBufferSource()
    src.buffer = this.noiseBuffer
    const hp = this.ctx.createBiquadFilter()
    hp.type = 'highpass'
    hp.frequency.value = 7200
    const g = this.ctx.createGain()
    g.gain.setValueAtTime(0.16 * vel, when)
    g.gain.exponentialRampToValueAtTime(0.001, when + dur)
    src.connect(hp).connect(g).connect(this.musicBus)
    src.start(when)
    src.stop(when + dur + 0.01)
  }

  private playCrash(when: number, vel: number): void {
    if (!this.ctx || !this.musicBus || !this.noiseBuffer) return
    const src = this.ctx.createBufferSource()
    src.buffer = this.noiseBuffer
    const bp = this.ctx.createBiquadFilter()
    bp.type = 'bandpass'
    bp.frequency.value = 5400
    bp.Q.value = 0.7
    const g = this.ctx.createGain()
    g.gain.setValueAtTime(0.26 * vel, when)
    g.gain.exponentialRampToValueAtTime(0.001, when + 0.85)
    src.connect(bp).connect(g).connect(this.musicBus)
    src.start(when)
    src.stop(when + 0.9)
  }

  private playBass(when: number, freq: number, dur: number, vel: number): void {
    if (!this.ctx || !this.musicBus) return
    const osc = this.ctx.createOscillator()
    const lp = this.ctx.createBiquadFilter()
    const g = this.ctx.createGain()
    osc.type = 'sawtooth'
    osc.frequency.setValueAtTime(freq, when)
    lp.type = 'lowpass'
    lp.frequency.setValueAtTime(420, when)
    lp.frequency.exponentialRampToValueAtTime(190, when + dur)

    g.gain.setValueAtTime(0.001, when)
    g.gain.linearRampToValueAtTime(0.28 * vel, when + 0.01)
    g.gain.exponentialRampToValueAtTime(0.001, when + dur + 0.03)
    osc.connect(lp).connect(g).connect(this.musicBus)
    osc.start(when)
    osc.stop(when + dur + 0.04)
  }

  private playCleanChord(when: number, freqs: number[], dur: number, vel: number): void {
    if (!this.ctx || !this.musicBus) return
    freqs.forEach((f, idx) => {
      if (!this.ctx || !this.musicBus) return
      const t = when + idx * 0.018 // ligero rasgueo
      const osc = this.ctx.createOscillator()
      const g = this.ctx.createGain()
      osc.type = 'triangle'
      osc.frequency.setValueAtTime(f, t)
      g.gain.setValueAtTime(0.001, t)
      g.gain.linearRampToValueAtTime((0.14 * vel) / Math.sqrt(freqs.length), t + 0.012)
      g.gain.exponentialRampToValueAtTime(0.001, t + dur)
      osc.connect(g).connect(this.musicBus)
      osc.start(t)
      osc.stop(t + dur + 0.02)
    })
  }

  private playRockChord(when: number, freqs: number[], dur: number, vel: number): void {
    if (!this.ctx || !this.musicBus) return
    const shaper = this.ctx.createWaveShaper()
    if (this.driveCurve) shaper.curve = this.driveCurve
    const cab = this.ctx.createBiquadFilter()
    cab.type = 'lowpass'
    cab.frequency.value = 2400
    const g = this.ctx.createGain()
    g.gain.setValueAtTime(0.001, when)
    g.gain.linearRampToValueAtTime(0.16 * vel, when + 0.01)
    g.gain.setValueAtTime(0.14 * vel, when + Math.max(0.02, dur * 0.7))
    g.gain.exponentialRampToValueAtTime(0.001, when + dur + 0.04)

    shaper.connect(cab).connect(g).connect(this.musicBus)

    freqs.forEach((f, idx) => {
      if (!this.ctx) return
      const osc = this.ctx.createOscillator()
      osc.type = 'sawtooth'
      osc.frequency.setValueAtTime(f, when)
      osc.detune.value = (idx - 1) * 6
      osc.connect(shaper)
      osc.start(when)
      osc.stop(when + dur + 0.05)
    })
  }

  private playLead(when: number, freq: number, dur: number, vel: number): void {
    if (!this.ctx || !this.musicBus) return
    const osc = this.ctx.createOscillator()
    const osc2 = this.ctx.createOscillator()
    const lp = this.ctx.createBiquadFilter()
    const g = this.ctx.createGain()

    osc.type = 'square'
    osc2.type = 'sawtooth'
    osc.frequency.setValueAtTime(freq, when)
    osc2.frequency.setValueAtTime(freq, when)
    osc2.detune.value = 7

    lp.type = 'lowpass'
    lp.frequency.setValueAtTime(3100, when)
    lp.frequency.exponentialRampToValueAtTime(1400, when + dur)

    g.gain.setValueAtTime(0.001, when)
    g.gain.linearRampToValueAtTime(0.15 * vel, when + 0.008)
    g.gain.exponentialRampToValueAtTime(0.001, when + dur + 0.03)

    osc.connect(lp)
    osc2.connect(lp)
    lp.connect(g).connect(this.musicBus)
    osc.start(when)
    osc2.start(when)
    osc.stop(when + dur + 0.04)
    osc2.stop(when + dur + 0.04)
  }

  /* ---------- Buffers auxiliares ---------- */

  private buildNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const len = Math.floor(ctx.sampleRate * 1.0)
    const buf = ctx.createBuffer(1, len, ctx.sampleRate)
    const data = buf.getChannelData(0)
    for (let i = 0; i < len; i++) {
      data[i] = Math.random() * 2 - 1
    }
    return buf
  }

  private buildDriveCurve(amount: number): Float32Array<ArrayBuffer> {
    const samples = 256
    const curve = new Float32Array(new ArrayBuffer(samples * 4))
    for (let i = 0; i < samples; i++) {
      const x = (i * 2) / samples - 1
      curve[i] = Math.tanh(x * amount)
    }
    return curve
  }
}

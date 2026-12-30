/**
 * Kessoku Jam — Reproductor de canciones reales (AudioBufferSourceNode) sincronizado
 * exactamente con AudioContext.currentTime. Soporta lead-in previo al segundo 0,
 * Pausa, Reanudar, Mute, Reintentar sin desfase y efectos de impacto ligeros.
 */

import { clearActiveSfx, triggerHitSfx, triggerTapSfx } from './hitSfx.ts'
import type { HitGrade } from './synthAudio.ts'

export class AudioPlayer {
  private ctx: AudioContext | null = null
  private masterGain: GainNode | null = null
  private trackGain: GainNode | null = null
  private sfxGain: GainNode | null = null
  private sourceNode: AudioBufferSourceNode | null = null
  private currentBuffer: AudioBuffer | null = null

  private muted = false
  private playing = false
  private paused = false

  // Reloj maestro: songTime = (ctx.currentTime - anchorCtxTime) + offsetAtAnchor
  private anchorCtxTime = 0
  private offsetAtAnchor = 0
  private pausedSongTime = 0
  private leadInSeconds = 1.5

  unlock(): AudioContext | null {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!AudioCtx) return null
      try {
        this.ctx = new AudioCtx()
      } catch {
        this.ctx = null
        return null
      }

      const limiter = this.ctx.createDynamicsCompressor()
      limiter.threshold.value = -8
      limiter.knee.value = 12
      limiter.ratio.value = 8
      limiter.attack.value = 0.002
      limiter.release.value = 0.12

      this.masterGain = this.ctx.createGain()
      this.masterGain.gain.value = this.muted ? 0 : 0.9

      this.trackGain = this.ctx.createGain()
      this.trackGain.gain.value = 0.82

      this.sfxGain = this.ctx.createGain()
      this.sfxGain.gain.value = 0.56 // Nítido pero equilibrado para no saturar la canción real

      this.trackGain.connect(limiter)
      this.sfxGain.connect(limiter)
      limiter.connect(this.masterGain)
      this.masterGain.connect(this.ctx.destination)
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume()
    }
    return this.ctx
  }

  /** Decodifica un archivo MP3 / WAV / OGG a AudioBuffer. */
  async decodeAudioData(arrayBuffer: ArrayBuffer): Promise<AudioBuffer> {
    const ctx = this.unlock()
    if (!ctx) throw new Error('Web Audio API no disponible en este navegador')
    // Clonar el buffer por si el navegador transfiere/desacopla el ArrayBuffer original
    const copy = arrayBuffer.slice(0)
    return await ctx.decodeAudioData(copy)
  }

  /**
   * Inicia la reproducción del AudioBuffer con un margen `leadIn` (por defecto 1.5 s)
   * para que las primeras notas de la canción caigan suavemente hacia la línea de acierto.
   */
  start(buffer: AudioBuffer, leadIn = 1.5): void {
    const ctx = this.unlock()
    this.stopSourceOnly()

    this.currentBuffer = buffer
    this.leadInSeconds = Math.max(0.4, leadIn)
    this.playing = true
    this.paused = false
    this.pausedSongTime = -this.leadInSeconds

    if (!ctx || !this.trackGain) return
    if (ctx.state === 'suspended') void ctx.resume()

    const startWhen = ctx.currentTime + this.leadInSeconds
    this.anchorCtxTime = startWhen
    this.offsetAtAnchor = 0

    this.spawnBufferSource(buffer, startWhen, 0)
  }

  pause(): void {
    if (!this.playing || this.paused) return
    this.pausedSongTime = this.getSongTime()
    this.paused = true
    this.stopSourceOnly()
  }

  resume(): void {
    if (!this.playing || !this.paused || !this.currentBuffer) return
    const ctx = this.unlock()
    if (!ctx || !this.trackGain) return
    if (ctx.state === 'suspended') void ctx.resume()

    this.paused = false
    const now = ctx.currentTime

    if (this.pausedSongTime < 0) {
      // Se pausó durante la cuenta previa antes de empezar el audio
      const remainingLeadIn = -this.pausedSongTime
      const startWhen = now + remainingLeadIn
      this.anchorCtxTime = startWhen
      this.offsetAtAnchor = 0
      this.spawnBufferSource(this.currentBuffer, startWhen, 0)
    } else if (this.pausedSongTime < this.currentBuffer.duration) {
      // Se pausó a mitad de la pista: retomar desde el offset exacto
      const scheduleMargin = 0.02
      const startWhen = now + scheduleMargin
      this.anchorCtxTime = startWhen
      this.offsetAtAnchor = this.pausedSongTime
      this.spawnBufferSource(this.currentBuffer, startWhen, this.pausedSongTime)
    } else {
      // Ya había terminado el buffer y solo quedaba la cola final
      this.anchorCtxTime = now
      this.offsetAtAnchor = this.pausedSongTime
    }
  }

  stop(): void {
    this.playing = false
    this.paused = false
    clearActiveSfx()
    this.stopSourceOnly()
  }

  /** Tiempo exacto de la pista en segundos (negativo durante el lead-in previo a 0.0 s). */
  getSongTime(): number {
    if (!this.playing) return 0
    if (this.paused) return this.pausedSongTime
    if (!this.ctx) return 0
    return (this.ctx.currentTime - this.anchorCtxTime) + this.offsetAtAnchor
  }

  isMuted(): boolean {
    return this.muted
  }

  setMuted(value: boolean): void {
    this.muted = value
    if (this.ctx && this.masterGain) {
      const now = this.ctx.currentTime
      this.masterGain.gain.cancelScheduledValues(now)
      this.masterGain.gain.setTargetAtTime(value ? 0 : 0.9, now, 0.015)
    }
  }

  toggleMute(): boolean {
    this.setMuted(!this.muted)
    return this.muted
  }

  playHitSfx(lane: number, grade: HitGrade): void {
    if (!this.ctx || !this.sfxGain || this.muted || this.ctx.state !== 'running') return
    triggerHitSfx(this.ctx, this.sfxGain, lane, grade, 0.95)
  }

  playTapSfx(lane: number): void {
    if (!this.ctx || !this.sfxGain || this.muted || this.ctx.state !== 'running') return
    triggerTapSfx(this.ctx, this.sfxGain, lane, 0.9)
  }

  private spawnBufferSource(buffer: AudioBuffer, when: number, offset: number): void {
    if (!this.ctx || !this.trackGain) return
    const src = this.ctx.createBufferSource()
    src.buffer = buffer
    src.connect(this.trackGain)
    src.onended = () => {
      src.onended = null
      try {
        src.disconnect()
      } catch {
        // ignore
      }
      if (this.sourceNode === src) this.sourceNode = null
    }
    src.start(when, Math.max(0, offset))
    this.sourceNode = src
  }

  private stopSourceOnly(): void {
    if (this.sourceNode) {
      try {
        this.sourceNode.stop()
      } catch {
        // ignore if not started or already stopped
      }
      try {
        this.sourceNode.disconnect()
      } catch {
        // ignore
      }
      this.sourceNode = null
    }
  }
}

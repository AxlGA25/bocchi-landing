/**
 * Kessoku Jam — Efectos de sonido (SFX) procedurales de cero latencia en Web Audio API.
 * Compartidos entre el sintetizador (SynthAudio) y el reproductor MP3/OGG (AudioPlayer):
 * - PERFECT: campanita/acorde cristalino brillante con ataque nítido (estilo osu! / Piano Tiles).
 * - GOOD: toque limpio, suave y discreto.
 * - MISS: golpe grave apagado y sutil (nunca estridente ni molesto).
 * - TAP: clic táctil ultraligero al pulsar una tecla en vacío.
 */

import type { HitGrade } from './synthAudio.ts'

const LANE_HIT_FREQS = [587.33, 659.25, 739.99, 880.0] // D5, E5, F#5, A5

export function triggerHitSfx(
  ctx: AudioContext,
  dest: AudioNode,
  lane: number,
  grade: HitGrade,
  gainScale = 1,
): void {
  const now = ctx.currentTime
  const base = LANE_HIT_FREQS[lane] ?? 659.25

  if (grade === 'PERFECT') {
    // 1. Ataque percusivo nítido (definición rítmica instantánea tipo hit-sound)
    const snap = ctx.createOscillator()
    const snapGain = ctx.createGain()
    snap.type = 'sine'
    snap.frequency.setValueAtTime(2800, now)
    snap.frequency.exponentialRampToValueAtTime(880, now + 0.018)
    snapGain.gain.setValueAtTime(0.14 * gainScale, now)
    snapGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.022)
    snap.connect(snapGain).connect(dest)
    snap.start(now)
    snap.stop(now + 0.025)

    // 2. Cuerpo de campanita cristalina (octava brillante del carril)
    const bell = ctx.createOscillator()
    const bellGain = ctx.createGain()
    bell.type = 'triangle'
    bell.frequency.setValueAtTime(base * 2, now)
    bellGain.gain.setValueAtTime(0.001, now)
    bellGain.gain.linearRampToValueAtTime(0.22 * gainScale, now + 0.0025)
    bellGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.16)
    bell.connect(bellGain).connect(dest)
    bell.start(now)
    bell.stop(now + 0.165)

    // 3. Armónico superior cristalino (quinta brillante = destello sonoro satisfactorio)
    const shimmer = ctx.createOscillator()
    const shimmerGain = ctx.createGain()
    shimmer.type = 'sine'
    shimmer.frequency.setValueAtTime(base * 3, now)
    shimmerGain.gain.setValueAtTime(0.001, now)
    shimmerGain.gain.linearRampToValueAtTime(0.115 * gainScale, now + 0.003)
    shimmerGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.125)
    shimmer.connect(shimmerGain).connect(dest)
    shimmer.start(now)
    shimmer.stop(now + 0.13)
    return
  }

  if (grade === 'GOOD') {
    // Toque suave, limpio y discreto (sin el brillo armónico de PERFECT)
    const osc = ctx.createOscillator()
    const g = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(base * 1.45, now)
    osc.frequency.exponentialRampToValueAtTime(base, now + 0.028)
    g.gain.setValueAtTime(0.001, now)
    g.gain.linearRampToValueAtTime(0.145 * gainScale, now + 0.003)
    g.gain.exponentialRampToValueAtTime(0.0008, now + 0.085)
    osc.connect(g).connect(dest)
    osc.start(now)
    osc.stop(now + 0.09)
    return
  }

  // MISS: sonido grave, apagado (filtro paso-bajo) y sutil para no resultar molesto
  const thud = ctx.createOscillator()
  const lp = ctx.createBiquadFilter()
  const g = ctx.createGain()
  thud.type = 'triangle'
  thud.frequency.setValueAtTime(138, now)
  thud.frequency.exponentialRampToValueAtTime(74, now + 0.09)
  lp.type = 'lowpass'
  lp.frequency.setValueAtTime(250, now)
  g.gain.setValueAtTime(0.001, now)
  g.gain.linearRampToValueAtTime(0.13 * gainScale, now + 0.004)
  g.gain.exponentialRampToValueAtTime(0.0008, now + 0.095)
  thud.connect(lp).connect(g).connect(dest)
  thud.start(now)
  thud.stop(now + 0.1)
}

export function triggerTapSfx(
  ctx: AudioContext,
  dest: AudioNode,
  lane: number,
  gainScale = 1,
): void {
  const now = ctx.currentTime
  const base = LANE_HIT_FREQS[lane] ?? 659.25
  const osc = ctx.createOscillator()
  const g = ctx.createGain()
  osc.type = 'sine'
  osc.frequency.setValueAtTime(base * 0.9, now)
  osc.frequency.exponentialRampToValueAtTime(base * 0.55, now + 0.02)
  g.gain.setValueAtTime(0.055 * gainScale, now)
  g.gain.exponentialRampToValueAtTime(0.0008, now + 0.024)
  osc.connect(g).connect(dest)
  osc.start(now)
  osc.stop(now + 0.026)
}

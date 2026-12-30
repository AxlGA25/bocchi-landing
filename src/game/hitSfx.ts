/**
 * Kessoku Jam — Efectos de sonido (SFX) procedurales ligeros en Web Audio API.
 * Optimizados para cero fugas de memoria/CPU en canciones largas y ráfagas rápidas:
 * - Polifonía máxima limitada (MAX_ACTIVE_SFX = 6 voces simultáneas).
 * - Desconexión estricta de todos los nodos (Oscillator, Filter, Gain) en `onended`.
 * - Menos nodos por golpe (2 osciladores compartiendo envolvente en PERFECT).
 */

import type { HitGrade } from './synthAudio.ts'

const LANE_HIT_FREQS = [587.33, 659.25, 739.99, 880.0] // D5, E5, F#5, A5
const MAX_ACTIVE_SFX = 6

interface ActiveVoice {
  disposed: boolean
  dispose: () => void
}

const activeVoices: ActiveVoice[] = []
const lastTapTime = [-1, -1, -1, -1]

function registerVoice(
  primarySource: AudioScheduledSourceNode,
  sources: AudioScheduledSourceNode[],
  nodes: AudioNode[],
): void {
  // Si se supera el límite de polifonía, cortar y desconectar la voz más antigua
  while (activeVoices.length >= MAX_ACTIVE_SFX) {
    const oldest = activeVoices.shift()
    oldest?.dispose()
  }

  const voice: ActiveVoice = {
    disposed: false,
    dispose: () => {
      if (voice.disposed) return
      voice.disposed = true
      const idx = activeVoices.indexOf(voice)
      if (idx !== -1) activeVoices.splice(idx, 1)

      for (let i = 0; i < sources.length; i++) {
        try {
          sources[i].onended = null
          sources[i].stop()
        } catch {
          // ya detenido
        }
        try {
          sources[i].disconnect()
        } catch {
          // ya desconectado
        }
      }
      for (let i = 0; i < nodes.length; i++) {
        try {
          nodes[i].disconnect()
        } catch {
          // ya desconectado
        }
      }
    },
  }

  activeVoices.push(voice)
  primarySource.onended = voice.dispose
}

export function clearActiveSfx(): void {
  while (activeVoices.length > 0) {
    activeVoices.pop()?.dispose()
  }
}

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
    // Campanita cristalina eficiente: fundamental + quinta brillante compartiendo un único GainNode
    const env = ctx.createGain()
    env.gain.setValueAtTime(0.001, now)
    env.gain.linearRampToValueAtTime(0.23 * gainScale, now + 0.0025)
    env.gain.exponentialRampToValueAtTime(0.0008, now + 0.145)
    env.connect(dest)

    const bell = ctx.createOscillator()
    bell.type = 'triangle'
    // Pequeño barrido inicial de 8 ms que aporta el ataque percusivo sin crear un 3er oscilador
    bell.frequency.setValueAtTime(base * 2.55, now)
    bell.frequency.exponentialRampToValueAtTime(base * 2, now + 0.01)
    bell.connect(env)

    const shimmer = ctx.createOscillator()
    const shimmerGain = ctx.createGain()
    shimmer.type = 'sine'
    shimmer.frequency.setValueAtTime(base * 3, now)
    shimmerGain.gain.value = 0.48
    shimmer.connect(shimmerGain).connect(env)

    bell.start(now)
    shimmer.start(now)
    shimmer.stop(now + 0.115)
    bell.stop(now + 0.15)

    registerVoice(bell, [bell, shimmer], [shimmerGain, env])
    return
  }

  if (grade === 'GOOD') {
    const osc = ctx.createOscillator()
    const g = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(base * 1.45, now)
    osc.frequency.exponentialRampToValueAtTime(base, now + 0.026)
    g.gain.setValueAtTime(0.001, now)
    g.gain.linearRampToValueAtTime(0.145 * gainScale, now + 0.003)
    g.gain.exponentialRampToValueAtTime(0.0008, now + 0.08)
    osc.connect(g).connect(dest)
    osc.start(now)
    osc.stop(now + 0.085)

    registerVoice(osc, [osc], [g])
    return
  }

  // MISS: golpe grave apagado y ligero
  const thud = ctx.createOscillator()
  const g = ctx.createGain()
  thud.type = 'sine'
  thud.frequency.setValueAtTime(132, now)
  thud.frequency.exponentialRampToValueAtTime(70, now + 0.085)
  g.gain.setValueAtTime(0.001, now)
  g.gain.linearRampToValueAtTime(0.125 * gainScale, now + 0.004)
  g.gain.exponentialRampToValueAtTime(0.0008, now + 0.09)
  thud.connect(g).connect(dest)
  thud.start(now)
  thud.stop(now + 0.095)

  registerVoice(thud, [thud], [g])
}

export function triggerTapSfx(
  ctx: AudioContext,
  dest: AudioNode,
  lane: number,
  gainScale = 1,
): void {
  const now = ctx.currentTime
  if (lane >= 0 && lane < 4) {
    if (now - lastTapTime[lane] < 0.022) return
    lastTapTime[lane] = now
  }

  const base = LANE_HIT_FREQS[lane] ?? 659.25
  const osc = ctx.createOscillator()
  const g = ctx.createGain()
  osc.type = 'sine'
  osc.frequency.setValueAtTime(base * 0.88, now)
  osc.frequency.exponentialRampToValueAtTime(base * 0.55, now + 0.018)
  g.gain.setValueAtTime(0.05 * gainScale, now)
  g.gain.exponentialRampToValueAtTime(0.0008, now + 0.022)
  osc.connect(g).connect(dest)
  osc.start(now)
  osc.stop(now + 0.024)

  registerVoice(osc, [osc], [g])
}

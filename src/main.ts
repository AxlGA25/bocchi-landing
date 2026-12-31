import './style.css'
import { initChat, type Emotion } from './chat.ts'
import { initKessokuJam } from './game/kessokuModal.ts'
import type { Live2DController } from './live2d.ts'

const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)').matches

/* ---------- Reveal on scroll ---------- */
function initReveal(): void {
  const els = document.querySelectorAll<HTMLElement>('.reveal')
  if (!('IntersectionObserver' in window)) {
    els.forEach((el) => el.classList.add('is-in'))
    return
  }
  const io = new IntersectionObserver(
    (entries) => {
      entries.forEach((e) => {
        if (e.isIntersecting) {
          e.target.classList.add('is-in')
          io.unobserve(e.target)
        }
      })
    },
    { threshold: 0.12, rootMargin: '0px 0px -40px 0px' },
  )
  els.forEach((el, i) => {
    el.style.transitionDelay = `${(i % 3) * 70}ms`
    io.observe(el)
  })
}

/* ---------- Spotlight en tarjetas ---------- */
function initCardSpotlight(): void {
  if (!finePointer) return
  document.querySelectorAll<HTMLElement>('.card').forEach((card) => {
    card.addEventListener('pointermove', (e) => {
      const r = card.getBoundingClientRect()
      card.style.setProperty('--mx', `${e.clientX - r.left}px`)
      card.style.setProperty('--my', `${e.clientY - r.top}px`)
    })
  })
}

/* ---------- Parallax sutil del avatar + ojos Live2D siguen el cursor ---------- */
function initPointerFollow(): void {
  if (!finePointer || reduced) return
  const img = document.querySelector<HTMLImageElement>('.avatar__img')
  const eyes = document.querySelectorAll<HTMLElement>('.motions__eyes i')
  let raf = 0
  window.addEventListener('pointermove', (e) => {
    cancelAnimationFrame(raf)
    raf = requestAnimationFrame(() => {
      const nx = e.clientX / window.innerWidth - 0.5
      const ny = e.clientY / window.innerHeight - 0.5
      img?.style.setProperty('--px', `${nx * -14}px`)
      img?.style.setProperty('--py', `${ny * -10}px`)
      eyes.forEach((eye) => {
        eye.style.setProperty('--ex', `${nx * 10}px`)
        eye.style.setProperty('--ey', `${ny * 8}px`)
      })
    })
  }, { passive: true })
}

/* ---------- Tarjeta de voz: waveform + presets ---------- */
const PRESETS: Record<string, { mix: string; amp: number; speed: number }> = {
  juvenil: { mix: 'blend → ef_dora:0.55 + jf_alpha:0.45', amp: 0.75, speed: 1.0 },
  dulce: { mix: 'blend → ef_dora:0.50 + af_bella:0.50', amp: 0.55, speed: 1.4 },
  anime: { mix: 'blend → ef_dora:0.45 + jf_gongitsune:0.55', amp: 0.95, speed: 0.75 },
  seria: { mix: 'blend → ef_dora', amp: 0.45, speed: 1.7 },
}

function initVoice(): void {
  const card = document.querySelector<HTMLElement>('#card-voice')
  const wave = document.querySelector<HTMLElement>('#voice-wave')
  const mix = document.querySelector<HTMLElement>('#voice-mix')
  if (!card || !wave || !mix) return

  const count = window.innerWidth < 640 ? 36 : 56
  const bars: HTMLSpanElement[] = []
  for (let i = 0; i < count; i++) {
    const s = document.createElement('span')
    bars.push(s)
    wave.appendChild(s)
  }

  const apply = (key: string) => {
    const p = PRESETS[key]
    if (!p) return
    card.dataset.preset = key
    mix.textContent = p.mix
    bars.forEach((b, i) => {
      const env = Math.sin((i / (count - 1)) * Math.PI) // envolvente
      const h = Math.max(0.12, env * p.amp * (0.55 + Math.random() * 0.45))
      b.style.setProperty('--h', h.toFixed(2))
      b.style.setProperty('--d', `${(p.speed * (0.6 + Math.random() * 0.8)).toFixed(2)}s`)
      b.style.setProperty('--delay', `${(-Math.random() * 2).toFixed(2)}s`)
    })
  }

  card.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      card.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((b) => {
        const on = b === btn
        b.classList.toggle('is-active', on)
        b.setAttribute('aria-checked', String(on))
      })
      apply(btn.dataset.preset ?? 'juvenil')
    })
  })
  apply('juvenil')
}

/* ---------- Tarjeta Live2D: ciclo de animaciones ---------- */
function initMotions(): void {
  const items = Array.from(document.querySelectorAll<HTMLLIElement>('#motion-list li'))
  if (!items.length) return
  let i = 0
  items[0].classList.add('is-on')
  if (reduced) return
  window.setInterval(() => {
    if (document.documentElement.classList.contains('is-game-open')) return
    items[i].classList.remove('is-on')
    i = (i + 1) % items.length
    items[i].classList.add('is-on')
  }, 1400)
}

/* ---------- Tarjeta wake word: medidor RMS simulado ---------- */
function initRms(): void {
  const wrap = document.querySelector<HTMLElement>('#rms-bars')
  if (!wrap) return
  const n = 28
  const bars = Array.from({ length: n }, () => {
    const s = document.createElement('span')
    wrap.appendChild(s)
    return s
  })
  const THRESHOLD = 0.45
  let t = 0
  const tick = () => {
    if (document.documentElement.classList.contains('is-game-open')) return
    t += 1
    // cada ~4 s simula decir "Oye, Bocchi" (pico por encima del umbral)
    const speaking = t % 22 > 15
    bars.forEach((b, i) => {
      const noise = 0.08 + Math.random() * 0.22
      const voice = speaking ? Math.sin((i / n) * Math.PI) * (0.55 + Math.random() * 0.4) : 0
      const v = Math.min(1, Math.max(noise, voice))
      b.style.height = `${(v * 100).toFixed(0)}%`
      b.classList.toggle('is-hot', v > THRESHOLD)
    })
  }
  tick()
  if (!reduced) window.setInterval(tick, 180)
}

/* ---------- Hero: emoción sincronizada con el chat ---------- */
function syncHeroEmotion(): (e: string) => void {
  const el = document.querySelector<HTMLElement>('[data-hero-emotion]')
  return (e: string) => {
    if (!el) return
    el.style.opacity = '0'
    window.setTimeout(() => {
      el.textContent = e
      el.style.opacity = '1'
    }, 200)
  }
}

/* ---------- Init ---------- */
document.documentElement.classList.remove('no-js')
const year = document.querySelector('#year')
if (year) year.textContent = String(new Date().getFullYear())

initReveal()
initCardSpotlight()
initPointerFollow()
initVoice()
initMotions()
initRms()

const setHeroEmotion = syncHeroEmotion()
let live2d: Live2DController | null = null

initChat((emotion: Emotion) => {
  setHeroEmotion(emotion)
  live2d?.playEmotion(emotion)
})

void import('./live2d.ts')
  .then(({ initLive2D }) =>
    initLive2D((motion) => {
      setHeroEmotion(motion)
    }),
  )
  .then((ctrl) => {
    live2d = ctrl
  })
  .catch(() => {
    // Mantiene el fallback bocchi.webp si falla la carga diferida
  })

initKessokuJam()

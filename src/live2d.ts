/**
 * Bocchi CORE — Avatar interactivo Live2D Cubism 4 en el Hero.
 * - Usa pixi.js (v6) + pixi-live2d-display/cubism4 con rutas relativas (./live2d/Bocchi.model3.json).
 * - Tracking suave del cursor en PC y toque en celular.
 * - Reacción al clic/toque sobre Bocchi y sincronización con emociones del mini-chat.
 * - Pausa automática del ticker cuando el Hero sale del viewport o se abre Kessoku Jam.
 * - Fallback elegante a bocchi.webp si no hay WebGL o falla la carga.
 */

import * as PIXI from 'pixi.js'
import { Live2DModel, MotionPriority } from 'pixi-live2d-display/cubism4'
import type { Emotion } from './chat.ts'

export const LIVE2D_MODEL_URL = './live2d/Bocchi.model3.json'

export const LIVE2D_MOTIONS = [
  'Idle_Base_01',
  'Greeting_Shy',
  'Happy_Reaction',
  'Angry_Reaction',
  'Confused_Reaction',
  'Nervous_Loop',
  'Sad_Loop',
  'Surprise_Reaction',
  'Thinking_Loop',
] as const

export type Live2DMotion = (typeof LIVE2D_MOTIONS)[number]

const EMOTION_TO_MOTION: Record<Emotion, Live2DMotion> = {
  Idle: 'Idle_Base_01',
  Greeting_Shy: 'Greeting_Shy',
  Thinking_Loop: 'Thinking_Loop',
  Happy_Reaction: 'Happy_Reaction',
  Nervous: 'Nervous_Loop',
}

const TAP_REACTIONS: Live2DMotion[] = [
  'Surprise_Reaction',
  'Greeting_Shy',
  'Happy_Reaction',
  'Confused_Reaction',
  'Angry_Reaction',
]

export interface Live2DController {
  playEmotion: (emotion: Emotion) => void
  playMotion: (motion: Live2DMotion) => void
  setPaused: (paused: boolean) => void
  destroy: () => void
}

function hasWebGL(): boolean {
  try {
    const test = document.createElement('canvas')
    return Boolean(
      window.WebGLRenderingContext &&
        (test.getContext('webgl2') || test.getContext('webgl') || test.getContext('experimental-webgl')),
    )
  } catch {
    return false
  }
}

const LOCAL_CUBISM_CORE_URL = './live2d/live2dcubismcore.min.js'
const CDN_CUBISM_CORE_URL = 'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js'

function hasCubismCore(): boolean {
  return Boolean((window as unknown as { Live2DCubismCore?: unknown }).Live2DCubismCore)
}

function loadScript(src: string): Promise<boolean> {
  return new Promise((resolve) => {
    const script = document.createElement('script')
    script.src = src
    script.async = true
    script.onload = () => resolve(hasCubismCore())
    script.onerror = () => resolve(false)
    document.head.appendChild(script)
  })
}

async function ensureCubismCore(): Promise<boolean> {
  if (hasCubismCore()) return true
  try {
    const head = await fetch(LOCAL_CUBISM_CORE_URL, { method: 'HEAD' })
    const ct = head.headers.get('content-type') ?? ''
    if (head.ok && /javascript|ecmascript/i.test(ct)) {
      if (await loadScript(LOCAL_CUBISM_CORE_URL)) return true
    }
  } catch {
    // Fallback al CDN oficial si no existe el archivo local
  }
  return loadScript(CDN_CUBISM_CORE_URL)
}

interface CubismCoreModelLike {
  renderOrders?: Int32Array
  drawables?: {
    renderOrders?: Int32Array
  }
}

interface CubismCoreGlobal {
  Model?: {
    fromMoc: (moc: unknown) => CubismCoreModelLike | null
    __bocchiPatched?: boolean
  }
}

/**
 * Compatibilidad con Cubism Core 6.x (SDK 5.3+):
 * Core 6 movió `model.drawables.renderOrders` a `model.renderOrders`.
 * Este shim expone `drawables.renderOrders` para que pixi-live2d-display/cubism4
 * dibuje modelos moc3 v6 sin errores.
 */
function patchCubismCore6Compat(): void {
  const core = (window as unknown as { Live2DCubismCore?: CubismCoreGlobal }).Live2DCubismCore
  if (!core?.Model || core.Model.__bocchiPatched) return
  const origFromMoc = core.Model.fromMoc.bind(core.Model)
  core.Model.fromMoc = (moc: unknown) => {
    const model = origFromMoc(moc)
    if (model && model.drawables && !model.drawables.renderOrders && model.renderOrders) {
      Object.defineProperty(model.drawables, 'renderOrders', {
        configurable: true,
        get: () => model.renderOrders,
      })
    }
    return model
  }
  core.Model.__bocchiPatched = true
}

export async function initLive2D(
  onMotionTrigger?: (motion: Live2DMotion) => void,
): Promise<Live2DController | null> {
  const container = document.querySelector<HTMLElement>('#avatar')
  if (!container) return null
  if (!hasWebGL()) return null
  if (!(await ensureCubismCore())) return null

  patchCubismCore6Compat()
  Live2DModel.registerTicker(PIXI.Ticker)

  const canvas = document.createElement('canvas')
  canvas.className = 'avatar__live2d'
  canvas.id = 'bocchi-live2d'
  canvas.setAttribute('aria-label', 'Modelo Live2D interactivo de Bocchi')

  const isMobile =
    window.innerWidth < 768 || window.matchMedia('(pointer: coarse)').matches
  const resolution = Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2)

  let app: PIXI.Application | null = null
  try {
    app = new PIXI.Application({
      view: canvas,
      width: Math.max(240, Math.round(container.clientWidth || 360)),
      height: Math.max(320, Math.round(container.clientHeight || 480)),
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution,
      powerPreference: 'default',
    })
  } catch {
    return null
  }

  let model: Live2DModel
  try {
    model = await Live2DModel.from(LIVE2D_MODEL_URL, {
      autoInteract: false,
      autoUpdate: true,
    })
  } catch {
    app.destroy(false)
    return null
  }

  // Insertar el canvas antes de los chips flotantes para que los badges queden por encima
  const firstChip = container.querySelector('.avatar__chip')
  if (firstChip) {
    container.insertBefore(canvas, firstChip)
  } else {
    container.appendChild(canvas)
  }

  model.anchor.set(0.5, 0.5)
  app.stage.addChild(model as unknown as PIXI.DisplayObject)

  const fitModel = () => {
    if (!app) return
    const w = Math.max(220, Math.round(container.clientWidth))
    const h = Math.max(280, Math.round(container.clientHeight))
    app.renderer.resize(w, h)

    const origW = model.internalModel?.originalWidth || model.width / (model.scale.x || 1) || 1000
    const origH = model.internalModel?.originalHeight || model.height / (model.scale.y || 1) || 1000
    const scale = Math.min((w * 0.98) / origW, (h * 0.98) / origH)
    model.scale.set(scale)
    model.position.set(w * 0.5, h * 0.52)
  }

  fitModel()

  const ro =
    'ResizeObserver' in window
      ? new ResizeObserver(() => fitModel())
      : null
  ro?.observe(container)
  window.addEventListener('resize', fitModel)

  // Tracking suave del cursor en PC y toque en celular
  let focusRaf = 0
  let pendingX = 0
  let pendingY = 0
  let tickerRunning = true

  const applyFocus = (clientX: number, clientY: number) => {
    if (!tickerRunning) return
    pendingX = clientX
    pendingY = clientY
    if (focusRaf) return
    focusRaf = requestAnimationFrame(() => {
      focusRaf = 0
      const rect = canvas.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      model.focus(pendingX - rect.left, pendingY - rect.top)
    })
  }

  const onPointerMove = (e: PointerEvent) => {
    applyFocus(e.clientX, e.clientY)
  }
  const onPointerLeave = () => {
    const rect = canvas.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      model.focus(rect.width * 0.5, rect.height * 0.42)
    }
  }
  const onTouchMove = (e: TouchEvent) => {
    const t = e.touches[0]
    if (t) applyFocus(t.clientX, t.clientY)
  }

  window.addEventListener('pointermove', onPointerMove, { passive: true })
  document.addEventListener('pointerleave', onPointerLeave, { passive: true })
  canvas.addEventListener('touchmove', onTouchMove, { passive: true })

  // Reproducción de animaciones
  let lastTapMotion: Live2DMotion | null = null
  const playMotion = (motion: Live2DMotion) => {
    try {
      void model.motion(motion, 0, MotionPriority.FORCE)
      onMotionTrigger?.(motion)
    } catch {
      // ignore if motion group missing
    }
  }

  const playEmotion = (emotion: Emotion) => {
    const target = EMOTION_TO_MOTION[emotion] ?? 'Idle_Base_01'
    playMotion(target)
  }

  // Interacción al clic / toque sobre Bocchi
  const onCanvasClick = () => {
    const pool = TAP_REACTIONS.filter((m) => m !== lastTapMotion)
    const next = pool[Math.floor(Math.random() * pool.length)] ?? 'Surprise_Reaction'
    lastTapMotion = next
    playMotion(next)
  }
  canvas.addEventListener('click', onCanvasClick)

  // Pausa automática del ticker (viewport + Kessoku Jam + pestaña oculta)
  let heroInView = true
  let manualPause = false
  let gameOpen = document.documentElement.classList.contains('is-game-open')

  const syncTicker = () => {
    if (!app) return
    const shouldRun = heroInView && !gameOpen && !manualPause && !document.hidden
    if (shouldRun === tickerRunning) return
    tickerRunning = shouldRun
    if (shouldRun) {
      app.ticker.start()
    } else {
      app.ticker.stop()
    }
  }

  const io =
    'IntersectionObserver' in window
      ? new IntersectionObserver(
          (entries) => {
            const entry = entries[0]
            if (!entry) return
            heroInView = entry.isIntersecting
            syncTicker()
          },
          { threshold: 0.05 },
        )
      : null
  io?.observe(container)

  const mo = new MutationObserver(() => {
    gameOpen = document.documentElement.classList.contains('is-game-open')
    syncTicker()
  })
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })

  const onVisChange = () => syncTicker()
  document.addEventListener('visibilitychange', onVisChange)

  // Mostrar Live2D suavemente sobre bocchi.webp tras el primer render
  requestAnimationFrame(() => {
    container.classList.add('is-live2d-ready')
    playMotion('Idle_Base_01')
  })

  return {
    playEmotion,
    playMotion,
    setPaused: (paused: boolean) => {
      manualPause = paused
      syncTicker()
    },
    destroy: () => {
      cancelAnimationFrame(focusRaf)
      ro?.disconnect()
      io?.disconnect()
      mo.disconnect()
      window.removeEventListener('resize', fitModel)
      window.removeEventListener('pointermove', onPointerMove)
      document.removeEventListener('pointerleave', onPointerLeave)
      canvas.removeEventListener('touchmove', onTouchMove)
      canvas.removeEventListener('click', onCanvasClick)
      document.removeEventListener('visibilitychange', onVisChange)
      app?.destroy(true)
      app = null
      container.classList.remove('is-live2d-ready')
    },
  }
}

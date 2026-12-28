/**
 * Kessoku Jam — Integración UI: tarjeta en la landing, modal 100dvh con bloqueo de scroll,
 * controles de teclado (D, F, J, K activos SOLO con el modal abierto) y multitouch sin lag.
 */

import { DIFFICULTIES, type Difficulty } from './charts.ts'
import {
  getHighScore,
  LANE_KEYS,
  RhythmGame,
  type BocchiMood,
  type GameResult,
  type GameSnapshot,
} from './rhythmGame.ts'
import { SynthAudio } from './synthAudio.ts'

const KEY_TO_LANE: Record<string, number> = {
  d: 0,
  D: 0,
  KeyD: 0,
  f: 1,
  F: 1,
  KeyF: 1,
  j: 2,
  J: 2,
  KeyJ: 2,
  k: 3,
  K: 3,
  KeyK: 3,
}

const MOOD_COPY: Record<BocchiMood, { badge: string; detail: string }> = {
  shy: {
    badge: 'Nervous_Stage',
    detail: 'Temblando en escena (˶˃⤙˂˶)',
  },
  guitarhero: {
    badge: 'Modo Guitarhero',
    detail: '¡Racha 15+! Solo encendido',
  },
  glitch: {
    badge: 'Glitch_Melted',
    detail: '¡Derretida! Recupera el ritmo',
  },
}

const RANK_CAPTION: Record<string, string> = {
  S: '¡Digna de Guitarhero! Starry entero quedó en silencio.',
  A: '¡Gran ensayo! Nijika te invitó un refresco al terminar.',
  B: 'Sobreviviste sin meterte en la caja de mango. ¡Buen intento!',
  C: 'Bocchi se convirtió en polvo cibernético… ¿otra toma?',
}

export function initKessokuJam(): void {
  // Elementos de la sección en la landing
  const section = document.querySelector<HTMLElement>('#kessoku')
  const diffBtns = document.querySelectorAll<HTMLButtonElement>('[data-kessoku-diff]')
  const subtitleEl = document.querySelector<HTMLElement>('#kessoku-diff-sub')
  const bpmEl = document.querySelector<HTMLElement>('#kessoku-diff-bpm')
  const recordEl = document.querySelector<HTMLElement>('#kessoku-best-score')
  const playBtn = document.querySelector<HTMLButtonElement>('#kessoku-play')

  // Elementos del modal fullscreen
  const modal = document.querySelector<HTMLElement>('#kessoku-modal')
  const canvas = document.querySelector<HTMLCanvasElement>('#kessoku-canvas')
  const padsWrap = document.querySelector<HTMLElement>('#kessoku-pads')
  const padBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('.kpad'))

  // HUD
  const moodChip = document.querySelector<HTMLElement>('#kessoku-mood')
  const moodBadge = document.querySelector<HTMLElement>('#kessoku-mood-badge')
  const moodDetail = document.querySelector<HTMLElement>('#kessoku-mood-detail')
  const scoreEl = document.querySelector<HTMLElement>('#kessoku-score')
  const comboEl = document.querySelector<HTMLElement>('#kessoku-combo')
  const accEl = document.querySelector<HTMLElement>('#kessoku-acc')
  const progressEl = document.querySelector<HTMLElement>('#kessoku-progress-bar')

  // Controles superiores del modal
  const muteBtn = document.querySelector<HTMLButtonElement>('#kessoku-mute')
  const pauseBtn = document.querySelector<HTMLButtonElement>('#kessoku-pause')
  const closeBtn = document.querySelector<HTMLButtonElement>('#kessoku-close')

  // Overlays internos (Pausa y Resultados)
  const pauseScreen = document.querySelector<HTMLElement>('#kessoku-pause-screen')
  const resumeBtn = document.querySelector<HTMLButtonElement>('#kessoku-resume')
  const restartPauseBtn = document.querySelector<HTMLButtonElement>('#kessoku-restart-pause')
  const exitPauseBtn = document.querySelector<HTMLButtonElement>('#kessoku-exit-pause')

  const resultScreen = document.querySelector<HTMLElement>('#kessoku-results')
  const resRank = document.querySelector<HTMLElement>('#kessoku-res-rank')
  const resCaption = document.querySelector<HTMLElement>('#kessoku-res-caption')
  const resScore = document.querySelector<HTMLElement>('#kessoku-res-score')
  const resAcc = document.querySelector<HTMLElement>('#kessoku-res-acc')
  const resCombo = document.querySelector<HTMLElement>('#kessoku-res-combo')
  const resBest = document.querySelector<HTMLElement>('#kessoku-res-best')
  const resNewBadge = document.querySelector<HTMLElement>('#kessoku-res-new')
  const resBreakdown = document.querySelector<HTMLElement>('#kessoku-res-breakdown')
  const retryBtn = document.querySelector<HTMLButtonElement>('#kessoku-retry')
  const backBtn = document.querySelector<HTMLButtonElement>('#kessoku-back')

  if (!section || !modal || !canvas || !padsWrap || !playBtn) return

  let selectedDiff: Difficulty = 'normal'
  let modalOpen = false
  let currentMood: BocchiMood = 'shy'

  const audio = new SynthAudio()
  const game = new RhythmGame(canvas, audio, {
    onHudUpdate: (snap) => updateHud(snap),
    onFinish: (res) => showResults(res),
  })

  /* ---------- Actualizar tarjeta de la landing ---------- */
  const refreshLandingCard = () => {
    const info = DIFFICULTIES[selectedDiff]
    const hi = getHighScore(selectedDiff)
    diffBtns.forEach((btn) => {
      const active = btn.dataset.kessokuDiff === selectedDiff
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-checked', String(active))
    })
    if (subtitleEl) subtitleEl.textContent = info.subtitle
    if (bpmEl) bpmEl.textContent = `${info.bpm} BPM · ~52 s`
    if (recordEl) recordEl.textContent = hi.toLocaleString('es-MX')

    // Actualizar también los récords individuales en cada tarjeta de dificultad si existen
    diffBtns.forEach((btn) => {
      const d = btn.dataset.kessokuDiff as Difficulty | undefined
      const sub = btn.querySelector<HTMLElement>('[data-diff-hi]')
      if (d && sub) {
        const score = getHighScore(d)
        sub.textContent = score > 0 ? `Récord: ${score.toLocaleString('es-MX')}` : 'Sin récord'
      }
    })
  }

  diffBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const d = btn.dataset.kessokuDiff as Difficulty | undefined
      if (!d) return
      selectedDiff = d
      refreshLandingCard()
    })
  })

  /* ---------- HUD en vivo ---------- */
  const updateHud = (snap: GameSnapshot) => {
    if (scoreEl) scoreEl.textContent = snap.score.toLocaleString('es-MX')
    if (comboEl) comboEl.textContent = String(snap.combo)
    if (accEl) accEl.textContent = `${snap.accuracy.toFixed(1)}%`
    if (progressEl) progressEl.style.transform = `scaleX(${snap.progress.toFixed(4)})`

    if (snap.mood !== currentMood || (moodChip && moodChip.dataset.mood !== snap.mood)) {
      currentMood = snap.mood
      const copy = MOOD_COPY[snap.mood]
      if (moodChip) moodChip.dataset.mood = snap.mood
      if (moodBadge) moodBadge.textContent = copy.badge
      if (moodDetail) moodDetail.textContent = copy.detail
    }
  }

  const setPadVisual = (lane: number, active: boolean) => {
    const pad = padBtns[lane]
    if (pad) pad.classList.toggle('is-pressed', active)
  }

  const clearAllPads = () => {
    for (let l = 0; l < 4; l++) {
      game.releaseLane(l)
      setPadVisual(l, false)
    }
  }

  /* ---------- Teclado (SOLO activo cuando el modal está abierto) ---------- */
  const onKeyDown = (e: KeyboardEvent) => {
    if (!modalOpen) return
    if (e.key === 'Escape') {
      e.preventDefault()
      if (resultScreen && !resultScreen.hidden) {
        closeModal()
      } else if (game.isPaused()) {
        resumeGame()
      } else if (game.isRunning()) {
        pauseGame()
      } else {
        closeModal()
      }
      return
    }

    const lane = KEY_TO_LANE[e.code] ?? KEY_TO_LANE[e.key]
    if (lane === undefined) return
    e.preventDefault()
    if (e.repeat) return
    if (!game.isRunning() || game.isPaused()) return

    setPadVisual(lane, true)
    game.pressLane(lane)
  }

  const onKeyUp = (e: KeyboardEvent) => {
    if (!modalOpen) return
    const lane = KEY_TO_LANE[e.code] ?? KEY_TO_LANE[e.key]
    if (lane === undefined) return
    setPadVisual(lane, false)
    game.releaseLane(lane)
  }

  /* ---------- Multitouch + Puntero en botones inferiores y Canvas ---------- */
  const activeTouches = new Map<number, number>() // Touch.identifier -> lane
  const activePointers = new Map<number, number>() // PointerEvent.pointerId -> lane
  let lastTouchStamp = -1000

  const laneFromTarget = (target: EventTarget | null, clientX: number): number => {
    if (target instanceof Element) {
      const btn = target.closest<HTMLElement>('[data-lane]')
      if (btn && btn.dataset.lane !== undefined) {
        return Number.parseInt(btn.dataset.lane, 10)
      }
    }
    const rect = padsWrap.getBoundingClientRect()
    if (rect.width <= 0) return -1
    const rel = (clientX - rect.left) / rect.width
    return Math.max(0, Math.min(3, Math.floor(rel * 4)))
  }

  const releaseTrackedLanes = () => {
    const heldLanes = new Set<number>([...activeTouches.values(), ...activePointers.values()])
    for (let l = 0; l < 4; l++) {
      if (!heldLanes.has(l)) {
        setPadVisual(l, false)
        game.releaseLane(l)
      }
    }
  }

  // Soporte TouchEvent nativo para multitouch instantáneo (acordes de 2+ dedos en iOS/Android)
  const handleTouchStart = (e: TouchEvent, onCanvas: boolean) => {
    if (!modalOpen || !game.isRunning() || game.isPaused()) return
    e.preventDefault()
    lastTouchStamp = performance.now()
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]
      const lane = onCanvas ? game.pressAtCanvasX(t.clientX) : laneFromTarget(t.target, t.clientX)
      if (lane >= 0 && lane <= 3) {
        activeTouches.set(t.identifier, lane)
        setPadVisual(lane, true)
        if (!onCanvas) game.pressLane(lane)
      }
    }
  }

  const handleTouchEnd = (e: TouchEvent) => {
    if (!modalOpen) return
    lastTouchStamp = performance.now()
    for (let i = 0; i < e.changedTouches.length; i++) {
      activeTouches.delete(e.changedTouches[i].identifier)
    }
    releaseTrackedLanes()
  }

  padsWrap.addEventListener('touchstart', (e) => handleTouchStart(e, false), { passive: false })
  padsWrap.addEventListener('touchend', handleTouchEnd, { passive: true })
  padsWrap.addEventListener('touchcancel', handleTouchEnd, { passive: true })

  canvas.addEventListener('touchstart', (e) => handleTouchStart(e, true), { passive: false })
  canvas.addEventListener('touchend', handleTouchEnd, { passive: true })
  canvas.addEventListener('touchcancel', handleTouchEnd, { passive: true })

  // Soporte PointerEvent para mouse / lápiz / pantallas táctiles híbridas
  padsWrap.addEventListener('pointerdown', (e) => {
    if (!modalOpen || !game.isRunning() || game.isPaused()) return
    if (e.pointerType === 'touch' && performance.now() - lastTouchStamp < 300) return
    e.preventDefault()
    const lane = laneFromTarget(e.target, e.clientX)
    if (lane >= 0 && lane <= 3) {
      activePointers.set(e.pointerId, lane)
      setPadVisual(lane, true)
      game.pressLane(lane)
    }
  })

  canvas.addEventListener('pointerdown', (e) => {
    if (!modalOpen || !game.isRunning() || game.isPaused()) return
    if (e.pointerType === 'touch' && performance.now() - lastTouchStamp < 300) return
    e.preventDefault()
    const lane = game.pressAtCanvasX(e.clientX)
    if (lane >= 0 && lane <= 3) {
      activePointers.set(e.pointerId, lane)
      setPadVisual(lane, true)
    }
  })

  const onPointerEnd = (e: PointerEvent) => {
    if (!activePointers.has(e.pointerId)) return
    activePointers.delete(e.pointerId)
    releaseTrackedLanes()
  }
  window.addEventListener('pointerup', onPointerEnd)
  window.addEventListener('pointercancel', onPointerEnd)

  /* ---------- Ciclo de vida del Modal ---------- */
  const startRun = (diff: Difficulty) => {
    if (pauseScreen) pauseScreen.hidden = true
    if (resultScreen) resultScreen.hidden = true
    activeTouches.clear()
    activePointers.clear()
    clearAllPads()

    currentMood = 'shy'
    if (moodChip) moodChip.dataset.mood = 'shy'
    if (moodBadge) moodBadge.textContent = MOOD_COPY.shy.badge
    if (moodDetail) moodDetail.textContent = MOOD_COPY.shy.detail

    // Medir tras pintar el modal
    requestAnimationFrame(() => {
      game.resize()
      game.start(diff)
    })
  }

  const openModal = (diff: Difficulty = selectedDiff) => {
    selectedDiff = diff
    refreshLandingCard()

    // Desbloquear Web Audio dentro del gesto directo del usuario
    audio.unlock()

    modalOpen = true
    modal.hidden = false
    modal.setAttribute('aria-hidden', 'false')
    document.documentElement.classList.add('is-game-open')
    document.body.classList.add('is-game-open')

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)

    startRun(diff)
  }

  const closeModal = () => {
    if (!modalOpen) return
    modalOpen = false
    game.stop()
    activeTouches.clear()
    activePointers.clear()
    clearAllPads()

    window.removeEventListener('keydown', onKeyDown)
    window.removeEventListener('keyup', onKeyUp)

    modal.hidden = true
    modal.setAttribute('aria-hidden', 'true')
    if (pauseScreen) pauseScreen.hidden = true
    if (resultScreen) resultScreen.hidden = true
    document.documentElement.classList.remove('is-game-open')
    document.body.classList.remove('is-game-open')

    refreshLandingCard()
  }

  const pauseGame = () => {
    if (!game.isRunning() || game.isPaused()) return
    game.pause()
    clearAllPads()
    if (pauseScreen) pauseScreen.hidden = false
  }

  const resumeGame = () => {
    if (!game.isRunning() || !game.isPaused()) return
    if (pauseScreen) pauseScreen.hidden = true
    game.resume()
  }

  const showResults = (res: GameResult) => {
    clearAllPads()
    refreshLandingCard()
    if (!resultScreen) return

    if (resRank) {
      resRank.textContent = res.rank
      resRank.dataset.rank = res.rank
    }
    if (resCaption) resCaption.textContent = RANK_CAPTION[res.rank] ?? ''
    if (resScore) resScore.textContent = res.score.toLocaleString('es-MX')
    if (resAcc) resAcc.textContent = `${res.accuracy.toFixed(1)}%`
    if (resCombo) resCombo.textContent = String(res.maxCombo)
    if (resBest) resBest.textContent = res.highScore.toLocaleString('es-MX')
    if (resNewBadge) resNewBadge.hidden = !res.isNewRecord
    if (resBreakdown) {
      resBreakdown.textContent = `PERFECT ${res.perfect} · GOOD ${res.good} · MISS ${res.miss}`
    }

    resultScreen.hidden = false
  }

  /* ---------- Eventos de botones ---------- */
  playBtn.addEventListener('click', () => openModal(selectedDiff))

  muteBtn?.addEventListener('click', () => {
    const muted = audio.toggleMute()
    muteBtn.setAttribute('aria-pressed', String(muted))
    muteBtn.classList.toggle('is-muted', muted)
    const label = muteBtn.querySelector<HTMLElement>('[data-mute-label]')
    if (label) label.textContent = muted ? 'Mudo' : 'Audio'
  })

  pauseBtn?.addEventListener('click', () => {
    if (resultScreen && !resultScreen.hidden) return
    if (game.isPaused()) resumeGame()
    else pauseGame()
  })

  closeBtn?.addEventListener('click', () => closeModal())
  resumeBtn?.addEventListener('click', () => resumeGame())
  restartPauseBtn?.addEventListener('click', () => startRun(selectedDiff))
  exitPauseBtn?.addEventListener('click', () => closeModal())

  retryBtn?.addEventListener('click', () => startRun(selectedDiff))
  backBtn?.addEventListener('click', () => closeModal())

  // Redimensionar canvas limpio al girar el celular o cambiar tamaño de ventana
  window.addEventListener('resize', () => {
    if (modalOpen) game.resize()
  })

  // Pausar automáticamente si el usuario cambia de pestaña
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && modalOpen && game.isRunning() && !game.isPaused()) {
      pauseGame()
    }
  })

  // Poblar etiquetas de teclas en los pads por seguridad
  padBtns.forEach((btn, idx) => {
    const k = btn.querySelector<HTMLElement>('.kpad__key')
    if (k && LANE_KEYS[idx]) k.textContent = LANE_KEYS[idx]
  })

  refreshLandingCard()
}

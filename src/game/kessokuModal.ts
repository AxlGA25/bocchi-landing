/**
 * Kessoku Jam — Integración UI: tarjeta en la landing, carga de canciones reales (.mp3/.wav/.ogg)
 * con detección automática de ritmo, pistas opcionales en public/audio/, modal 100dvh con bloqueo
 * de scroll, teclado (D, F, J, K activos SOLO con el modal abierto) y multitouch sin lag.
 */

import { AudioPlayer } from './audioPlayer.ts'
import { analyzeAudioBuffer, type BeatAnalysisResult } from './beatDetector.ts'
import { DIFFICULTIES, type Difficulty } from './charts.ts'
import {
  getHighScore,
  LANE_KEYS,
  RhythmGame,
  type BocchiMood,
  type CustomTrackRun,
  type GameResult,
  type GameSnapshot,
} from './rhythmGame.ts'
import { SynthAudio, type HitGrade } from './synthAudio.ts'
import { fetchTrackArrayBuffer, PRESET_TRACKS, probeAvailableTracks, type PresetTrack } from './tracks.ts'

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

interface LoadedCustomAudio {
  id: string
  sourceKind: 'upload' | 'preset'
  presetId?: string
  fileName: string
  buffer: AudioBuffer
  analyses: Partial<Record<Difficulty, BeatAnalysisResult>>
}

function formatDuration(sec: number): string {
  const total = Math.max(1, Math.round(sec))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

function sanitizeStorageSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36) || 'custom'
}

const sleep = (ms: number) => new Promise<void>((res) => window.setTimeout(res, ms))

export function initKessokuJam(): void {
  // Elementos de la sección en la landing
  const section = document.querySelector<HTMLElement>('#kessoku')
  const diffBtns = document.querySelectorAll<HTMLButtonElement>('[data-kessoku-diff]')
  const subtitleEl = document.querySelector<HTMLElement>('#kessoku-diff-sub')
  const bpmEl = document.querySelector<HTMLElement>('#kessoku-diff-bpm')
  const recordEl = document.querySelector<HTMLElement>('#kessoku-best-score')
  const playBtn = document.querySelector<HTMLButtonElement>('#kessoku-play')

  // Selector de fuente musical / carga de MP3
  const synthSrcBtn = document.querySelector<HTMLButtonElement>('#kessoku-src-synth')
  const presetListEl = document.querySelector<HTMLElement>('#kessoku-preset-list')
  const uploadLabel = document.querySelector<HTMLElement>('#kessoku-upload-btn')
  const fileInput = document.querySelector<HTMLInputElement>('#kessoku-file-input')
  const trackBanner = document.querySelector<HTMLElement>('#kessoku-track-banner')
  const trackStatus = document.querySelector<HTMLElement>('#kessoku-track-status')
  const trackClearBtn = document.querySelector<HTMLButtonElement>('#kessoku-track-clear')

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
  const hudTrackEl = document.querySelector<HTMLElement>('#kessoku-hud-track')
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
  let loadedTrack: LoadedCustomAudio | null = null
  let isAnalyzing = false
  let analysisSeq = 0

  const padHitTimers = [0, 0, 0, 0]
  const synthAudio = new SynthAudio()
  const audioPlayer = new AudioPlayer()
  const game = new RhythmGame(canvas, synthAudio, audioPlayer, {
    onHudUpdate: (snap) => updateHud(snap),
    onFinish: (res) => showResults(res),
    onLaneJudge: (lane, grade) => flashPadHit(lane, grade),
  })

  /* ---------- Estado visual de fuente de audio y récords ---------- */
  const updateSourceHighlight = () => {
    const isSynth = loadedTrack === null
    synthSrcBtn?.classList.toggle('is-active', isSynth)
    uploadLabel?.classList.toggle('is-active', loadedTrack?.sourceKind === 'upload')
    presetListEl?.querySelectorAll<HTMLButtonElement>('[data-preset-track]').forEach((btn) => {
      const on = loadedTrack?.sourceKind === 'preset' && btn.dataset.presetTrack === loadedTrack.presetId
      btn.classList.toggle('is-active', on)
    })
  }

  const setBannerState = (
    mode: 'hidden' | 'analyzing' | 'ready' | 'error',
    message = '',
  ) => {
    if (!trackBanner || !trackStatus) return
    if (mode === 'hidden') {
      trackBanner.hidden = true
      trackBanner.classList.remove('is-analyzing', 'is-error')
      return
    }
    trackBanner.hidden = false
    trackBanner.classList.toggle('is-analyzing', mode === 'analyzing')
    trackBanner.classList.toggle('is-error', mode === 'error')
    trackStatus.textContent = message
    if (trackClearBtn) trackClearBtn.hidden = mode === 'analyzing'
  }

  const refreshLandingCard = () => {
    const info = DIFFICULTIES[selectedDiff]
    const activeTrackKey = loadedTrack?.id ?? ''
    const hi = getHighScore(selectedDiff, activeTrackKey)

    diffBtns.forEach((btn) => {
      const active = btn.dataset.kessokuDiff === selectedDiff
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-checked', String(active))
    })

    updateSourceHighlight()

    if (loadedTrack) {
      const analysis = loadedTrack.analyses[selectedDiff]
      if (subtitleEl) subtitleEl.textContent = `♪ ${loadedTrack.fileName}`
      if (bpmEl) {
        bpmEl.textContent = analysis
          ? `${analysis.detectedBpm} BPM · ${formatDuration(analysis.audioDuration)} · ${analysis.noteCount} notas`
          : `Analizando ritmo (${info.label})...`
      }
    } else {
      if (subtitleEl) subtitleEl.textContent = info.subtitle
      if (bpmEl) bpmEl.textContent = `${info.bpm} BPM · ~52 s`
    }

    if (recordEl) recordEl.textContent = hi.toLocaleString('es-MX')
    playBtn.disabled = isAnalyzing

    diffBtns.forEach((btn) => {
      const d = btn.dataset.kessokuDiff as Difficulty | undefined
      const sub = btn.querySelector<HTMLElement>('[data-diff-hi]')
      if (d && sub) {
        const score = getHighScore(d, activeTrackKey)
        sub.textContent = score > 0 ? `Récord: ${score.toLocaleString('es-MX')}` : 'Sin récord'
      }
    })
  }

  /* ---------- Carga y análisis automático de ritmo (Beat Detection) ---------- */
  const ensureTrackAnalysis = async (
    track: LoadedCustomAudio,
    diff: Difficulty,
  ): Promise<BeatAnalysisResult | null> => {
    const cached = track.analyses[diff]
    if (cached) return cached

    const token = ++analysisSeq
    isAnalyzing = true
    playBtn.disabled = true
    setBannerState('analyzing', 'Analizando ritmo...')
    const t0 = performance.now()

    const analysis = await analyzeAudioBuffer(track.buffer, diff, track.fileName)
    // Garantizar que el indicador "Analizando ritmo..." sea legible (~320 ms mínimo)
    const elapsed = performance.now() - t0
    if (elapsed < 320) await sleep(320 - elapsed)

    if (token !== analysisSeq) return null

    track.analyses[diff] = analysis
    isAnalyzing = false
    setBannerState(
      'ready',
      `♪ ${track.fileName} · ${analysis.detectedBpm} BPM · ${analysis.noteCount} notas`,
    )
    refreshLandingCard()
    return analysis
  }

  const loadCustomArrayBuffer = async (
    arrayBuffer: ArrayBuffer,
    displayName: string,
    idKey: string,
    sourceKind: 'upload' | 'preset',
    presetId?: string,
  ) => {
    const token = ++analysisSeq
    isAnalyzing = true
    playBtn.disabled = true
    setBannerState('analyzing', 'Analizando ritmo...')
    const t0 = performance.now()

    try {
      const decoded = await audioPlayer.decodeAudioData(arrayBuffer)
      if (token !== analysisSeq) return

      const analysis = await analyzeAudioBuffer(decoded, selectedDiff, displayName)
      const elapsed = performance.now() - t0
      if (elapsed < 360) await sleep(360 - elapsed)
      if (token !== analysisSeq) return

      loadedTrack = {
        id: idKey,
        sourceKind,
        presetId,
        fileName: displayName,
        buffer: decoded,
        analyses: { [selectedDiff]: analysis },
      }
      isAnalyzing = false
      setBannerState(
        'ready',
        `♪ ${displayName} · ${analysis.detectedBpm} BPM · ${analysis.noteCount} notas`,
      )
      refreshLandingCard()
    } catch {
      if (token !== analysisSeq) return
      isAnalyzing = false
      loadedTrack = null
      setBannerState('error', 'Formato de audio no compatible. Usa MP3, WAV u OGG.')
      refreshLandingCard()
    }
  }

  const switchToSynth = () => {
    analysisSeq += 1
    isAnalyzing = false
    loadedTrack = null
    setBannerState('hidden')
    refreshLandingCard()
  }

  synthSrcBtn?.addEventListener('click', () => switchToSynth())
  trackClearBtn?.addEventListener('click', () => switchToSynth())

  uploadLabel?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      fileInput?.click()
    }
  })

  fileInput?.addEventListener('change', () => {
    const file = fileInput.files?.[0]
    fileInput.value = ''
    if (!file) return

    const idKey = `file_${sanitizeStorageSlug(file.name)}_${file.size}`
    void file
      .arrayBuffer()
      .then((buf) => loadCustomArrayBuffer(buf, file.name, idKey, 'upload'))
      .catch(() => {
        isAnalyzing = false
        setBannerState('error', 'No se pudo leer el archivo seleccionado.')
        refreshLandingCard()
      })
  })

  // Descubrir silenciosamente pistas opcionales configuradas en src/game/tracks.ts
  void probeAvailableTracks(PRESET_TRACKS).then((available: PresetTrack[]) => {
    if (!available.length || !presetListEl) return
    presetListEl.innerHTML = ''
    available.forEach((track) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'chip'
      btn.dataset.presetTrack = track.id
      btn.textContent = `♪ ${track.title}`
      btn.addEventListener('click', () => {
        void (async () => {
          const token = ++analysisSeq
          isAnalyzing = true
          playBtn.disabled = true
          setBannerState('analyzing', 'Analizando ritmo...')
          const buf = await fetchTrackArrayBuffer(track.src)
          if (token !== analysisSeq) return
          if (!buf) {
            // Si el archivo desapareció o no existe, volver limpio al sintetizador sin errores
            isAnalyzing = false
            switchToSynth()
            return
          }
          const label = track.artist ? `${track.artist} — ${track.title}` : track.title
          await loadCustomArrayBuffer(
            buf,
            label,
            `preset_${sanitizeStorageSlug(track.id)}`,
            'preset',
            track.id,
          )
        })()
      })
      presetListEl.appendChild(btn)
    })
    presetListEl.hidden = false
    updateSourceHighlight()
  })

  diffBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const d = btn.dataset.kessokuDiff as Difficulty | undefined
      if (!d) return
      selectedDiff = d
      refreshLandingCard()
      if (loadedTrack && !loadedTrack.analyses[d]) {
        void ensureTrackAnalysis(loadedTrack, d)
      }
    })
  })

  /* ---------- HUD en vivo (cero mutaciones DOM innecesarias por frame) ---------- */
  let prevScore = -1
  let prevCombo = -1
  let prevAccTenths = -1
  let prevProgStep = -1
  const padPressed = [false, false, false, false]
  const padHitParity = [0, 0, 0, 0]

  const formatScoreFast = (n: number): string => {
    const s = String(Math.trunc(n))
    if (s.length <= 3) return s
    let out = ''
    let rem = s.length % 3
    if (rem > 0) out = s.slice(0, rem)
    for (let i = rem; i < s.length; i += 3) {
      out += (out ? ',' : '') + s.slice(i, i + 3)
    }
    return out
  }

  const resetHudCache = () => {
    prevScore = -1
    prevCombo = -1
    prevAccTenths = -1
    prevProgStep = -1
  }

  const updateHud = (snap: GameSnapshot) => {
    if (snap.score !== prevScore) {
      prevScore = snap.score
      if (scoreEl) scoreEl.textContent = formatScoreFast(snap.score)
    }
    if (snap.combo !== prevCombo) {
      prevCombo = snap.combo
      if (comboEl) comboEl.textContent = String(snap.combo)
    }
    const accTenths = Math.round(snap.accuracy * 10)
    if (accTenths !== prevAccTenths) {
      prevAccTenths = accTenths
      if (accEl) accEl.textContent = `${(accTenths / 10).toFixed(1)}%`
    }
    // Cuantizar barra de progreso a 250 pasos (evita recalcular estilo 60 veces/s)
    const progStep = Math.round(snap.progress * 250)
    if (progStep !== prevProgStep) {
      prevProgStep = progStep
      if (progressEl) progressEl.style.transform = `scaleX(${(progStep / 250).toFixed(4)})`
    }

    if (snap.mood !== currentMood) {
      currentMood = snap.mood
      const copy = MOOD_COPY[snap.mood]
      if (moodChip) moodChip.dataset.mood = snap.mood
      if (moodBadge) moodBadge.textContent = copy.badge
      if (moodDetail) moodDetail.textContent = copy.detail
    }
  }

  const setPadVisual = (lane: number, active: boolean) => {
    if (padPressed[lane] === active) return
    padPressed[lane] = active
    const pad = padBtns[lane]
    if (pad) pad.classList.toggle('is-pressed', active)
  }

  const flashPadHit = (lane: number, grade: HitGrade) => {
    const pad = padBtns[lane]
    if (!pad) return
    window.clearTimeout(padHitTimers[lane])
    padHitParity[lane] ^= 1
    const suffix = padHitParity[lane] ? 'b' : 'a'
    pad.dataset.hit = `${grade.toLowerCase()}-${suffix}`
    padHitTimers[lane] = window.setTimeout(() => {
      delete pad.dataset.hit
    }, 250)
  }

  const clearAllPads = () => {
    for (let l = 0; l < 4; l++) {
      window.clearTimeout(padHitTimers[l])
      game.releaseLane(l)
      setPadVisual(l, false)
      const pad = padBtns[l]
      if (pad) delete pad.dataset.hit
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
  const buildCustomRun = async (diff: Difficulty): Promise<CustomTrackRun | undefined> => {
    if (!loadedTrack) return undefined
    const analysis = await ensureTrackAnalysis(loadedTrack, diff)
    if (!analysis) return undefined
    return {
      song: analysis.song,
      buffer: loadedTrack.buffer,
      trackKey: loadedTrack.id,
    }
  }

  const startRun = async (diff: Difficulty) => {
    if (pauseScreen) pauseScreen.hidden = true
    if (resultScreen) resultScreen.hidden = true
    activeTouches.clear()
    activePointers.clear()
    clearAllPads()
    resetHudCache()

    currentMood = 'shy'
    if (moodChip) moodChip.dataset.mood = 'shy'
    if (moodBadge) moodBadge.textContent = MOOD_COPY.shy.badge
    if (moodDetail) moodDetail.textContent = MOOD_COPY.shy.detail

    const customRun = await buildCustomRun(diff)
    if (!modalOpen) return

    if (hudTrackEl) {
      hudTrackEl.textContent = customRun && loadedTrack
        ? `♪ ${loadedTrack.fileName} · ${DIFFICULTIES[diff].label} (${customRun.song.bpm} BPM)`
        : `♪ Synth Original · ${DIFFICULTIES[diff].subtitle}`
    }

    requestAnimationFrame(() => {
      if (!modalOpen) return
      game.resize()
      game.start(diff, customRun)
    })
  }

  const openModal = async (diff: Difficulty = selectedDiff) => {
    if (isAnalyzing) return
    selectedDiff = diff
    refreshLandingCard()

    // Desbloquear Web Audio dentro del gesto directo del usuario
    synthAudio.unlock()
    audioPlayer.unlock()

    // Si hay canción personalizada y aún no tiene chart en esta dificultad, asegurar antes de abrir
    if (loadedTrack && !loadedTrack.analyses[diff]) {
      const ready = await ensureTrackAnalysis(loadedTrack, diff)
      if (!ready) return
    }

    modalOpen = true
    modal.hidden = false
    modal.setAttribute('aria-hidden', 'false')
    document.documentElement.classList.add('is-game-open')
    document.body.classList.add('is-game-open')

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)

    void startRun(diff)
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
  playBtn.addEventListener('click', () => {
    void openModal(selectedDiff)
  })

  muteBtn?.addEventListener('click', () => {
    const muted = !synthAudio.isMuted()
    synthAudio.setMuted(muted)
    audioPlayer.setMuted(muted)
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
  restartPauseBtn?.addEventListener('click', () => {
    void startRun(selectedDiff)
  })
  exitPauseBtn?.addEventListener('click', () => closeModal())

  retryBtn?.addEventListener('click', () => {
    void startRun(selectedDiff)
  })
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

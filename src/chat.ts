/**
 * Mini-simulador "Habla con Bocchi" — 100 % frontend, sin API keys.
 * Respuestas guionizadas con la personalidad tímida/ansiosa de Bocchi.
 */

export type Emotion = 'Idle' | 'Greeting_Shy' | 'Thinking_Loop' | 'Happy_Reaction' | 'Nervous'
type PromptId = 'greet' | 'abilities' | 'panic' | 'minecraft'

interface Reply {
  emotion: Emotion
  lines: string[]
  state: string
}

const QUICK_LABELS: Record<PromptId, string> = {
  greet: 'Oye Bocchi, saluda',
  abilities: '¿Qué puedes hacer?',
  panic: 'Modo pánico',
  minecraft: '¿Jugamos Minecraft?',
}

const REPLIES: Record<PromptId, Reply[]> = {
  greet: [
    { emotion: 'Greeting_Shy', state: 'saludando · 87 % ansiedad', lines: ['H-hola… 👋', 'Perdón, no esperaba que me hablaras tan pronto. Estaba ensayando el saludo y todavía no salía natural…'] },
    { emotion: 'Greeting_Shy', state: 'saludando · sonrojada', lines: ['¡Ah! Eh… b-buenas. Soy Bocchi.', 'Ya me presenté. ¿Fue mucho? Siento que fue mucho.'] },
  ],
  abilities: [
    { emotion: 'Thinking_Loop', state: 'procesando · local', lines: ['Mmm… déjame contar con los dedos.', 'Hablo con voz local (Kokoro), me muevo en Live2D, veo tu pantalla en las watch parties, despierto con “Oye, Bocchi” y guardo tus notas y timers en SQLite.', 'Y-y todo en tu PC. Nadie más nos ve. Eso me tranquiliza mucho.'] },
    { emotion: 'Thinking_Loop', state: 'pensando · loop 3/∞', lines: ['¿Q-qué puedo hacer? Espera, que no quiero exagerar…', 'Puedo recordarte cosas, poner un timer, pasar canción en Spotify y comentar lo que ves sin pisar tu música.', '…También tocar la guitarra. Bueno, en teoría.'] },
  ],
  panic: [
    { emotion: 'Nervous', state: '⚠ modo pánico activado', lines: ['¡¡¿M-MODO PÁNICO?!! 😱', 'Activando protocolo caja de cartón… cerrando cortinas… bajando brillo al 3 %…', 'Ya. Estoy dentro de la caja. Puedes seguir hablando, pero desde lejos.'] },
    { emotion: 'Nervous', state: 'desintegrándose · 12 %', lines: ['A-a-aaah… mi cuerpo se está convirtiendo en píxeles…', 'Si no respondo en 5 minutos, dile a todos que fui valiente. Un poquito.'] },
  ],
  minecraft: [
    { emotion: 'Happy_Reaction', state: 'emocionada · modo gamer', lines: ['¿¡Minecraft!? ✨', '¡Sí! Yo me quedo en la cueva minando sola, tú hablas con los aldeanos. Es el reparto perfecto.', 'Y si aparece un creeper… finjo que no vi nada.'] },
    { emotion: 'Happy_Reaction', state: 'feliz · cargando chunks', lines: ['¡Me encanta! Puedo construir una casa subterránea sin ventanas.', '¿Para qué? Para que nadie me encuentre, obvio. 🏠⛏️'] },
  ],
}

const FREE_RULES: { test: RegExp; id: PromptId }[] = [
  { test: /\b(hola|hey|holi|buenas|saluda|oye)\b/i, id: 'greet' },
  { test: /(qu[eé] (puedes|sabes)|funciones|haces|m[oó]dulos|ayuda)/i, id: 'abilities' },
  { test: /(p[aá]nico|miedo|susto|ansiedad|nervios|grita)/i, id: 'panic' },
  { test: /(minecraft|jugar|juego|jugamos|gaming)/i, id: 'minecraft' },
]

const FALLBACK: Reply[] = [
  { emotion: 'Nervous', state: 'malinterpretando · 64 %', lines: ['Eh… ¿e-eso fue una pregunta trampa?', 'Prueba con los botones de abajo, ahí ya ensayé las respuestas…'] },
  { emotion: 'Thinking_Loop', state: 'buscando en memoria…', lines: ['Mmm… no encontré eso en mi memoria SQLite.', 'En la versión completa lo pensaría con mi LLM local. Aquí solo soy un ensayo. 😅'] },
]

const pick = <T,>(arr: T[], last?: T): T => {
  if (arr.length < 2) return arr[0]
  let r: T
  do r = arr[Math.floor(Math.random() * arr.length)]
  while (r === last)
  return r
}

const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms))

export function initChat(onEmotion?: (e: Emotion) => void): void {
  const log = document.querySelector<HTMLDivElement>('#chat-log')
  const tag = document.querySelector<HTMLSpanElement>('#emotion-tag')
  const state = document.querySelector<HTMLSpanElement>('#chat-state')
  const quick = document.querySelector<HTMLDivElement>('#chat-quick')
  const form = document.querySelector<HTMLFormElement>('#chat-form')
  const input = document.querySelector<HTMLInputElement>('#chat-input')
  const box = document.querySelector<HTMLDivElement>('#chat-box')
  if (!log || !tag || !state || !quick || !form || !input || !box) return

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const lastReply = new Map<string, Reply>()
  let busy = false

  const time = () => new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })

  const scroll = () => { log.scrollTop = log.scrollHeight }

  const addMsg = (text: string, who: 'bot' | 'user', meta?: string) => {
    const el = document.createElement('div')
    el.className = `msg msg--${who}`
    el.textContent = text
    if (meta) {
      const m = document.createElement('span')
      m.className = 'msg__meta'
      m.textContent = meta
      el.appendChild(m)
    }
    log.appendChild(el)
    scroll()
  }

  const setEmotion = (e: Emotion) => {
    tag.dataset.emotion = e
    tag.textContent = e
    tag.classList.remove('is-bump')
    void tag.offsetWidth // reinicia la animación
    tag.classList.add('is-bump')
    onEmotion?.(e)
  }

  const setBusy = (v: boolean) => {
    busy = v
    quick.querySelectorAll('button').forEach((b) => { b.disabled = v })
    input.disabled = v
  }

  const respond = async (reply: Reply) => {
    setBusy(true)
    setEmotion(reply.emotion)
    state.textContent = reply.state
    if (reply.emotion === 'Nervous' && !reduced) {
      box.classList.remove('is-panic'); void box.offsetWidth; box.classList.add('is-panic')
    }
    for (let i = 0; i < reply.lines.length; i++) {
      const typing = document.createElement('div')
      typing.className = 'msg msg--bot msg--typing'
      typing.setAttribute('aria-label', 'Bocchi está escribiendo')
      typing.innerHTML = '<i></i><i></i><i></i>'
      log.appendChild(typing)
      scroll()
      const line = reply.lines[i]
      await sleep(reduced ? 150 : Math.min(500 + line.length * 18, 1800))
      typing.remove()
      addMsg(line, 'bot', i === reply.lines.length - 1 ? `${reply.emotion} · ${time()}` : undefined)
    }
    setBusy(false)
  }

  const handle = (key: string, pool: Reply[], userText: string) => {
    if (busy) return
    addMsg(userText, 'user')
    const r = pick(pool, lastReply.get(key))
    lastReply.set(key, r)
    void respond(r)
  }

  quick.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-prompt]')
    if (!btn) return
    const id = btn.dataset.prompt as PromptId
    handle(id, REPLIES[id], QUICK_LABELS[id])
  })

  form.addEventListener('submit', (ev) => {
    ev.preventDefault()
    const text = input.value.trim()
    if (!text || busy) return
    input.value = ''
    const rule = FREE_RULES.find((r) => r.test.test(text))
    if (rule) handle(rule.id, REPLIES[rule.id], text)
    else handle('fallback', FALLBACK, text)
    input.focus()
  })

  // Mensaje inicial
  addMsg('…', 'bot')
  addMsg('A-ah, hola. No sabía que había alguien. Toca una frase de abajo o escríbeme… despacito, por favor.', 'bot', `Idle · ${time()}`)
}

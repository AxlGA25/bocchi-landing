/**
 * Kessoku Jam — Pistas pre-configuradas opcionales en public/audio/.
 *
 * Cómo agregar canciones locales al proyecto:
 * 1. Coloca tus archivos .mp3 / .ogg / .wav dentro de `public/audio/`
 *    (por ejemplo: `public/audio/seishun_complex.mp3`).
 * 2. Agrégalos al arreglo `PRESET_TRACKS` abajo apuntando a `./audio/<archivo>.mp3`.
 *
 * Si algún archivo listado aquí no existe en `public/audio/`, el cargador lo ignora
 * silenciosamente sin mostrar errores ni romper la página.
 */

export interface PresetTrack {
  id: string
  title: string
  artist?: string
  src: string // ruta relativa desde public/, p. ej. './audio/mi_cancion.mp3'
}

export const PRESET_TRACKS: PresetTrack[] = [
  // Ejemplos listos para usar (si el archivo no está en public/audio/, se omite sin error):
  // {
  //   id: 'seishun-complex',
  //   title: 'Seishun Complex',
  //   artist: 'Kessoku Band',
  //   src: './audio/seishun_complex.mp3',
  // },
  // {
  //   id: 'guitar-loneliness',
  //   title: 'Guitar, Loneliness and Blue Planet',
  //   artist: 'Kessoku Band',
  //   src: './audio/guitar_loneliness.mp3',
  // },
]

/**
 * Verifica de forma silenciosa cuáles pistas de PRESET_TRACKS existen realmente
 * en `./audio/` (evitando falsos positivos cuando un servidor SPA devuelve index.html).
 */
export async function probeAvailableTracks(tracks: PresetTrack[] = PRESET_TRACKS): Promise<PresetTrack[]> {
  if (!tracks.length) return []
  const available: PresetTrack[] = []

  await Promise.all(
    tracks.map(async (track) => {
      try {
        const res = await window.fetch(track.src, { method: 'HEAD', cache: 'no-cache' })
        if (!res.ok) return
        const ct = (res.headers.get('content-type') ?? '').toLowerCase()
        if (ct.includes('text/html')) return
        available.push(track)
      } catch {
        // Silencioso si no existe o falla la red
      }
    }),
  )

  // Mantener el orden original declarado en PRESET_TRACKS
  const validIds = new Set(available.map((t) => t.id))
  return tracks.filter((t) => validIds.has(t.id))
}

/**
 * Descarga el ArrayBuffer de una pista pre-configurada de forma segura.
 * Devuelve null si el archivo no existe o no es audio válido.
 */
export async function fetchTrackArrayBuffer(src: string): Promise<ArrayBuffer | null> {
  try {
    const res = await window.fetch(src)
    if (!res.ok) return null
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    if (ct.includes('text/html')) return null
    const buf = await res.arrayBuffer()
    return buf.byteLength > 128 ? buf : null
  } catch {
    return null
  }
}

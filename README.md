# Bocchi CORE · Landing

Landing page estática para **Bocchi CORE**, compañera VTuber de escritorio con IA local.
Vite + TypeScript + CSS puro, sin backend. Lista para GitHub Pages (`base: './'`).

## Desarrollo

```bash
npm install
npm run dev      # servidor local
npm run build    # genera dist/
npm run preview  # sirve dist/
```

## Personalizar

| Qué | Dónde |
| --- | --- |
| Arte de Bocchi (hero + chat) | `src/assets/bocchi.webp` (reemplaza el archivo o cambia el `src` en `index.html`) |
| Invitación de Discord | `index.html` → busca `DISCORD:` y pega tu enlace en `href` |
| Respuestas del mini-chat | `src/chat.ts` → objeto `REPLIES` |
| Presets de voz (texto de blend) | `src/main.ts` → objeto `PRESETS` |
| Minijuego de ritmo *Kessoku Jam* | `src/game/` (`charts.ts`, `synthAudio.ts`, `beatDetector.ts`, `audioPlayer.ts`, `rhythmGame.ts`, `kessokuModal.ts`) |
| Canciones fijas opcionales | Coloca `.mp3`/`.ogg` en `public/audio/` y regístralas en `src/game/tracks.ts` (o cárgalas en vivo desde el botón **🎵 Cargar canción**) |
| Colores / tipografías | `src/style.css` → variables en `:root` |

## Publicar en GitHub Pages

**Opción A (automática):** sube el repo y en *Settings → Pages → Source* elige **GitHub Actions**.
El workflow `.github/workflows/deploy.yml` compila y publica en cada push a `main`.

**Opción B (manual):** `npm run build` y publica el contenido de `dist/` (p. ej. en la rama `gh-pages`).

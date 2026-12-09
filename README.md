# KILN — "Código crudo a una app"

Convierte un `.zip`/`.7z` con un juego HTML5 en un `.apk`, compilando en la **cuenta de GitHub de cada usuario** con GitHub Actions.

## Mapa de archivos
```
kiln/
├─ package.json  .env.example  README.md
├─ server/
│  ├─ server.js          Express: sesiones, Device Flow, subida, SSE, descarga APK, proxy de stats
│  └─ lib/
│     ├─ env.js          cargador de .env
│     ├─ archive.js      extracción segura (.zip/.7z), anti Zip Slip, normalización, empaquetado
│     ├─ github.js       API de GitHub: repo, push (Git Data API), runs, artefactos, rate limit
│     ├─ jobs.js         pipeline: descomprimir → plantilla → push único → seguimiento → APK
│     └─ selftest.js     prueba de archive.js
├─ public/               frontend consola retro (index.html, style.css, app.js)
├─ template/             se sube tal cual al repo del usuario
│  ├─ .github/workflows/build.yml   (assembleDebug + upload-artifact)
│  ├─ settings.gradle  build.gradle  gradle.properties
│  └─ app/ (build.gradle, AndroidManifest.xml, MainActivity.java [WebView], strings.xml)
├─ stats-server/         servidor 2: POST /api/apk-delivered, GET /api/stats (JSON local)
└─ samples/hello-game/   juego de prueba (comprímelo en .zip)
```

## Configuración
1. **OAuth App en GitHub**: Settings → Developer settings → OAuth Apps → New. Callback URL cualquiera
   (p. ej. `http://localhost:3000`). Activa **"Enable Device Flow"**. Copia el **Client ID** (no hace falta secret).
2. `cp .env.example .env` y completa:
   - `GITHUB_CLIENT_ID` — tu Client ID
   - `SESSION_SECRET` — cadena aleatoria larga
   - `STATS_SERVER_URL=http://localhost:4100` y `STATS_API_KEY` (la misma en ambos servidores)
   - `COOKIE_SECURE=1` si usas HTTPS
3. Requisitos: Node 18.17+. Opcional `.7z`: instala `p7zip-full` (`7z`/`7zz`/`7za` en el PATH).

## Arranque
```bash
# Terminal 1 — estadísticas
cd stats-server && npm install && STATS_API_KEY=cambia-esta-clave npm start
# Terminal 2 — KILN
npm install && npm start        # http://localhost:3000
```

## Probar
1. `cd samples && zip -r hello-game.zip hello-game` (o cualquier juego con `index.html`).
2. Abre http://localhost:3000 → `login` → abre la URL, ingresa el código y autoriza.
3. `subir` → responde **S** (PERMITIR) → elige el `.zip`. Verás % real de subida, push único,
   reloj 01:30 y el recuadro `-----` con el enlace de descarga del APK.
4. El marcador (APKs entregadas / Usuarios activos) sube al entregar el APK. Apaga el servidor de stats y
   la descarga sigue funcionando (solo aparece un `[WARN]`).

## Notas de diseño
- Token de GitHub: solo en el servidor, cifrado AES-256-GCM en memoria; el navegador solo tiene una cookie de sesión HttpOnly/SameSite=Lax.
- Repo por usuario: `kiln-apk-build` (privado por defecto, `KILN_REPO_PRIVATE=0` para público). Se reutiliza y se reemplaza su contenido con un único commit por compilación.
- El juego viaja como `game.zip` dentro del repo y el workflow lo descomprime (pocas llamadas a la API).
- Seguimiento de Actions cada 5 s; ante 403/429/secondary limit sube a 15–30 s y sigue sin romperse. Si se cae la red, el servidor reintenta y el cliente reanuda el stream desde el último evento.
- Estado en memoria: reiniciar KILN invalida sesiones y jobs en curso.

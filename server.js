'use strict';
const path = require('path'), fs = require('fs'), crypto = require('crypto');
require('./lib/env')(path.join(__dirname, '..', '.env'));
const express = require('express'), multer = require('multer');
const archive = require('./lib/archive'), G = require('./lib/github'), jobs = require('./lib/jobs');

const PORT = +process.env.PORT || 3000;
const CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
const SCOPE = process.env.GITHUB_SCOPE || 'repo workflow';
const STATS_URL = (process.env.STATS_SERVER_URL || '').replace(/\/$/, '');
const STATS_KEY = process.env.STATS_API_KEY || '';
const MAX_MB = +process.env.MAX_UPLOAD_MB || 200;
const SECURE = process.env.COOKIE_SECURE === '1';
const UPLOADS = path.join(__dirname, '..', 'data', 'uploads');
fs.mkdirSync(UPLOADS, { recursive: true });

// Tokens cifrados en memoria (AES-256-GCM); nunca se envían al navegador
const KEY = crypto.createHash('sha256').update(process.env.SESSION_SECRET || crypto.randomBytes(32)).digest();
const seal = t => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([c.update(t, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64'); };
const unseal = s => { const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); };

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
  next();
});

const sessions = new Map();
app.use((req, res, next) => {
  const m = /(?:^|;\s*)kiln_sid=([a-f0-9]{48})/.exec(req.headers.cookie || '');
  let s = m && sessions.get(m[1]);
  if (!s) {
    const id = crypto.randomBytes(24).toString('hex');
    s = { id }; sessions.set(id, s);
    res.setHeader('Set-Cookie', `kiln_sid=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${SECURE ? '; Secure' : ''}`);
  }
  s.last = Date.now(); req.s = s; next();
});
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

const needAuth = (req, res, next) => req.s.tok ? next() : res.status(401).json({ error: 'No has iniciado sesión con GitHub.' });

app.get('/api/config', (req, res) => res.json({ clientIdConfigured: !!CLIENT_ID, has7z: archive.has7z(), maxUploadMb: MAX_MB }));
app.get('/api/ping', (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ t: Date.now() }); });
app.get('/api/me', (req, res) => res.json({ loggedIn: !!req.s.tok, login: req.s.login || null }));

app.post('/api/auth/device/start', async (req, res) => {
  if (!CLIENT_ID) return res.status(500).json({ error: 'GITHUB_CLIENT_ID no está configurado en el servidor.' });
  try {
    const d = await G.deviceStart(CLIENT_ID, SCOPE);
    req.s.device = { code: d.device_code };
    res.json({ user_code: d.user_code, verification_uri: d.verification_uri, expires_in: d.expires_in, interval: d.interval || 5 });
  } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/auth/device/poll', async (req, res) => {
  if (!req.s.device) return res.status(400).json({ status: 'none' });
  try {
    const r = await G.devicePoll(CLIENT_ID, req.s.device.code);
    if (r.access_token) {
      const u = await G.request(r.access_token, 'GET', '/user');
      if (u.status !== 200) throw new Error('No se pudo leer el usuario de GitHub');
      req.s.tok = seal(r.access_token); req.s.login = u.data.login; req.s.device = null;
      return res.json({ status: 'ok', login: u.data.login });
    }
    const st = { authorization_pending: 'pending', slow_down: 'slow_down', expired_token: 'expired', access_denied: 'denied' }[r.error];
    if (st === 'expired' || st === 'denied') req.s.device = null;
    res.json({ status: st || 'error', error: r.error_description || r.error });
  } catch (e) { res.status(502).json({ status: 'error', error: e.message }); }
});
app.post('/api/auth/logout', (req, res) => { req.s.tok = req.s.login = req.s.device = null; res.json({ ok: true }); });

// ---- Telemetría (servidor 2) ----
async function statsFetch(p, opts = {}) {
  if (!STATS_URL) throw new Error('STATS_SERVER_URL no configurado');
  const r = await fetch(STATS_URL + p, { ...opts, signal: AbortSignal.timeout(3000),
    headers: { 'Content-Type': 'application/json', ...(STATS_KEY ? { 'x-api-key': STATS_KEY } : {}) } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
const reportDelivered = sid => statsFetch('/api/apk-delivered', { method: 'POST',
  body: JSON.stringify({ sessionId: crypto.createHash('sha256').update(sid).digest('hex').slice(0, 32) }) });
app.get('/api/stats', async (req, res) => {
  try { res.json(await statsFetch('/api/stats')); } catch (e) { res.status(503).json({ error: e.message }); }
});

// ---- Subida y compilación ----
const upload = multer({
  storage: multer.diskStorage({ destination: UPLOADS,
    filename: (q, f, cb) => cb(null, crypto.randomBytes(12).toString('hex') + path.extname(f.originalname).toLowerCase()) }),
  limits: { fileSize: MAX_MB * 1048576, files: 1 },
  fileFilter: (q, f, cb) => /\.(zip|7z)$/i.test(f.originalname) ? cb(null, true) : cb(new Error('Solo se admiten archivos .zip o .7z'))
});
app.post('/api/build', needAuth,
  (req, res, next) => upload.single('game')(req, res, e => e
    ? res.status(400).json({ error: e.code === 'LIMIT_FILE_SIZE' ? `El archivo supera ${MAX_MB} MB` : e.message }) : next()),
  (req, res) => {
    const f = req.file;
    if (!f) return res.status(400).json({ error: 'Falta el archivo del juego.' });
    const ext = path.extname(f.path).toLowerCase();
    const fail = (code, error, msg) => { fs.rmSync(f.path, { force: true }); res.status(code).json({ error, msg }); };
    if (ext === '.7z' && !archive.has7z()) return fail(400, 'Formato .7z no disponible en este entorno; por favor sube un archivo .zip.');
    if (jobs.activeFor(req.s.login)) return fail(409, 'Ya hay una compilación en curso para tu cuenta.');
    const base = path.basename(f.originalname, path.extname(f.originalname));
    const appName = String(req.body.appName || base).replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 40) || 'KILN Game';
    const job = jobs.create(req.s.id, req.s.login);
    jobs.run(job, { token: unseal(req.s.tok), login: req.s.login, file: f.path, ext, appName,
      reportDelivered: () => reportDelivered(req.s.id) });
    res.json({ jobId: job.id });
  });

app.get('/api/jobs/:id/events', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.owner !== req.s.id) return res.sendStatus(404);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  const hdr = req.headers['last-event-id'];
  const from = hdr !== undefined ? +hdr + 1 : (+req.query.from || 0);
  for (const ev of job.events.slice(from)) jobs.send(res, ev);
  if (job.finished) return res.end();
  job.clients.add(res);
  const hb = setInterval(() => res.write(': hb\n\n'), 15000);
  req.on('close', () => { clearInterval(hb); job.clients.delete(res); });
});
app.get('/api/jobs/:id/apk', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.owner !== req.s.id || !job.apk) return res.sendStatus(404);
  res.type('application/vnd.android.package-archive');
  res.download(job.apk.path, job.apk.name);
});

setInterval(() => {
  jobs.cleanup();
  for (const [id, s] of sessions) if (Date.now() - s.last > 12 * 3600000) sessions.delete(id);
  for (const n of fs.readdirSync(UPLOADS)) { const p = path.join(UPLOADS, n);
    try { if (Date.now() - fs.statSync(p).mtimeMs > 7200000) fs.rmSync(p, { force: true }); } catch {} }
}, 600000).unref();

app.listen(PORT, () => {
  console.log(`KILN escuchando en http://localhost:${PORT}`);
  if (!CLIENT_ID) console.warn('[WARN] GITHUB_CLIENT_ID no configurado: el login no funcionará.');
  if (!STATS_URL) console.warn('[WARN] STATS_SERVER_URL no configurado: marcador de estadísticas deshabilitado.');
  if (!archive.has7z()) console.warn('[WARN] 7z no encontrado: solo se aceptarán archivos .zip.');
});

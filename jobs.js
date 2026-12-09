'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const AdmZip = require('adm-zip');
const archive = require('./archive'), G = require('./github');

const TEMPLATE = path.join(__dirname, '..', '..', 'template');
const DL = path.join(__dirname, '..', '..', 'data', 'downloads');
const REPO = process.env.KILN_REPO_NAME || 'kiln-apk-build';
const PRIVATE = process.env.KILN_REPO_PRIVATE !== '0';
const jobs = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmt = b => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
const xml = s => s.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '' }[c]));

function create(owner, login) {
  const job = { id: crypto.randomBytes(8).toString('hex'), owner, login, events: [], clients: new Set(), running: true, finished: false, apk: null, created: Date.now() };
  jobs.set(job.id, job);
  return job;
}
const get = id => jobs.get(id);
const activeFor = login => [...jobs.values()].some(j => j.login === login && j.running);
function send(res, ev) { res.write(`id: ${ev.i}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`); }
function emit(job, type, data) {
  const ev = { i: job.events.length, type, data };
  job.events.push(ev);
  for (const c of job.clients) send(c, ev);
}

function templateFiles(appName) {
  const out = [];
  (function walk(d, rel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(p, r);
      else {
        let buf = fs.readFileSync(p);
        if (r.endsWith('strings.xml')) buf = Buffer.from(buf.toString('utf8').replace('{{APP_NAME}}', xml(appName)));
        out.push({ path: r, content: buf });
      }
    }
  })(TEMPLATE, '');
  return out;
}

// Seguimiento del workflow: intervalo 5 s; 15-30 s ante rate limit; tolera cortes de red
async function pollRun(job, token, full, sha, log) {
  let interval = 5000, runId = null, last = '', netDown = false, limited = false;
  const findUntil = Date.now() + 4 * 60000, deadline = Date.now() + 30 * 60000;
  for (;;) {
    if (Date.now() > deadline) throw new Error('Tiempo máximo de espera (30 min) agotado.');
    let r;
    try {
      r = runId ? await G.getRun(token, full, runId) : await G.findRun(token, full, sha);
      if (netDown) { netDown = false; log('NET', 'Conexión con GitHub restablecida. Reanudando seguimiento...'); }
    } catch (e) {
      if (!netDown) { netDown = true; log('ERR', `Sin conexión con GitHub (${e.message}). Seguimiento en pausa, reintentando...`); }
      await sleep(10000); continue;
    }
    const wait = G.rateLimitWait(r);
    if (wait) {
      limited = true;
      interval = Math.min(30000, Math.max(15000, interval * 2));
      log('WARN', `GitHub aplicó límite o espera temporal; pausando consulta... (${Math.round(Math.max(interval, wait) / 1000)} s)`);
      await sleep(Math.max(interval, wait)); continue;
    }
    if (limited) { limited = false; interval = 5000; log('INFO', 'Consulta normalizada: intervalo de 5 s restaurado.'); }
    if (r.status >= 400) throw new Error(`Consulta a GitHub Actions falló: HTTP ${r.status} ${r.data && r.data.message || ''}`);
    let run = r.data;
    if (!runId) {
      run = r.data.workflow_runs && r.data.workflow_runs[0];
      if (!run) {
        if (Date.now() > findUntil) throw new Error('GitHub no inició el workflow. Verifica que Actions esté habilitado en el repositorio.');
        await sleep(interval); continue;
      }
      runId = run.id;
      log('BUILD', `Workflow detectado (run #${run.run_number}): ${run.html_url}`);
    }
    const status = run.status === 'completed' ? `completed:${run.conclusion}` : run.status;
    if (status !== last) { last = status; log('BUILD', `Estado de GitHub Actions: ${status}`); }
    if (run.status === 'completed') {
      if (run.conclusion === 'success') return run;
      throw new Error(`El workflow terminó con "${run.conclusion}". Revisa el log en: ${run.html_url}`);
    }
    await sleep(interval);
  }
}

async function run(job, ctx) {
  const log = (lvl, msg) => emit(job, 'log', { lvl, msg });
  const phase = (p, x = {}) => emit(job, 'state', { phase: p, ...x });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-'));
  const t0 = Date.now();
  try {
    log('INFO', `Paquete recibido (${fmt(fs.statSync(ctx.file).size)}). Procesando para @${ctx.login}.`);
    phase('unpack');
    const raw = path.join(tmp, 'raw'); fs.mkdirSync(raw);
    log('PKG', `Descomprimiendo (${ctx.ext}) en directorio temporal aislado...`);
    await archive.extract(ctx.file, ctx.ext, raw);
    const root = archive.normalizeRoot(raw, m => log('WARN', m), m => log('PKG', m));
    const gameZip = path.join(tmp, 'game.zip');
    const st = archive.pack(root, gameZip);
    log('PKG', `Juego normalizado: ${st.files} archivos, ${fmt(st.bytes)}.`);

    phase('prepare');
    log('BUILD', 'Inyectando plantilla Android (WebView) y workflow de GitHub Actions...');
    const files = templateFiles(ctx.appName);
    files.push({ path: 'game.zip', content: fs.readFileSync(gameZip) });

    phase('github');
    log('NET', `Conectando con GitHub como @${ctx.login}...`);
    const repo = await G.ensureRepo(ctx.token, ctx.login, REPO, PRIVATE, m => log('INFO', m));
    phase('push');
    log('NET', `Subiendo ${files.length} archivos a ${repo.full_name} (una sola vez)...`);
    const sha = await G.pushFiles(ctx.token, repo.owner.login, repo.name, repo.default_branch, files,
      `KILN: ${ctx.appName} (${new Date().toISOString()})`);
    log('NET', `Push completado (commit ${sha.slice(0, 7)}).`);

    phase('building', { buildStartedAt: Date.now() });
    log('BUILD', 'GitHub Actions compilando el .apk. Tiempo estimado: ~01:30.');
    const wf = await pollRun(job, ctx.token, repo.full_name, sha, log);

    phase('download');
    log('BUILD', 'Compilación exitosa. Descargando artefacto...');
    let art = null;
    for (let i = 0; i < 8 && !art; i++) {
      const r = await G.listArtifacts(ctx.token, repo.full_name, wf.id);
      art = G.must(r, 'Listar artefactos').artifacts.find(a => a.name === 'kiln-apk' && !a.expired);
      if (!art) await sleep(3000);
    }
    if (!art) throw new Error('No se encontró el artefacto "kiln-apk" en la ejecución.');
    const zipBuf = G.must(await G.downloadArtifact(ctx.token, repo.full_name, art.id), 'Descargar artefacto');
    const entry = new AdmZip(zipBuf).getEntries().find(e => !e.isDirectory && e.entryName.toLowerCase().endsWith('.apk'));
    if (!entry) throw new Error('El artefacto no contiene ningún .apk.');
    const name = `${ctx.appName.replace(/[^\p{L}\p{N}._-]+/gu, '_') || 'kiln-app'}.apk`;
    const dir = path.join(DL, job.id); fs.mkdirSync(dir, { recursive: true });
    const apkPath = path.join(dir, name);
    fs.writeFileSync(apkPath, entry.getData());
    const size = fs.statSync(apkPath).size;
    job.apk = { path: apkPath, name, size };
    log('BUILD', `APK extraído: ${name} (${fmt(size)}).`);
    job.running = false;
    emit(job, 'done', { name, size, url: `/api/jobs/${job.id}/apk`, elapsed: Math.round((Date.now() - t0) / 1000) });
    // Telemetría: nunca bloquea ni impide la descarga
    try { emit(job, 'stats', await ctx.reportDelivered()); }
    catch (e) {
      log('WARN', `Servidor de estadísticas no disponible (${e.message}); la descarga del APK no se ve afectada.`);
      emit(job, 'stats', { unavailable: true });
    }
  } catch (e) {
    job.running = false;
    log('ERR', e.message);
    emit(job, 'fail', { message: e.message });
  } finally {
    job.running = false; job.finished = true;
    emit(job, 'end', {});
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(ctx.file, { force: true });
  }
}

function cleanup(maxAgeMs = 3600000) {
  for (const [id, j] of jobs) if (!j.running && Date.now() - j.created > maxAgeMs) {
    fs.rmSync(path.join(DL, id), { recursive: true, force: true });
    for (const c of j.clients) c.end();
    jobs.delete(id);
  }
}

module.exports = { create, get, activeFor, run, send, cleanup };

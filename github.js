'use strict';
const API = 'https://api.github.com';

async function request(token, method, url, body, { timeout = 30000, buffer = false } = {}) {
  const res = await fetch(url.startsWith('http') ? url : API + url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'KILN-builder',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout)
  });
  let data = null;
  if (buffer && res.ok) data = Buffer.from(await res.arrayBuffer());
  else { const t = await res.text(); try { data = t ? JSON.parse(t) : null; } catch { data = t; } }
  return { status: res.status, headers: res.headers, data };
}

function must(r, what) {
  if (r.status >= 400 || r.status === 0) {
    const msg = r.data && r.data.message ? r.data.message : '';
    const hint = r.status === 401 ? ' (token inválido o revocado: vuelve a iniciar sesión)' : '';
    throw new Error(`${what}: HTTP ${r.status} ${msg}${hint}`);
  }
  return r.data;
}

// Devuelve ms de espera si es rate limit / bloqueo temporal, o 0
function rateLimitWait(r) {
  const limited = r.status === 429 || (r.status === 403 && (
    r.headers.get('x-ratelimit-remaining') === '0' || r.headers.get('retry-after') ||
    /rate limit|abuse|secondary/i.test(String(r.data && r.data.message || ''))));
  if (!limited) return 0;
  let ms = 0;
  const ra = +r.headers.get('retry-after');
  if (ra) ms = ra * 1000;
  else { const reset = +r.headers.get('x-ratelimit-reset'); if (reset) ms = reset * 1000 - Date.now(); }
  return Math.min(Math.max(ms, 1), 120000);
}

// ---- Device Flow ----
async function deviceForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'KILN-builder' },
    body: new URLSearchParams(params), signal: AbortSignal.timeout(15000)
  });
  return res.json();
}
async function deviceStart(clientId, scope) {
  const d = await deviceForm('https://github.com/login/device/code', { client_id: clientId, scope });
  if (!d.device_code) throw new Error(d.error_description || d.error || 'Respuesta inválida de GitHub');
  return d;
}
const devicePoll = (clientId, deviceCode) => deviceForm('https://github.com/login/oauth/access_token',
  { client_id: clientId, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });

// ---- Repositorio y push ----
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function ensureRepo(token, login, name, isPrivate, info) {
  let r = await request(token, 'GET', `/repos/${login}/${name}`);
  if (r.status === 200) { info(`Repositorio existente reutilizado: ${r.data.full_name}`); return r.data; }
  if (r.status !== 404) must(r, 'Consultar repositorio');
  info(`Creando repositorio ${login}/${name} (${isPrivate ? 'privado' : 'público'})...`);
  r = await request(token, 'POST', '/user/repos', {
    name, private: isPrivate, auto_init: true, description: 'Compilaciones APK generadas con KILN'
  });
  const repo = must(r, 'Crear repositorio');
  for (let i = 0; i < 12; i++) { // esperar a que exista la rama inicial
    const ref = await request(token, 'GET', `/repos/${repo.full_name}/git/ref/heads/${repo.default_branch}`);
    if (ref.status === 200) break;
    await sleep(1500);
  }
  return repo;
}

async function pushFiles(token, owner, repo, branch, files, message) {
  const base = `/repos/${owner}/${repo}`;
  const head = must(await request(token, 'GET', `${base}/git/ref/heads/${branch}`), 'Leer rama').object.sha;
  const tree = new Array(files.length);
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const i = next++, f = files[i];
      const b = must(await request(token, 'POST', `${base}/git/blobs`,
        { content: f.content.toString('base64'), encoding: 'base64' }, { timeout: 180000 }), `Subir ${f.path}`);
      tree[i] = { path: f.path, mode: '100644', type: 'blob', sha: b.sha };
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  // Sin base_tree: el árbol reemplaza todo el contenido anterior (actualización limpia)
  const t = must(await request(token, 'POST', `${base}/git/trees`, { tree }), 'Crear árbol');
  const c = must(await request(token, 'POST', `${base}/git/commits`, { message, tree: t.sha, parents: [head] }), 'Crear commit');
  must(await request(token, 'PATCH', `${base}/git/refs/heads/${branch}`, { sha: c.sha, force: true }), 'Actualizar rama');
  return c.sha;
}

const findRun = (tk, full, sha) => request(tk, 'GET', `/repos/${full}/actions/runs?head_sha=${sha}&per_page=5`);
const getRun = (tk, full, id) => request(tk, 'GET', `/repos/${full}/actions/runs/${id}`);
const listArtifacts = (tk, full, id) => request(tk, 'GET', `/repos/${full}/actions/runs/${id}/artifacts`);
const downloadArtifact = (tk, full, id) =>
  request(tk, 'GET', `/repos/${full}/actions/artifacts/${id}/zip`, undefined, { timeout: 180000, buffer: true });

module.exports = { request, must, rateLimitWait, deviceStart, devicePoll, ensureRepo, pushFiles, findRun, getRun, listArtifacts, downloadArtifact };

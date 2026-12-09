'use strict';
(() => {
  const $ = s => document.querySelector(s);
  const logEl = $('#log'), cmd = $('#cmd'), fileIn = $('#file');
  const BUILD_EST = 90;
  const S = { loggedIn: false, login: null, ping: null, online: true, phase: 'inactivo', cfg: {},
    permPending: false, lastFile: null, jobId: null, lastId: -1, es: null, jobActive: false,
    timer: null, buildStart: 0, overtimeLogged: false, loginPoll: null, statsWarned: false };

  // ---------- Log ----------
  function line(lvl, msg) {
    const d = document.createElement('div');
    d.textContent = lvl ? `[${lvl}] ${msg}` : msg;
    logEl.appendChild(d); logEl.scrollTop = logEl.scrollHeight; return d;
  }
  const raw = (...p) => { const d = document.createElement('div'); p.forEach(x => d.append(x)); logEl.appendChild(d); logEl.scrollTop = logEl.scrollHeight; return d; };
  const fmtSize = b => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
  const mmss = s => String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(Math.floor(s % 60)).padStart(2, '0');

  function renderStatus() {
    $('#statusbar').textContent = `PING: ${S.online && S.ping != null ? S.ping + ' ms' : (S.online ? '--' : 'SIN CONEXION')}` +
      ` | GITHUB: ${S.loggedIn ? '@' + S.login : '(sin sesión)'} | FASE: ${S.phase}`;
  }
  function setStats(st) {
    const ok = st && typeof st.totalApks === 'number';
    $('#stats').textContent = `APKs entregadas: ${ok ? st.totalApks : '--'}\nUsuarios activos: ${ok ? st.activeUsers : '--'}`;
  }
  async function loadStats() {
    try { const r = await fetch('/api/stats'); if (!r.ok) throw 0; setStats(await r.json()); S.statsWarned = false; }
    catch { setStats(null); if (!S.statsWarned) { S.statsWarned = true; line('WARN', 'Servidor de estadísticas no disponible (no afecta a la compilación).'); } }
  }

  // ---------- Ping / red ----------
  async function doPing() {
    const t0 = performance.now();
    try {
      const r = await fetch('/api/ping', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
      if (!r.ok) throw 0;
      S.ping = Math.round(performance.now() - t0);
      if (!S.online) {
        S.online = true; line('NET', 'Conexión restablecida. Reanudando seguimiento...');
        if (S.jobActive) openStream();
      }
    } catch {
      S.ping = null;
      if (S.online) {
        S.online = false; line('ERR', 'Conexión a internet perdida. Pausando monitoreo...');
        if (S.es) { S.es.close(); S.es = null; }
      }
    }
    renderStatus();
  }
  setInterval(doPing, 7000);
  addEventListener('online', doPing); addEventListener('offline', doPing);

  // ---------- Permiso explícito ----------
  function askPermission() {
    if (S.permPending) return;
    S.permPending = true;
    line('PERMISO', '¿Autorizar acceso al selector de archivos para cargar el paquete del juego? ([S] PERMITIR / [N] DENEGAR)');
    $('#perm').hidden = false;
  }
  function answerPermission(ok) {
    if (!S.permPending) return;
    S.permPending = false; $('#perm').hidden = true;
    if (ok) { line('INFO', 'Permiso concedido. Abriendo selector de archivos...'); fileIn.click(); }
    else line('WARN', 'Permiso denegado por el usuario. Selector de archivos bloqueado.');
  }
  $('#permYes').onclick = () => answerPermission(true);
  $('#permNo').onclick = () => answerPermission(false);
  document.addEventListener('keydown', e => {
    if (!S.permPending || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if ((k === 's' || k === 'n') && (document.activeElement !== cmd || !cmd.value)) { e.preventDefault(); answerPermission(k === 's'); }
  });

  // ---------- Login (Device Flow) ----------
  async function api(path, opt) {
    const r = await fetch(path, opt); let d = {}; try { d = await r.json(); } catch {}
    return { ok: r.ok, status: r.status, d };
  }
  async function login() {
    if (S.loggedIn) return line('INFO', `Ya hay una sesión activa: @${S.login}. Usa "logout" para cambiar de cuenta.`);
    if (!S.cfg.clientIdConfigured) return line('ERR', 'GITHUB_CLIENT_ID no está configurado en el servidor.');
    clearTimeout(S.loginPoll);
    const r = await api('/api/auth/device/start', { method: 'POST' });
    if (!r.ok) return line('ERR', r.d.error || 'No se pudo iniciar el login con GitHub.');
    const a = document.createElement('a'); a.href = r.d.verification_uri; a.target = '_blank'; a.rel = 'noopener'; a.textContent = r.d.verification_uri;
    raw('[INFO] Abre ', a, ` e ingresa el código: ${r.d.user_code}`);
    line('INFO', `Esperando autorización en GitHub (expira en ${Math.round(r.d.expires_in / 60)} min)...`);
    let wait = Math.max(5, r.d.interval) * 1000;
    const tick = async () => {
      let p; try { p = await api('/api/auth/device/poll', { method: 'POST' }); } catch { S.loginPoll = setTimeout(tick, wait); return; }
      const st = p.d.status;
      if (st === 'ok') {
        S.loggedIn = true; S.login = p.d.login; renderStatus();
        line('INFO', `Sesión iniciada. Cuenta de GitHub conectada: @${S.login}`);
        line('INFO', 'Para cerrar sesión o cambiar de cuenta escribe "logout" (o pulsa [X] LOGOUT).');
      } else if (st === 'pending') S.loginPoll = setTimeout(tick, wait);
      else if (st === 'slow_down') { wait += 5000; S.loginPoll = setTimeout(tick, wait); }
      else if (st === 'expired') line('WARN', 'El código expiró. Escribe "login" para generar uno nuevo.');
      else if (st === 'denied') line('WARN', 'Autorización denegada en GitHub.');
      else line('ERR', p.d.error || 'Error durante el login.');
    };
    S.loginPoll = setTimeout(tick, wait);
  }
  async function logout() {
    clearTimeout(S.loginPoll);
    await api('/api/auth/logout', { method: 'POST' });
    S.loggedIn = false; S.login = null; renderStatus();
    line('INFO', 'Sesión cerrada. Escribe "login" para conectar otra cuenta de GitHub.');
  }

  // ---------- Subida con progreso real ----------
  function upload() {
    if (S.jobActive) return line('WARN', 'Ya hay una compilación en curso.');
    if (!S.loggedIn) return line('WARN', 'Primero inicia sesión con GitHub ("login").');
    askPermission();
  }
  fileIn.addEventListener('change', () => {
    const f = fileIn.files[0]; fileIn.value = '';
    if (!f) return line('INFO', 'No se seleccionó ningún archivo.');
    if (!/\.(zip|7z)$/i.test(f.name)) return line('ERR', 'Formato no admitido. Usa .zip (o .7z si está disponible).');
    if (/\.7z$/i.test(f.name) && !S.cfg.has7z) return line('WARN', 'Formato .7z no disponible en este entorno; por favor sube un archivo .zip.');
    startBuild(f);
  });
  const bar = p => '[' + '#'.repeat(Math.floor(p / 5)) + '-'.repeat(20 - Math.floor(p / 5)) + ']';
  function startBuild(f) {
    if (S.jobActive) return line('WARN', 'Ya hay una compilación en curso.');
    S.lastFile = f; S.jobActive = true; S.phase = 'subiendo'; renderStatus();
    const row = line('UPLOAD', `Subiendo paquete del juego... 0% ${bar(0)}`);
    const fd = new FormData(); fd.append('appName', f.name.replace(/\.(zip|7z)$/i, '')); fd.append('game', f);
    const xhr = new XMLHttpRequest(); let last = -1;
    xhr.open('POST', '/api/build');
    xhr.upload.onprogress = e => {
      if (!e.lengthComputable) return;
      const p = Math.floor(e.loaded / e.total * 100);
      if (p !== last) { last = p; row.textContent = `[UPLOAD] Subiendo paquete del juego... ${p}% ${bar(p)}`; }
    };
    const abort = m => { S.jobActive = false; S.phase = 'error'; renderStatus(); line('ERR', m); line('INFO', 'Escribe "retry" o pulsa [R] REINTENTAR.'); };
    xhr.onerror = () => abort('Falló la subida (red). ');
    xhr.onload = () => {
      let d = {}; try { d = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status !== 200) return abort(d.error || `Error del servidor (${xhr.status}).`);
      row.textContent = `[UPLOAD] Subiendo paquete del juego... 100% ${bar(100)}`;
      line('INFO', 'Subida completada. Seguimiento en tiempo real iniciado.');
      S.jobId = d.jobId; S.lastId = -1; openStream();
    };
    xhr.send(fd);
  }

  // ---------- Stream del job ----------
  function openStream() {
    if (S.es) S.es.close();
    const es = new EventSource(`/api/jobs/${S.jobId}/events?from=${S.lastId + 1}`); S.es = es;
    const on = (t, fn) => es.addEventListener(t, e => { S.lastId = +e.lastEventId; fn(JSON.parse(e.data)); });
    on('log', d => line(d.lvl, d.msg));
    on('state', d => {
      S.phase = d.phase; renderStatus();
      if (d.phase === 'building') startTimer(d.buildStartedAt);
    });
    on('done', d => { stopTimer(); showApk(d); });
    on('fail', () => { stopTimer(); S.phase = 'error'; renderStatus(); line('INFO', 'Escribe "retry" o pulsa [R] REINTENTAR para volver a intentarlo.'); });
    on('stats', d => { if (d.unavailable) setStats(null); else setStats(d); });
    on('end', () => { es.close(); if (S.es === es) S.es = null; S.jobActive = false; if (S.phase !== 'error') { S.phase = 'listo'; renderStatus(); } });
  }
  function showApk(d) {
    const dash = '-'.repeat(56);
    const a = document.createElement('a'); a.href = d.url; a.download = d.name; a.textContent = '[ DESCARGAR APK ]';
    line('', dash); line('', ' APK LISTO PARA DESCARGAR'); line('', ` Archivo : ${d.name}`);
    line('', ` Tamaño  : ~${fmtSize(d.size)}`); raw(' Descarga: ', a, ` (${d.url})`); line('', dash);
  }

  // ---------- Reloj ~01:30 ----------
  function startTimer(startedAt) {
    stopTimer(true); S.buildStart = startedAt || Date.now(); S.overtimeLogged = false;
    $('#timer').hidden = false; line('BUILD', 'Reloj de compilación iniciado (estimado 01:30).');
    const tick = () => {
      const el = Math.max(0, Math.floor((Date.now() - S.buildStart) / 1000));
      let t;
      if (el <= BUILD_EST) t = `[BUILD] Transcurrido ${mmss(el)} | Restante estimado ${mmss(BUILD_EST - el)} (de 01:30)`;
      else {
        t = `[BUILD] Tiempo extra de compilación en curso (${mmss(el)})... esperando respuesta de GitHub`;
        if (!S.overtimeLogged) { S.overtimeLogged = true; line('BUILD', 'Se superó el estimado de 01:30; GitHub sigue compilando. Esperando...'); }
      }
      $('#timer').textContent = t + (S.online ? '' : ' [PAUSADO: sin conexión]');
    };
    tick(); S.timer = setInterval(tick, 1000);
  }
  function stopTimer(silent) {
    if (!S.timer) return;
    clearInterval(S.timer); S.timer = null; $('#timer').hidden = true;
    if (!silent) line('BUILD', `Tiempo total de compilación: ${mmss((Date.now() - S.buildStart) / 1000)}.`);
  }

  // ---------- Comandos ----------
  const HELP = ['Comandos disponibles:', '  login   - iniciar sesión con tu cuenta de GitHub (Device Flow)',
    '  logout  - cerrar sesión / cambiar de cuenta', '  subir   - solicitar permiso y cargar paquete .zip/.7z y compilar',
    '  retry   - reintentar con el último paquete', '  clear   - limpiar log (el encabezado permanece)', '  status  - estado actual'];
  const CMDS = {
    login, logout, subir: upload, upload, clear: () => { logEl.replaceChildren(); },
    help: () => HELP.forEach(l => line('', l)),
    status: () => line('INFO', `Sesión: ${S.loggedIn ? '@' + S.login : 'ninguna'} | Fase: ${S.phase} | Ping: ${S.ping ?? '--'} ms`),
    retry: () => S.lastFile ? (line('INFO', 'Reintentando con el último paquete...'), startBuild(S.lastFile)) : line('WARN', 'No hay paquete previo. Usa "subir".'),
  };
  function run(c) {
    c = c.trim().toLowerCase(); if (!c) return;
    if (S.permPending && (c === 's' || c === 'n')) return answerPermission(c === 's');
    line('', 'C:\\> ' + c);
    (CMDS[c] || (() => line('WARN', `Comando desconocido: "${c}". Escribe "help".`)))();
  }
  $('#actions').addEventListener('click', e => { const c = e.target.dataset && e.target.dataset.cmd; if (c) { e.target.blur(); CMDS[c](); } });
  cmd.addEventListener('keydown', e => { if (e.key === 'Enter') { const v = cmd.value; cmd.value = ''; run(v); } });

  // ---------- Arranque ----------
  (async () => {
    line('INFO', 'KILN iniciado. Escribe "help" para ver los comandos.');
    try { S.cfg = (await api('/api/config')).d; } catch {}
    if (!S.cfg.has7z) line('INFO', 'Formato .7z no disponible en este servidor; se aceptan archivos .zip.');
    const me = (await api('/api/me')).d;
    if (me.loggedIn) { S.loggedIn = true; S.login = me.login; line('INFO', `Sesión activa: cuenta de GitHub @${me.login}. Usa "logout" para cambiar de cuenta.`); }
    else line('INFO', 'Sin sesión. Escribe "login" para conectar tu cuenta de GitHub.');
    renderStatus(); doPing(); loadStats(); setInterval(loadStats, 30000); cmd.focus();
  })();
})();

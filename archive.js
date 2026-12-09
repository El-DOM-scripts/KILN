'use strict';
const fs = require('fs'), path = require('path');
const { execFile, spawnSync } = require('child_process');
const AdmZip = require('adm-zip');

const MAX_FILES = 20000;
const MAX_BYTES = (+process.env.MAX_UNPACKED_MB || 600) * 1024 * 1024;
const IGNORED = new Set(['__MACOSX', '.DS_Store', 'Thumbs.db']);

let sevenBin;
function find7z() {
  if (sevenBin !== undefined) return sevenBin;
  sevenBin = null;
  for (const b of ['7z', '7zz', '7za']) {
    const r = spawnSync(b, [], { stdio: 'ignore' });
    if (!r.error) { sevenBin = b; break; }
  }
  return sevenBin;
}
const has7z = () => !!find7z();

// Anti Zip Slip: resuelve y valida que el destino quede dentro de root
function safeTarget(root, name) {
  if (name.includes('\0')) throw new Error('Nombre de entrada inválido');
  const n = name.replace(/\\/g, '/');
  if (n.startsWith('/') || /^[a-zA-Z]:/.test(n)) throw new Error(`Ruta absoluta rechazada: ${name}`);
  const target = path.resolve(root, n);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`Intento de Zip Slip rechazado: ${name}`);
  return target;
}

function extractZip(file, dest) {
  const root = path.resolve(dest);
  const entries = new AdmZip(file).getEntries();
  if (entries.length > MAX_FILES) throw new Error('El archivo contiene demasiados ficheros');
  let declared = 0;
  for (const e of entries) declared += e.header.size;
  if (declared > MAX_BYTES) throw new Error('El contenido descomprimido supera el límite permitido');
  let real = 0;
  for (const e of entries) {
    const top = e.entryName.split(/[\\/]/)[0];
    if (IGNORED.has(top)) continue;
    const target = safeTarget(root, e.entryName);
    if (e.isDirectory) { fs.mkdirSync(target, { recursive: true }); continue; }
    const data = e.getData();
    real += data.length;
    if (real > MAX_BYTES) throw new Error('El contenido descomprimido supera el límite permitido');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
}

function* walk(dir, rel = '') {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name), r = rel ? rel + '/' + e.name : e.name;
    if (e.isSymbolicLink()) { yield { full, rel: r, link: true }; continue; }
    if (e.isDirectory()) yield* walk(full, r); else yield { full, rel: r };
  }
}

function extract7z(file, dest) {
  const bin = find7z();
  if (!bin) throw new Error('Formato .7z no disponible en este entorno');
  return new Promise((resolve, reject) => {
    execFile(bin, ['x', '-y', '-bd', `-o${dest}`, file], { timeout: 120000, maxBuffer: 8 << 20 }, (err) => {
      if (err) return reject(new Error('Fallo al extraer .7z: ' + err.message));
      try {
        const root = fs.realpathSync(dest); let n = 0, bytes = 0;
        for (const f of walk(dest)) {
          if (f.link) { fs.rmSync(f.full, { force: true }); continue; } // sin symlinks
          const real = fs.realpathSync(f.full);
          if (!real.startsWith(root + path.sep)) throw new Error('Ruta fuera del directorio temporal (Zip Slip)');
          n++; bytes += fs.statSync(f.full).size;
          if (n > MAX_FILES || bytes > MAX_BYTES) throw new Error('El contenido descomprimido supera el límite permitido');
        }
        resolve();
      } catch (e) { reject(e); }
    });
  });
}

async function extract(file, ext, dest) {
  if (ext === '.7z') return extract7z(file, dest);
  return extractZip(file, dest);
}

function findShallow(root) {
  const q = [root];
  while (q.length) {
    const d = q.shift();
    if (fs.existsSync(path.join(d, 'index.html'))) return d;
    for (const e of fs.readdirSync(d, { withFileTypes: true }))
      if (e.isDirectory() && !IGNORED.has(e.name) && e.name !== 'node_modules') q.push(path.join(d, e.name));
  }
  return null;
}

// Normaliza carpeta raíz única y localiza index.html
function normalizeRoot(dir, warn, info) {
  let root = dir;
  for (;;) {
    const items = fs.readdirSync(root).filter(n => !IGNORED.has(n));
    if (items.includes('index.html')) break;
    if (items.length === 1 && fs.statSync(path.join(root, items[0])).isDirectory()) { root = path.join(root, items[0]); continue; }
    break;
  }
  if (root !== dir) info(`Estructura normalizada: carpeta raíz "${path.relative(dir, root)}" aplanada.`);
  if (!fs.existsSync(path.join(root, 'index.html'))) {
    const found = findShallow(root);
    if (found) { warn(`index.html no está en la raíz; se encontró en "${path.relative(dir, found)}". Se usará esa carpeta como raíz.`); root = found; }
    else warn('No se encontró index.html en el paquete. La app podría abrir en blanco.');
  }
  return root;
}

function pack(root, out) {
  const zip = new AdmZip(); let files = 0, bytes = 0;
  for (const f of walk(root)) {
    if (f.link || f.rel.split('/').some(p => IGNORED.has(p))) continue;
    const dir = path.posix.dirname(f.rel);
    zip.addLocalFile(f.full, dir === '.' ? '' : dir);
    files++; bytes += fs.statSync(f.full).size;
  }
  zip.writeZip(out);
  return { files, bytes };
}

module.exports = { has7z, extract, normalizeRoot, pack, safeTarget };

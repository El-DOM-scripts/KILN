'use strict';
// Prueba rápida: Zip Slip, normalización de carpeta raíz y empaquetado
const fs = require('fs'), os = require('os'), path = require('path'), AdmZip = require('adm-zip');
const A = require('./archive');
(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-t-'));
  const good = new AdmZip(); good.addFile('mi-juego/index.html', Buffer.from('<html></html>')); good.addFile('mi-juego/js/a.js', Buffer.from('1'));
  good.writeZip(path.join(tmp, 'good.zip'));
  const dest = path.join(tmp, 'o'); fs.mkdirSync(dest);
  await A.extract(path.join(tmp, 'good.zip'), '.zip', dest);
  const root = A.normalizeRoot(dest, m => console.log('WARN', m), m => console.log('INFO', m));
  console.assert(fs.existsSync(path.join(root, 'index.html')), 'normalización falló');
  console.log('pack:', A.pack(root, path.join(tmp, 'g.zip')));
  for (const bad of ['../../evil.txt', '/etc/evil.txt', 'a/../../../evil.txt', 'C:\\evil.txt']) {
    try { A.safeTarget(path.resolve(tmp, 'o'), bad); console.log('FALLO: no bloqueado', bad); process.exit(1); }
    catch (e) { console.log('Bloqueado OK:', bad); }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
})();

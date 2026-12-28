// Generated station logo (name on a plain colour, drawn by the page): an ordinary slide/logo.jpg plus a marker
// mot/<PI>/.auto-logo.json { ver, ps8, color }. The logo counts as generated only while the file on disk is the
// one the marker describes: any other write (upload, download, import) makes it a normal logo by itself.
import fs from 'node:fs';
import path from 'node:path';
import { slideVersion } from './slideImage.js';

const marker = (motDir) => path.join(motDir, '.auto-logo.json');

// { logo: a logo exists (covers left out), auto: it is the generated one, ps8, color }
export function autoLogoInfo(motDir) {
  const slideDir = path.join(motDir, 'slide');
  let logo = false;
  try { logo = fs.readdirSync(slideDir).some((f) => /\.(jpe?g|png|webp)$/i.test(f) && f !== 'cover.jpg'); } catch { /* no dir yet */ }
  try {
    const m = JSON.parse(fs.readFileSync(marker(motDir), 'utf8'));
    if (m.ver === slideVersion(fs.statSync(path.join(slideDir, 'logo.jpg')))) return { logo, auto: true, ps8: String(m.ps8 || ''), color: Number(m.color) || 0 };
  } catch { /* no marker / no logo.jpg */ }
  return { logo, auto: false };
}

// Called once the generated picture is in slide/logo.jpg
export function markAutoLogo(motDir, { ps8, color }) {
  const ver = slideVersion(fs.statSync(path.join(motDir, 'slide', 'logo.jpg')));
  const tmp = `${marker(motDir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ver, ps8: String(ps8 || '').slice(0, 16), color: Math.max(0, Math.trunc(Number(color)) || 0) }));
  fs.renameSync(tmp, marker(motDir));
}

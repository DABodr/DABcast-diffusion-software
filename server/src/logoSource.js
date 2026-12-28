// Picture a logo was made from, kept to change its framing later: mot/<PI>/source/<logo name> (bytes as received)
// + source/index.json { 'logo.jpg': '<version of slide/logo.jpg>' }. It counts only while the slide on disk is the one
// made from it (same rule as autoLogo.js): any other write of the logo makes it stale, and it is removed at the next change.
import fs from 'node:fs';
import path from 'node:path';
import { slideVersion } from './slideImage.js';

const NAME = /^logo(?:_\d+)?\.jpg$/i;
const dirOf = (motDir) => path.join(motDir, 'source');

function current(motDir) {
  const out = {};
  let index = {};
  try { index = JSON.parse(fs.readFileSync(path.join(dirOf(motDir), 'index.json'), 'utf8')) || {}; } catch { return out; }
  for (const [name, ver] of Object.entries(index)) {
    if (!NAME.test(name)) continue;
    try {
      if (slideVersion(fs.statSync(path.join(motDir, 'slide', name))) === ver && fs.existsSync(path.join(dirOf(motDir), name))) out[name] = ver;
    } catch { /* logo removed */ }
  }
  return out;
}

export const logoSources = (motDir) => Object.keys(current(motDir));
export const logoSourceFile = (motDir, name) => (NAME.test(name) && current(motDir)[name] ? path.join(dirOf(motDir), name) : null);

// Removes the pictures of logos deleted or replaced; `add` = { name, buf } of the logo just written in slide/
export function updateLogoSources(motDir, add = null) {
  const dir = dirOf(motDir);
  if (!add && !fs.existsSync(dir)) return;
  const index = current(motDir);
  if (add && NAME.test(add.name)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${add.name}.tmp`), add.buf);
    fs.renameSync(path.join(dir, `${add.name}.tmp`), path.join(dir, add.name));
    index[add.name] = slideVersion(fs.statSync(path.join(motDir, 'slide', add.name)));
  }
  for (const f of fs.readdirSync(dir)) {
    if (f !== 'index.json' && !index[f]) fs.unlinkSync(path.join(dir, f));
  }
  fs.writeFileSync(path.join(dir, 'index.tmp'), JSON.stringify(index));
  fs.renameSync(path.join(dir, 'index.tmp'), path.join(dir, 'index.json'));
}

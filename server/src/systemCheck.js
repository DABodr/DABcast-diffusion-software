// System information of the Sys. info dialog: operating system and the components DABcast relies on,
// with their installed version, the newest one the system's package sources offer (apt-cache policy,
// local, no network) and, for the ODR-mmbTools and dablin, the newest version published upstream
// (GitHub tags, informative only, cached). Read-only: dpkg-query / apt-cache / reading files, never an
// ODR program started. Pure parsing functions are exported for the tests.

import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { compareVersions } from './autoUpdate.js';

// role: required = DABcast cannot run a multiplex without it; recommended = a feature needs it
// (player, LUFS, a source type); optional = only for a given setup (local SDR output).
export const COMPONENTS = [
  { group: 'ODR-mmbTools', name: 'ODR-DabMux', pkg: 'odr-dabmux', bin: 'odr-dabmux', role: 'required', upstream: 'Opendigitalradio/ODR-DabMux' },
  { group: 'ODR-mmbTools', name: 'ODR-AudioEnc', pkg: 'odr-audioenc', bin: 'odr-audioenc', role: 'required', upstream: 'Opendigitalradio/ODR-AudioEnc' },
  { group: 'ODR-mmbTools', name: 'ODR-PadEnc', pkg: 'odr-padenc', bin: 'odr-padenc', role: 'required', upstream: 'Opendigitalradio/ODR-PadEnc' },
  { group: 'ODR-mmbTools', name: 'ODR-DabMod', pkg: 'odr-dabmod', bin: 'odr-dabmod', role: 'optional', upstream: 'Opendigitalradio/ODR-DabMod', note: 'local SDR output (HackRF…)' },
  { group: 'Stream sources (GStreamer)', name: 'GStreamer base', pkg: 'gstreamer1.0-plugins-base', role: 'required' },
  { group: 'Stream sources (GStreamer)', name: 'GStreamer good (HTTP)', pkg: 'gstreamer1.0-plugins-good', role: 'required', note: 'HTTP / Icecast streams' },
  { group: 'Stream sources (GStreamer)', name: 'GStreamer bad (HLS)', pkg: 'gstreamer1.0-plugins-bad', role: 'recommended', note: 'HLS streams, AAC' },
  { group: 'Stream sources (GStreamer)', name: 'GStreamer ugly (MP3)', pkg: 'gstreamer1.0-plugins-ugly', role: 'recommended' },
  { group: 'Stream sources (GStreamer)', name: 'GStreamer libav', pkg: 'gstreamer1.0-libav', role: 'recommended', note: 'other codecs' },
  // odr-audioenc -v uses libvlc + the VLC plugins (vlc-plugin-base, a dependency of the odr-audioenc package),
  // never the vlc / cvlc program: checking 'vlc' showed VLC missing on installs where VLC mode works
  { group: 'Stream sources (VLC)', name: 'VLC', pkg: 'vlc-plugin-base', role: 'recommended', note: 'sources in VLC mode' },
  { group: 'Player, loudness, slides', name: 'dablin', pkg: 'dablin', bin: 'dablin', role: 'recommended', upstream: 'Opendigitalradio/dablin', note: 'web player, LUFS' },
  { group: 'Player, loudness, slides', name: 'socat', pkg: 'socat', bin: 'socat', role: 'optional', note: 'Dablin window (ETI monitoring output)' },
  { group: 'Player, loudness, slides', name: 'ffmpeg', pkg: 'ffmpeg', bin: 'ffmpeg', role: 'recommended', note: 'web player, LUFS' },
  { group: 'Player, loudness, slides', name: 'ImageMagick', pkg: 'imagemagick', alt: ['imagemagick-7.q16', 'imagemagick-6.q16'], bin: 'convert', role: 'required', note: 'slides and logos' },
  { group: 'SDR (optional)', name: 'HackRF tools', pkg: 'hackrf', bin: 'hackrf_info', role: 'optional' },
  { group: 'SDR (optional)', name: 'SoapySDR', pkg: 'soapysdr-tools', bin: 'SoapySDRUtil', role: 'optional' },
  { group: 'SRT output (optional)', name: 'SRT tools', pkg: 'srt-tools', bin: 'srt-live-transmit', role: 'optional', note: 'EDI over SRT output' },
];

// /etc/os-release → { name, id, version, codename }
export function parseOsRelease(text) {
  const v = {};
  for (const line of String(text || '').split('\n')) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) v[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  return { name: v.PRETTY_NAME || v.NAME || null, id: v.ID || null, version: v.VERSION_ID || null, codename: v.VERSION_CODENAME || null };
}

// `LC_ALL=C apt-cache policy p1 p2…` → Map pkg → { installed, candidate } ('(none)' → null)
export function parseAptPolicy(text) {
  const out = new Map();
  let cur = null;
  for (const line of String(text || '').split('\n')) {
    const head = /^(\S[^:\s]*):\s*$/.exec(line);
    if (head) { cur = { installed: null, candidate: null }; out.set(head[1], cur); continue; }
    if (!cur) continue;
    const m = /^\s+(Installed|Candidate):\s*(\S+)/.exec(line);
    if (m) cur[m[1] === 'Installed' ? 'installed' : 'candidate'] = m[2] === '(none)' ? null : m[2];
  }
  return out;
}

// `dpkg-query -W -f='${Package}\t${db:Status-Abbrev}\t${Version}\n' p1 p2…` → Map pkg → installed version
// (fast: reads the dpkg database only; 'ii' = installed)
export function parseDpkgQuery(text) {
  const out = new Map();
  for (const line of String(text || '').split('\n')) {
    const [pkg, st, ver] = line.split('\t');
    if (pkg && ver && /^ii/.test(st || '')) out.set(pkg.replace(/:.*$/, ''), ver.trim());
  }
  return out;
}

// Debian version → upstream part: "7:5.1.9-0+deb12u1" → "5.1.9", "5.1.0+ds-1~bpo12+1" → "5.1.0"
export function upstreamOf(debVersion) {
  if (!debVersion) return null;
  const m = /^(?:\d+:)?(\d+(?:\.\d+)*)/.exec(String(debVersion));
  return m ? m[1] : null;
}

// Newest X.Y[.Z] among tag names (v5.5.1, 5.5.0, dablin 1.16.0…), pre-releases ignored
export function newestTag(names) {
  let best = null;
  for (const n of names || []) {
    const m = /^v?(\d+\.\d+(?:\.\d+)?)$/.exec(String(n).trim());
    if (m && (!best || compareVersions(m[1], best) > 0)) best = m[1];
  }
  return best;
}

// Status of one component: ok | update | source | present | missing | absent (optional / recommended not installed)
// present = its program is on the system but no package says so (installed by hand into /usr/bin…)
export function componentStatus({ role, installed, candidate, sourceBuild, binFound }) {
  if (!installed && sourceBuild) return 'source';
  if (!installed && binFound) return 'present';
  if (!installed) return role === 'required' ? 'missing' : 'absent';
  if (candidate && candidate !== installed) return 'update';
  return 'ok';
}

const run = (cmd, args, timeout = 8000) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, env: { ...process.env, LC_ALL: 'C', LANG: 'C' }, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => resolve(err && !stdout ? '' : String(stdout || '')));
});
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const findBin = (b) => (process.env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':').concat(['/usr/local/bin', '/usr/bin'])
  .map((d) => `${d}/${b}`).find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || null;

// Upstream versions (GitHub tags), cached 12 h; a failure keeps the last value (never blocks the dialog)
const UPSTREAM_TTL_MS = 12 * 3600 * 1000;
const upstreamCache = new Map();   // repo → { at, version }
async function upstreamVersion(repo, fetchImpl = globalThis.fetch) {
  const c = upstreamCache.get(repo);
  if (c && Date.now() - c.at < UPSTREAM_TTL_MS) return c.version;
  try {
    const r = await fetchImpl(`https://api.github.com/repos/${repo}/tags?per_page=30`, {
      headers: { 'User-Agent': 'DABcast', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const version = newestTag((await r.json()).map((t) => t.name));
    upstreamCache.set(repo, { at: Date.now(), version });
    return version;
  } catch {
    if (c) upstreamCache.set(repo, { ...c, at: Date.now() - UPSTREAM_TTL_MS + 600000 });   // retry in 10 min
    return c?.version || null;
  }
}

// Whole report, cached 10 min (the dialog refreshes every 2 s: only the first call does the work)
const REPORT_TTL_MS = 10 * 60 * 1000;
let report = null, reportAt = 0, inFlight = null;
export async function systemReport({ force = false } = {}) {
  if (!force && report && Date.now() - reportAt < REPORT_TTL_MS) return report;
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const osr = parseOsRelease(readText('/etc/os-release'));
    const arch = (await run('dpkg', ['--print-architecture'], 3000)).trim() || ({ x64: 'amd64', arm64: 'arm64', arm: 'armhf' }[os.arch()] || os.arch());
    const model = readText('/proc/device-tree/model').replace(/\0/g, '').trim() || null;
    const pkgs = [...new Set(COMPONENTS.flatMap((c) => [c.pkg, ...(c.alt || [])]))];
    // apt-cache rebuilds its cache in memory when not run as root: seconds on a busy Pi, and killed at the
    // timeout it prints nothing (buffered output) — so the installed versions come from dpkg-query first.
    const [policyText, dpkgText] = await Promise.all([
      run('apt-cache', ['policy', ...pkgs], 30000),
      run('dpkg-query', ['-W', '-f=${Package}\t${db:Status-Abbrev}\t${Version}\n', ...pkgs], 8000),
    ]);
    const policy = parseAptPolicy(policyText);
    const dpkg = parseDpkgQuery(dpkgText);
    let listsAt = null;
    try {
      for (const f of fs.readdirSync('/var/lib/apt/lists')) {
        const t = fs.statSync(`/var/lib/apt/lists/${f}`).mtimeMs;
        if (!listsAt || t > listsAt) listsAt = t;
      }
    } catch { /* not a Debian-like system */ }
    const upstream = new Map(await Promise.all([...new Set(COMPONENTS.filter((c) => c.upstream).map((c) => c.upstream))]
      .map(async (repo) => [repo, await upstreamVersion(repo)])));
    const components = COMPONENTS.map((c) => {
      const p = [c.pkg, ...(c.alt || [])].map((n) => ({ n, ...(policy.get(n) || {}), installed: policy.get(n)?.installed || dpkg.get(n) || null }))
        .find((x) => x.installed) || { n: c.pkg, ...(policy.get(c.pkg) || {}) };
      const path = c.bin ? findBin(c.bin) : null;
      const sourceBuild = Boolean(path && path.startsWith('/usr/local/'));
      const up = c.upstream ? upstream.get(c.upstream) : null;
      const mine = upstreamOf(p.installed);
      return {
        group: c.group, name: c.name, role: c.role, note: c.note || null, package: p.n,
        installed: p.installed || null, candidate: p.candidate || null, path, sourceBuild,
        upstream: up || null, upstreamNewer: Boolean(up && mine && compareVersions(up, mine) > 0),
        // no package database answered at all: a component without a program to look for is unknown, not missing
        status: (!policy.size && !dpkg.size && !path) ? 'unknown'
          : componentStatus({ role: c.role, installed: p.installed, candidate: p.candidate, sourceBuild, binFound: Boolean(path) }),
      };
    });
    report = {
      os: { ...osr, arch, kernel: os.release(), model },
      aptListsAt: listsAt ? new Date(listsAt).toISOString() : null,
      aptOk: policy.size > 0,   // false: apt-cache gave no answer (available versions unknown)
      components,
      at: new Date().toISOString(),
    };
    reportAt = Date.now();
    return report;
  })().finally(() => { inFlight = null; });
  return inFlight;
}

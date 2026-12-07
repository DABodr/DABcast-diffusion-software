import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseOsRelease, parseAptPolicy, parseDpkgQuery, upstreamOf, newestTag, componentStatus, COMPONENTS } from '../src/systemCheck.js';

describe('systemCheck — operating system', () => {
  it('reads PRETTY_NAME, id, version and codename of /etc/os-release', () => {
    const r = parseOsRelease('PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nNAME="Debian GNU/Linux"\nVERSION_ID="13"\nVERSION_CODENAME=trixie\nID=debian\n');
    assert.deepEqual(r, { name: 'Debian GNU/Linux 13 (trixie)', id: 'debian', version: '13', codename: 'trixie' });
    assert.deepEqual(parseOsRelease(''), { name: null, id: null, version: null, codename: null });
  });
});

describe('systemCheck — apt-cache policy', () => {
  const text = `odr-dabmux:
  Installed: 5.1.0+ds-1~bpo12+1
  Candidate: 5.1.0+ds-1~bpo12+1
  Version table:
 *** 5.1.0+ds-1~bpo12+1 100
        100 /var/lib/dpkg/status
dablin:
  Installed: 1.14.0-2+b1
  Candidate: 1.16.1-1
  Version table:
     1.16.1-1 500
vlc:
  Installed: (none)
  Candidate: 3.0.21-1
`;
  it('gives the installed and candidate version of each package', () => {
    const p = parseAptPolicy(text);
    assert.deepEqual(p.get('odr-dabmux'), { installed: '5.1.0+ds-1~bpo12+1', candidate: '5.1.0+ds-1~bpo12+1' });
    assert.deepEqual(p.get('dablin'), { installed: '1.14.0-2+b1', candidate: '1.16.1-1' });
    assert.deepEqual(p.get('vlc'), { installed: null, candidate: '3.0.21-1' });
    assert.equal(p.get('ffmpeg'), undefined);   // unknown package: no entry
  });
});

describe('systemCheck — dpkg-query', () => {
  it('keeps installed packages only', () => {
    const d = parseDpkgQuery('odr-dabmux\tii \t5.1.0+ds-1~bpo12+1\nvlc\trc \t3.0.21-1\nffmpeg:arm64\tii \t7:5.1.9-0+deb12u1\n');
    assert.equal(d.get('odr-dabmux'), '5.1.0+ds-1~bpo12+1');
    assert.equal(d.get('vlc'), undefined);   // removed, config files only
    assert.equal(d.get('ffmpeg'), '7:5.1.9-0+deb12u1');
    assert.equal(parseDpkgQuery('').size, 0);
  });
});

describe('systemCheck — versions', () => {
  it('keeps the upstream part of a Debian version', () => {
    assert.equal(upstreamOf('5.1.0+ds-1~bpo12+1'), '5.1.0');
    assert.equal(upstreamOf('7:5.1.9-0+deb12u1'), '5.1.9');
    assert.equal(upstreamOf('8:6.9.11.60+dfsg-1.6+deb12u15'), '6.9.11.60');
    assert.equal(upstreamOf(null), null);
  });
  it('finds the newest release tag, pre-releases ignored', () => {
    assert.equal(newestTag(['v5.5.1', 'v5.5.0', 'v5.10.0-rc1', 'v4.4.1', 'next']), '5.5.1');
    assert.equal(newestTag(['1.16.1', '1.9.0', 'v1.15.0']), '1.16.1');
    assert.equal(newestTag([]), null);
  });
});

describe('systemCheck — status of a component', () => {
  it('ok / update / source build / missing / absent', () => {
    assert.equal(componentStatus({ role: 'required', installed: '1', candidate: '1' }), 'ok');
    assert.equal(componentStatus({ role: 'required', installed: '1', candidate: '2' }), 'update');
    assert.equal(componentStatus({ role: 'required', installed: null, candidate: null, sourceBuild: true }), 'source');
    assert.equal(componentStatus({ role: 'required', installed: null, candidate: '2' }), 'missing');
    assert.equal(componentStatus({ role: 'optional', installed: null, candidate: '2' }), 'absent');
    assert.equal(componentStatus({ role: 'recommended', installed: null, candidate: null }), 'absent');
    // program found but no package info (installed by hand, or apt gave no answer): never 'missing'
    assert.equal(componentStatus({ role: 'required', installed: null, candidate: null, binFound: true }), 'present');
  });
  it('lists the ODR-mmbTools, GStreamer, VLC, dablin, ffmpeg and ImageMagick', () => {
    const pkgs = COMPONENTS.map((c) => c.pkg);
    for (const p of ['odr-dabmux', 'odr-audioenc', 'odr-padenc', 'gstreamer1.0-plugins-good', 'vlc-plugin-base', 'dablin', 'ffmpeg', 'imagemagick']) assert.ok(pkgs.includes(p), p);
  });
});

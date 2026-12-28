import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const web = new URL('../../web/', import.meta.url);
const langs = fs.readdirSync(web).map((f) => /^i18n-([a-z]{2})\.js$/.exec(f)?.[1]).filter(Boolean);
const logOf = (code) => {
  let log;
  new Function('DABCAST_I18N', fs.readFileSync(new URL(`i18n-${code}.js`, web), 'utf8'))({ start: (d, o) => { log = o.log; } });
  return log;
};
const values = (s) => [...new Set(s.match(/\{\d+\}/g) || [])].sort();

describe('log lines translated in the page (section log of the language files)', () => {
  it('every language has the same lines, with the same values', () => {
    const keys = Object.keys(logOf('fr')).sort();
    assert.ok(keys.length > 100);
    for (const code of langs) {
      const log = logOf(code);
      assert.deepEqual(Object.keys(log).sort(), keys, code);
      for (const k of keys) assert.deepEqual(values(log[k]), values(k), `${code}: ${k}`);
    }
  });
});

# Interface translations — tools

Development tools only: nothing here is shipped in the .deb or the Docker image.

## How the translation works

- The English text written by `web/index.html`, `web/app.js` and `web/login.js` is the key.
- `web/i18n.js` (the engine) loads `web/i18n-<code>.js` (one dictionary per language) and translates what is displayed. The English text in the code never changes.
- The languages offered in *Settings › Language* are the `LANGS` line of `web/i18n.js`.
- Server messages shown in the page (red banner, form errors) are keys too. The log file stays in English; the lines written by DABcast (warnings, errors, main events) are translated when shown: section `log: { … }` of the language file, written by hand (same `{n}` rules).

A language file looks like this:

```js
DABCAST_I18N.start({
  "Settings": "Réglages",
  "{0} s ago": "il y a {0} s",          // {0}, {1}… = values kept as they are
}, {
  same: ["HE-AAC v2", …],               // kept in English on purpose (not reported as missing)
  patterns: (tr, D) => [ [/regexp/, replacement], … ],   // texts built from several pieces
});
```

## Setup

```sh
cd tools/i18n && npm install      # acorn (JavaScript parser), development only
```

## Add a language (example: Spanish)

1. **List the texts.** Run `node i18n.mjs todo es`.
   - It writes `todo-es.tsv`, one text per line: `English<TAB><TAB>where it is · fr: French wording`.
   - The French wording is a hint: French words were chosen short for the services table and the header.
2. **Translate the second column.**
   - Keep `{0}`, `{1}`… as they are. Only an English plural (`service{1}`) may be left out: `Dienst(e)`.
   - `=` keeps the English text on purpose (codes, product names).
   - Leave the column empty to translate later.
   - The file can go to a translator or to an AI, with these rules.
3. **Write the dictionary.** Run `node i18n.mjs apply es todo-es.tsv --name "Español"`.
   - This creates `web/i18n-es.js` and adds `es: 'Español'` to `LANGS` in `web/i18n.js`.
   - A line whose `{n}` differ between English and translation is refused and listed.
4. **Find what was missed.** Run `node i18n.mjs ui-check es --url http://127.0.0.1:9091 --user … --pass …`.
   - It opens every window of a running DABcast in a headless Chromium and lists the texts the dictionary does not translate.
   - These are the texts built at run time, which `todo` cannot see.
   - Use a test instance: it only opens windows, but it is a real session.
   - Station names, values and log lines show up too: put `=` on them.
5. **Translate the leftovers.** Translate `ui-es.tsv`, then run `apply` again. Repeat step 4 until only names and values are left.
6. **Hand-write the patterns.** Write the `patterns` of `web/i18n-es.js` for the texts glued together from pieces.
   - See `web/i18n-fr.js`: counts with plurals, `Title: value`.
   - Check the narrow widths: 1440, 1366, 1100 and 820 px, phone 390 px. Keep the words short in the services table and the header.

Nothing else is needed: the server serves any `web/i18n-<code>.js`, and `build.sh` minifies every one of them.

## Keep a language up to date

New interface text = new key. Until it is translated it is shown in English: nothing breaks.

```sh
node i18n.mjs status        # per language: translated, kept in English, missing
node i18n.mjs todo fr       # the missing ones → todo-fr.tsv, then apply
```

`status` also counts the keys that the extractor no longer finds. Most of them are texts built at run time: keep them.

## Cost

Only the chosen language is downloaded: about 50 kB compressed for the French file, once per page load. English loads no dictionary. The page uses about +1.5 ms of script a second ON AIR.

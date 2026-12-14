# Anna's Archive (BookOrbit plugin)

Request-source plugin for [BookOrbit](https://github.com/bookorbit/bookorbit). Single file (`index.mjs`), no dependencies, plugin API version 1, type `annas-archive`.

## Install
Settings > Server > Requests > Sources > install plugin, upload `index.mjs`, then add a source of type *Anna's Archive*. Or copy the file to `<appData>/plugins/indexers/annas-archive/index.mjs` and restart. Read the file first: a plugin runs inside the BookOrbit process.

## Source form
- **Base URL**: preferred mirror, `https://annas-archive.pk` by default.
- **Credential** (optional, stored encrypted): your member **secret key**, the one you get with a donation. Write it as is, nothing else. Without it, search works but every result is flagged VIP-only and a grab fails with an explanation.
- **Extra mirrors**: comma-separated, tried in order after the Base URL when one is unreachable (default `.gl` and `.gd`). A rejected key or a rate limit does not trigger failover.
- **Accepted formats**: epub, pdf, mobi, azw3 by default.

## Notes
- Searching by ISBN is supported.
- A mirror that answers 200 with a block page is not detected, so there is no failover in that case.

## Not verified against the live site
- Search is **HTML scraping** (Anna's Archive has no search API): a markup change breaks it, and the author is not extracted.
- Downloads use `GET /dyn/api/fast_download.json?md5=...&key=...`, whose response shape I have not checked live. Use the source's *Test* button, then try a real download.

## Develop
`node --test annas-archive/index.test.mjs`

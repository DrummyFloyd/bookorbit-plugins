# Z-Library (BookOrbit plugin)

Request-source plugin for [BookOrbit](https://github.com/bookorbit/bookorbit). Single file (`index.mjs`), no dependencies, plugin API version 1, type `zlibrary`.

## Install
Settings > Server > Requests > Sources > install plugin, upload `index.mjs`, then add a source of type *Z-Library*. Or copy the file to `<appData>/plugins/indexers/zlibrary/index.mjs` and restart. Read the file first: a plugin runs inside the BookOrbit process.

## Source form
- **Base URL**: your Z-Library domain, e.g. `https://z-library.sk`.
- **Credential** (stored encrypted), one of:
  - `<email>:<password>`: the plugin logs in itself and logs in again when the session expires.
  - `<remix_userid>:<remix_userkey>`: the two cookies of a logged-in browser session (`remix_userid` is numeric).
- **Extra mirrors**: comma-separated, tried in order after the Base URL when one is unreachable. A rejected login or a rate limit does not trigger failover.
- **Accepted formats**: epub, pdf, mobi, azw3 by default.

## Notes
- The session is kept in memory: after a restart the plugin logs in once more.
- With cookies only, an expired session cannot be renewed: put `<email>:<password>` instead.
- Searching by ISBN is supported. Downloads count against the account's daily quota (reported as `throttled`).

## Not verified against the live site
Endpoints come from public knowledge, not from calls made while writing: `POST /eapi/user/login`, `POST /eapi/book/search`, `GET /eapi/book/{id}/{hash}/file`, `GET /eapi/user/profile`. Use the source's *Test* button first.

## Develop
`node --test zlibrary/index.test.mjs`

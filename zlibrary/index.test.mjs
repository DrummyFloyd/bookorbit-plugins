import test from "node:test";
import assert from "node:assert/strict";
import plugin from "./index.mjs";

// Replica of BookOrbit's assertPluginShape (plugin-shape.ts, api version 1), including settings fields.
function assertShape(p, type) {
  assert.equal(p.apiVersion, 1);
  assert.equal(p.type, type);
  assert.match(p.type, /^[a-z0-9][a-z0-9-]{0,29}$/);
  assert.match(p.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  assert.ok(p.label.trim());
  assert.equal(typeof p.search, "function");
  assert.equal(typeof p.test, "function");
  for (const k of ["requiresCredential", "usesCategories", "seedsBack"]) assert.equal(typeof p[k], "boolean");
  assert.ok(p.mediaKinds.includes("ebook"));
  assert.equal(typeof p.resolveFile, "function");
  assert.equal(p.fetchTorrentFile, undefined);
  for (const f of p.settingsFields) {
    assert.match(f.key, /^[a-zA-Z][a-zA-Z0-9]{0,39}$/);
    if (f.options) {
      assert.equal(f.format, "list");
      const defaults = f.default.split(",").map((s) => s.trim().toLowerCase());
      assert.ok(defaults.every((d) => f.options.includes(d)));
      assert.ok(f.minItems <= f.options.length && defaults.length >= f.minItems);
    }
  }
}

let nextId = 0;
const sig = new AbortController().signal;
const query = { title: "Dune", isbn13: null, limit: 10 };
const fakeHost = (respond) => {
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      const r = await respond(url, init);
      return r instanceof Response ? r : Response.json(r);
    },
    fail: (failure, message) => Object.assign(new Error(message), { failure }),
    buildSearchText: (q) => q.title,
    logger: { log() {}, warn() {} },
  };
};
const origin = (c) => new URL(c.url).origin;

const config = ({ settings, ...over } = {}) => ({ id: ++nextId, baseUrl: "https://zlib.test/", credential: "111:abc", ...over, settings: { formats: "epub,pdf", ...settings } });
const router = (url) =>
  url.includes("/eapi/book/search")
    ? { books: [{ id: 5, hash: "h1", title: "Dune", author: "Herbert", extension: "EPUB", filesize: 1234, language: "english", year: 1965 }, { id: 6, hash: "h2", title: "Dune", extension: "lit" }] }
    : {};

test("shape is valid", () => assertShape(plugin, "zlibrary"));

test("search maps fields, filters formats, authenticates with cookies", async () => {
  const host = fakeHost(router);
  const out = await plugin.search(query, config(), host, sig);
  assert.equal(host.calls[0].init.headers.Cookie, "remix_userid=111; remix_userkey=abc");
  assert.equal(host.calls[0].init.body, "message=Dune&limit=10");
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].guid, out[0].format, out[0].sizeBytes, out[0].seeders, out[0].publishedAt], ["5/h1", "epub", 1234, null, "1965"]);
});

test("ISBN replaces the text query", async () => {
  const host = fakeHost(router);
  await plugin.search({ ...query, isbn13: "9780441013593" }, config(), host, sig);
  assert.match(host.calls[0].init.body, /message=9780441013593/);
});

test("errors map to failure codes; no credential is unauthorized", async () => {
  const st = (s) => fakeHost(() => new Response("", { status: s }));
  await assert.rejects(plugin.search(query, config(), st(401), sig), { failure: "unauthorized" });
  await assert.rejects(plugin.search(query, config(), st(429), sig), { failure: "throttled" });
  await assert.rejects(plugin.search(query, config(), st(502), sig), { failure: "unreachable" });
  await assert.rejects(plugin.search(query, config({ credential: null }), fakeHost(router), sig), { failure: "unauthorized" });
});

test("resolveFile returns the signed link and rejects exhausted quota", async () => {
  const ok = fakeHost(() => ({ file: { downloadLink: "https://dl.test/f?sig=1", extension: "epub", allowDownload: true } }));
  const f = await plugin.resolveFile({ guid: "5/h1", title: "Dune: A/B", sizeBytes: 9 }, config(), ok, sig);
  assert.equal(ok.calls[0].url, "https://zlib.test/eapi/book/5/h1/file");
  assert.deepEqual(f, { url: "https://dl.test/f?sig=1", fileName: "Dune A B.epub", sizeBytes: 9, format: "epub" });
  const spent = fakeHost(() => ({ file: { downloadLink: "https://dl.test/f", allowDownload: false } }));
  await assert.rejects(plugin.resolveFile({ guid: "5/h1", title: "x" }, config(), spent, sig), { failure: "throttled" });
});

test("test() succeeds, or fails without leaking the credential", async () => {
  assert.deepEqual(await plugin.test(config(), fakeHost(() => ({}))), { success: true });
  const bad = await plugin.test(config({ credential: "111:secretkey" }), fakeHost(() => new Response("", { status: 401 })));
  assert.equal(bad.success, false);
  assert.ok(!bad.error.includes("secretkey"));
});

test("mirrors: base URL first, falls over on a dead one, not on a rejection", async () => {
  const cfg = config({ settings: { mirrors: "https://zlib2.test/, https://zlib.test" } });
  const host = fakeHost((url) => (url.startsWith("https://zlib.test") ? new Response("", { status: 502 }) : router(url)));
  assert.equal((await plugin.search(query, cfg, host, sig)).length, 1);
  assert.deepEqual(host.calls.map(origin), ["https://zlib.test", "https://zlib2.test"]);
  const denied = fakeHost(() => new Response("", { status: 401 }));
  await assert.rejects(plugin.search(query, cfg, denied, sig), { failure: "unauthorized" });
  assert.equal(denied.calls.length, 1);
});

test("email/password: logs in, caches the session, relogs once when it is rejected", async () => {
  let logins = 0;
  let stale = false;
  const host = fakeHost((url, init) => {
    if (url.endsWith("/eapi/user/login")) {
      assert.equal(init.body, new URLSearchParams({ email: "me@x.org", password: "p;w:d=1" }).toString());
      return { user: { id: 9, remix_userkey: `k${++logins}` } };
    }
    if (stale && init.headers.Cookie.endsWith("k1")) return new Response("", { status: 401 });
    return router(url);
  });
  const cfg = config({ credential: "me@x.org:p;w:d=1" });
  await plugin.search(query, cfg, host, sig);
  await plugin.search(query, cfg, host, sig);
  assert.equal(logins, 1); // session cached
  stale = true;
  assert.equal((await plugin.search(query, cfg, host, sig)).length, 1);
  assert.equal(logins, 2);
  plugin.forget(cfg.id);
  await plugin.search(query, cfg, host, sig);
  assert.equal(logins, 3);
});

test("email/password: a refused login is unauthorized", async () => {
  await assert.rejects(plugin.search(query, config({ credential: "a@b.c:x" }), fakeHost(() => ({ success: 0 })), sig), { failure: "unauthorized" });
});

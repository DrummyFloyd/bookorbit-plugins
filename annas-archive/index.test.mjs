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

const config = (over = {}) => ({ id: ++nextId, baseUrl: "https://anna.test/", credential: "SECRETKEY", settings: {}, ...over });
const MD5 = "a".repeat(32);
const MD5B = "b".repeat(32);
const MD5C = "c".repeat(32);
const html = `<div><a href="/md5/${MD5}"><img src="c.jpg"></a><!--<a href="/md5/${MD5}" class="t">Dune &amp; Co</a>
<div>English [en], .epub, 1.5MB, 2020</div>--><a href="/md5/${MD5B}">Dune Messiah</a><div>French [fr], pdf, 800KB</div><a href="/md5/${MD5C}">Dune Lit</a><div>lit 1MB</div></div>`;
const router = (url) => (url.includes("/search?") ? new Response(html) : {});

test("shape is valid", () => assertShape(plugin, "annas-archive"));

test("search parses rows hidden in comments, filters formats, flags keyless as VIP", async () => {
  const host = fakeHost(router);
  const out = await plugin.search(query, config(), host, sig);
  assert.equal(host.calls[0].url, "https://anna.test/search?q=Dune&page=1");
  assert.deepEqual(out.map((r) => r.guid), [MD5, MD5B, MD5C]);
  assert.equal(out[0].title, "Dune & Co");
  assert.deepEqual([out[0].format, out[0].sizeBytes, out[0].language, out[0].vipOnly, out[0].infoUrl], ["epub", 1500000, "en", false, `https://anna.test/md5/${MD5}`]);
  assert.equal((await plugin.search(query, config({ credential: null }), fakeHost(router), sig))[0].vipOnly, true);
  const pdfOnly = await plugin.search(query, config({ settings: { formats: "pdf" } }), fakeHost(router), sig);
  assert.deepEqual(pdfOnly.map((r) => r.guid), [MD5B, MD5C]);
});

test("ISBN replaces the text query", async () => {
  const host = fakeHost(router);
  await plugin.search({ ...query, isbn13: "9780441013593" }, config(), host, sig);
  assert.match(host.calls[0].url, /q=9780441013593/);
});

test("resolveFile uses the member key, and fails without one", async () => {
  const host = fakeHost(() => ({ download_url: "https://cdn.test/x?s=1" }));
  const f = await plugin.resolveFile({ guid: MD5, title: "T", format: "pdf", sizeBytes: null }, config(), host, sig);
  assert.equal(host.calls[0].url, `https://anna.test/dyn/api/fast_download.json?md5=${MD5}&key=SECRETKEY`);
  assert.deepEqual(f, { url: "https://cdn.test/x?s=1", fileName: "T.pdf", sizeBytes: null, format: "pdf" });
  await assert.rejects(plugin.resolveFile({ guid: MD5, title: "T" }, config({ credential: null }), host, sig), { failure: "unauthorized" });
  await assert.rejects(plugin.resolveFile({ guid: MD5, title: "T" }, config(), fakeHost(() => ({ error: "Invalid secret key" })), sig), { failure: "error", message: /Invalid secret key/ });
});

test("test() succeeds, or reports the failure", async () => {
  assert.deepEqual(await plugin.test(config(), fakeHost(() => new Response("ok"))), { success: true });
  const bad = await plugin.test(config(), fakeHost(() => new Response("", { status: 502 })));
  assert.equal(bad.success, false);
});

test("mirrors: base URL first, then extras; falls over on a dead one, not on a rejection", async () => {
  const cfg = config({ settings: { mirrors: "https://m2.test" } });
  const host = fakeHost((url) => (url.startsWith("https://anna.test") ? new Response("", { status: 502 }) : router(url)));
  const out = await plugin.search(query, cfg, host, sig);
  assert.deepEqual(host.calls.map(origin), ["https://anna.test", "https://m2.test"]);
  assert.equal(out[0].infoUrl, `https://m2.test/md5/${MD5}`);
  const denied = fakeHost(() => new Response("", { status: 401 }));
  await assert.rejects(plugin.resolveFile({ guid: MD5, title: "T" }, cfg, denied, sig), { failure: "unauthorized" });
  assert.equal(denied.calls.length, 1);
  // default extra mirrors apply when the setting is absent
  const h2 = fakeHost(() => new Response("", { status: 502 }));
  await assert.rejects(plugin.search(query, config(), h2, sig), { failure: "unreachable" });
  assert.equal(h2.calls.length, 3);
});

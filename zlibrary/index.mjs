// Z-Library: BookOrbit indexer plugin handing BookOrbit a direct file URL.
const VERSION = "1.1.0"; // x-release-please-version

// Credential (encrypted by BookOrbit): "<email>:<password>" (the plugin logs in) or "<remix_userid>:<remix_userkey>" (browser cookies).
function parseCredential(raw) {
  const s = (raw ?? "").trim();
  const i = s.indexOf(":");
  if (i < 1) return null;
  const [a, b] = [s.slice(0, i), s.slice(i + 1)];
  return /^\d+$/.test(a) ? { zlib: { id: a, key: b } } : { login: { email: a, password: b } };
}

const csv = (v) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const urls = (v) => csv(v).map((s) => s.replace(/\/+$/, ""));
const settingsOf = (config) => ({
  formats: csv(config.settings?.formats).map((f) => f.toLowerCase()).filter(Boolean),
  mirrors: [...new Set([...urls(config.baseUrl), ...urls(config.settings?.mirrors)])],
});
const wantFormat = (s, ext) => !ext || !s.formats.length || s.formats.includes(String(ext).toLowerCase());

// One HTTP call; maps network and status failures to host.fail codes.
async function http(host, signal, url, init) {
  let res;
  try {
    res = await host.fetch(url, init);
  } catch (e) {
    if (e?.failure) throw e;
    if (e?.name === "TimeoutError" || signal?.aborted) throw host.fail("timeout", "request timed out or aborted");
    throw host.fail("unreachable", `unreachable: ${e?.message ?? e}`);
  }
  if (res.status === 401 || res.status === 403) throw host.fail("unauthorized", `rejected (HTTP ${res.status})`);
  if (res.status === 429) throw host.fail("throttled", "rate limited (HTTP 429)");
  if (res.status >= 500) throw host.fail("unreachable", `server error (HTTP ${res.status})`);
  if (!res.ok) throw host.fail("error", `HTTP ${res.status}`);
  return res;
}
async function json(res, host) {
  try {
    return await res.json();
  } catch {
    throw host.fail("error", "invalid JSON in response");
  }
}

// Tries each mirror in order. Moves on only when the mirror itself is dead; a rejected login or a rate
// limit would be the same on every mirror, so those stop here.
async function mirrored(host, signal, bases, path, init) {
  let last;
  for (const base of bases) {
    try {
      return { res: await http(host, signal, base + path, init), base };
    } catch (e) {
      if (e?.failure === "unauthorized" || e?.failure === "throttled") throw e;
      last = e;
      host.logger.warn(`zlibrary: mirror ${base} failed: ${e?.message ?? e}`);
    }
  }
  throw last ?? host.fail("error", "no mirror configured");
}

const cookies = (z) => ({ Cookie: `remix_userid=${z.id}; remix_userkey=${z.key}`, Accept: "application/json" });
const FORM = "application/x-www-form-urlencoded";

// Live sessions by indexer id; lost on restart, which just means one more login.
const sessions = new Map();

async function login(config, host, signal, { email, password }) {
  const { res } = await mirrored(host, signal, settingsOf(config).mirrors, "/eapi/user/login", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": FORM },
    body: new URLSearchParams({ email, password }).toString(),
  });
  const u = (await json(res, host)).user;
  if (!u?.id || !u?.remix_userkey) throw host.fail("unauthorized", "Z-Library login refused (wrong email or password?)");
  return { id: String(u.id), key: String(u.remix_userkey) };
}

// Runs a call with session cookies. With an email/password credential it logs in when there is no session,
// and once more if the session was rejected.
async function call(config, host, signal, path, build) {
  const bases = settingsOf(config).mirrors;
  const c = parseCredential(config.credential);
  const fresh = async () => {
    const z = await login(config, host, signal, c.login);
    sessions.set(config.id, z);
    return z;
  };
  const z = sessions.get(config.id) ?? c?.zlib ?? (c?.login ? await fresh() : null);
  if (!z) throw host.fail("unauthorized", 'credential must be "<email>:<password>" or "<remix_userid>:<remix_userkey>"');
  try {
    return await mirrored(host, signal, bases, path, build(z));
  } catch (e) {
    if (e?.failure !== "unauthorized" || !c.login) throw e;
    return mirrored(host, signal, bases, path, build(await fresh()));
  }
}

export default {
  apiVersion: 1,
  version: VERSION,
  update: { manifestUrl: "https://drummyfloyd.github.io/bookorbit-plugins/zlibrary/manifest.json", ed25519PublicKey: "Qf9YSZbvyxtrpiT28wnbgAp6Z7zF-xELnBnPSFruTRY" },
  type: "zlibrary",
  label: "Z-Library",
  requiresCredential: true,
  credentialKind: "apiKey",
  usesCategories: false,
  seedsBack: false,
  mediaKinds: ["ebook"],
  supportsIsbnSearch: true,
  baseUrlHint: "Your Z-Library domain. Credential: <email>:<password>, or <remix_userid>:<remix_userkey> from your browser cookies.",
  settingsFields: [
    { key: "mirrors", type: "string", format: "list", label: "Extra mirrors", hint: "Comma-separated, tried in order after the Base URL." },
    { key: "formats", type: "string", format: "list", label: "Accepted formats", options: ["epub", "pdf", "mobi", "azw3", "fb2", "djvu", "cbz", "cbr"], minItems: 1, default: "epub,pdf,mobi,azw3" },
  ],

  // Called when an operator changes the credential or URL: drop the cached session.
  forget(indexerId) {
    sessions.delete(indexerId);
  },

  async search(query, config, host, signal) {
    const s = settingsOf(config);
    const text = query.isbn13 || host.buildSearchText(query) || query.title;
    const { res } = await call(config, host, signal, "/eapi/book/search", (z) => ({
      method: "POST",
      headers: { ...cookies(z), "Content-Type": FORM },
      body: new URLSearchParams({ message: text, limit: String(query.limit) }).toString(),
    }));
    const data = await json(res, host);
    return (data.books ?? [])
      .filter((b) => b.id && b.hash && wantFormat(s, b.extension))
      .map((b) => ({
        guid: `${b.id}/${b.hash}`,
        title: b.title,
        bookTitle: b.title,
        author: b.author || undefined,
        format: b.extension ? String(b.extension).toLowerCase() : undefined,
        language: b.language || undefined,
        publishedAt: b.year ? String(b.year) : undefined,
        sizeBytes: Number(b.filesize) || null,
        seeders: null,
        leechers: null,
      }));
  },

  async test(config, host) {
    try {
      await call(config, host, undefined, "/eapi/user/profile", (z) => ({ headers: cookies(z) }));
      return { success: true };
    } catch (e) {
      return { success: false, error: e?.message ?? String(e) };
    }
  },

  // Asks for a fresh signed link; BookOrbit downloads it with no headers or cookies.
  async resolveFile(release, config, host, signal) {
    const { res, base } = await call(config, host, signal, `/eapi/book/${release.guid}/file`, (z) => ({ headers: cookies(z) }));
    const { file } = await json(res, host);
    // allowDownload is false once the account's daily quota is spent.
    if (!file?.downloadLink || file.allowDownload === false) throw host.fail("throttled", "Z-Library gave no download link (daily limit reached?)");
    const ext = String(file.extension || release.format || "epub").toLowerCase();
    const name = release.title.replace(/[\\/:*?"<>|\s]+/g, " ").trim();
    return { url: new URL(file.downloadLink, base).href, fileName: `${name}.${ext}`, sizeBytes: release.sizeBytes ?? null, format: ext };
  },
};

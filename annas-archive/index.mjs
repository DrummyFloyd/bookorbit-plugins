// Anna's Archive: BookOrbit indexer plugin handing BookOrbit a direct file URL (member key needed to download).
const VERSION = "1.0.0"; // x-release-please-version

const DEFAULT_URL = "https://annas-archive.pk";
const DEFAULT_MIRRORS = "https://annas-archive.gl,https://annas-archive.gd";

const csv = (v) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const urls = (v) => csv(v).map((s) => s.replace(/\/+$/, ""));
const settingsOf = (config) => ({
  formats: csv(config.settings?.formats).map((f) => f.toLowerCase()),
  mirrors: [...new Set([...urls(config.baseUrl), ...urls(config.settings?.mirrors ?? DEFAULT_MIRRORS)])],
});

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

// Tries each mirror in order. Moves on only when the mirror itself is dead; a rejected key or a rate
// limit would be the same on every mirror, so those stop here.
async function mirrored(host, signal, bases, path, init) {
  let last;
  for (const base of bases) {
    try {
      return { res: await http(host, signal, base + path, init), base };
    } catch (e) {
      if (e?.failure === "unauthorized" || e?.failure === "throttled") throw e;
      last = e;
      host.logger.warn(`annas-archive: mirror ${base} failed: ${e?.message ?? e}`);
    }
  }
  throw last ?? host.fail("error", "no mirror configured");
}

const strip = (s) =>
  s.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
const UNITS = { KB: 1e3, MB: 1e6, GB: 1e9 };

export default {
  apiVersion: 1,
  version: VERSION,
  update: { manifestUrl: "https://drummyfloyd.github.io/bookorbit-plugins/annas-archive/manifest.json", ed25519PublicKey: "Qf9YSZbvyxtrpiT28wnbgAp6Z7zF-xELnBnPSFruTRY" },
  type: "annas-archive",
  label: "Anna's Archive",
  requiresCredential: false,
  credentialKind: "apiKey",
  usesCategories: false,
  seedsBack: false,
  mediaKinds: ["ebook"],
  supportsIsbnSearch: true,
  defaultBaseUrl: DEFAULT_URL,
  baseUrlHint: "Preferred mirror. Credential (optional, needed to download): your member secret key.",
  settingsFields: [
    { key: "mirrors", type: "string", format: "list", label: "Extra mirrors", hint: "Comma-separated, tried in order after the Base URL.", default: DEFAULT_MIRRORS },
    { key: "formats", type: "string", format: "list", label: "Accepted formats", options: ["epub", "pdf", "mobi", "azw3", "fb2", "djvu", "cbz", "cbr"], minItems: 1, default: "epub,pdf,mobi,azw3" },
  ],

  // shortcut: scrapes Anna's HTML (no search API), so a markup change breaks it; upgrade if a JSON search endpoint appears.
  async search(query, config, host, signal) {
    const s = settingsOf(config);
    const text = query.isbn13 || host.buildSearchText(query) || query.title;
    const { res, base } = await mirrored(host, signal, s.mirrors, `/search?${new URLSearchParams({ q: text, page: "1" })}`, { headers: { Accept: "text/html" } });
    // Anna ships most result rows inside HTML comments for lazy loading.
    const html = (await res.text()).replace(/<!--|-->/g, "");
    const groups = new Map();
    for (const m of html.matchAll(/<a[^>]+href="\/md5\/([0-9a-f]{32})"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const md5 = m[1].toLowerCase();
      const g = groups.get(md5) ?? { md5, start: m.index, titles: [] };
      g.titles.push(strip(m[2]));
      groups.set(md5, g);
    }
    const all = [...groups.values()];
    const out = [];
    all.forEach((g, i) => {
      const info = strip(html.slice(g.start, all[i + 1]?.start ?? g.start + 4000));
      const title = g.titles.sort((a, b) => b.length - a.length)[0];
      const ext = info.match(/\b(epub|pdf|mobi|azw3|fb2|djvu|cbz|cbr)\b/i)?.[1].toLowerCase();
      if (!title || (ext && s.formats.length && !s.formats.includes(ext))) return;
      const size = info.match(/([\d.]+)\s?(KB|MB|GB)\b/i);
      out.push({
        guid: g.md5,
        title,
        bookTitle: title,
        format: ext,
        language: info.match(/\[([a-z]{2,3})\]/)?.[1],
        sizeBytes: size ? Math.round(parseFloat(size[1]) * UNITS[size[2].toUpperCase()]) : null,
        seeders: null,
        leechers: null,
        infoUrl: `${base}/md5/${g.md5}`,
        // Downloading needs a member key; flag it so an approver sees why a grab would fail.
        vipOnly: !config.credential,
      });
    });
    return out.slice(0, query.limit);
  },

  async test(config, host) {
    try {
      await mirrored(host, undefined, settingsOf(config).mirrors, "/", { headers: { Accept: "text/html" } });
      return { success: true };
    } catch (e) {
      return { success: false, error: e?.message ?? String(e) };
    }
  },

  // Asks for a fresh signed link with the member key; BookOrbit downloads it with no headers or cookies.
  async resolveFile(release, config, host, signal) {
    if (!config.credential) throw host.fail("unauthorized", "downloads need your Anna's Archive member secret key as the credential");
    const key = config.credential.trim();
    const { res } = await mirrored(host, signal, settingsOf(config).mirrors, `/dyn/api/fast_download.json?${new URLSearchParams({ md5: release.guid, key })}`, { headers: { Accept: "application/json" } });
    let d;
    try {
      d = await res.json();
    } catch {
      throw host.fail("error", "invalid JSON in response");
    }
    if (!d.download_url) throw host.fail("error", `Anna's Archive: ${d.error ?? "no download_url"}`);
    const ext = String(release.format || "epub").toLowerCase();
    const name = release.title.replace(/[\\/:*?"<>|\s]+/g, " ").trim();
    return { url: d.download_url, fileName: `${name}.${ext}`, sizeBytes: release.sizeBytes ?? null, format: ext };
  },
};

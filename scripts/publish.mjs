// Builds the update feed BookOrbit polls: dist/<type>/index.mjs + dist/<type>/manifest.json (signed).
// Usage: ED25519_PRIVATE_KEY="<pkcs8 pem>" node scripts/publish.mjs [outDir]
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const out = resolve(process.argv[2] ?? join(root, "dist"));
const pem = process.env.ED25519_PRIVATE_KEY;
if (!pem) throw new Error("ED25519_PRIVATE_KEY is not set");
const key = createPrivateKey(pem);

for (const dir of ["zlibrary", "annas-archive"]) {
  const file = join(root, dir, "index.mjs");
  const plugin = (await import(pathToFileURL(file).href)).default;
  const { manifestUrl, ed25519PublicKey } = plugin.update;
  // Same bytes BookOrbit hashes and verifies: the file decoded as UTF-8 text.
  const source = await readFile(file, "utf8");
  const manifest = {
    schemaVersion: 1,
    type: plugin.type,
    version: plugin.version,
    sourceUrl: new URL("index.mjs", manifestUrl).href,
    sha256: createHash("sha256").update(source).digest("hex"),
    signature: sign(null, Buffer.from(source), key).toString("base64"),
  };
  // Refuse to publish a feed the plugin's own embedded public key would reject.
  const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: ed25519PublicKey }, format: "jwk" });
  if (!verify(null, Buffer.from(source), pub, Buffer.from(manifest.signature, "base64"))) {
    throw new Error(`${plugin.type}: signature does not match the public key embedded in the plugin`);
  }
  await mkdir(join(out, plugin.type), { recursive: true });
  await writeFile(join(out, plugin.type, "index.mjs"), source);
  await writeFile(join(out, plugin.type, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`${plugin.type} ${plugin.version} -> ${manifest.sourceUrl}`);
}

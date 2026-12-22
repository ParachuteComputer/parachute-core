// What an app ships: the whole module, and an app that imports only `connect` (the door sheet tree-shaken away).
// Minified with `bun build --target=browser --minify`, then gzip -9. Run: bun run size
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const src = resolve(import.meta.dir, "../src/index.ts");
const dir = mkdtempSync(join(tmpdir(), "connect-size-"));
try {
  const entries = {
    "everything (dist/index.js)": src,
    "an app importing { connect }": join(dir, "app.ts"),
    "an app importing { connect, showDoorSheet }": join(dir, "app-sheet.ts"),
  };
  writeFileSync(entries["an app importing { connect }"], `export { connect } from ${JSON.stringify(src)};\n`);
  writeFileSync(entries["an app importing { connect, showDoorSheet }"], `export { connect, showDoorSheet } from ${JSON.stringify(src)};\n`);
  for (const [label, entry] of Object.entries(entries)) {
    const out = await Bun.build({ entrypoints: [entry], target: "browser", format: "esm", minify: true });
    if (!out.success) throw new Error(out.logs.join("\n"));
    const bytes = new Uint8Array(await out.outputs[0]!.arrayBuffer());
    console.log(`${label}: ${bytes.length} B minified, ${Bun.gzipSync(bytes, { level: 9 }).length} B gzipped`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

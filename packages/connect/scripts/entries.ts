// The package's entries: how each is built, what an app that imports it ships, and what it may cost. Shared by
// build.ts, size.ts and src/entries.test.ts.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const src = resolve(import.meta.dir, "../src");
const core = join(src, "index.ts");

/** The entries beside the core one (package.json `exports`), as their file in src/. */
export const OTHERS = ["schema", "testing"] as const;

async function bundle(entry: string, plugins: Bun.BunPlugin[] = []): Promise<Uint8Array<ArrayBuffer>> {
  const out = await Bun.build({ entrypoints: [entry], target: "browser", format: "esm", minify: true, plugins });
  if (!out.success) throw new Error(out.logs.join("\n"));
  return new Uint8Array(await out.outputs[0]!.arrayBuffer());
}

/** One entry as it is published. The others import the core from its own file, so an app has one ConnectError, not two. */
export function entry(name: "index" | (typeof OTHERS)[number]) {
  const shared: Bun.BunPlugin = {
    name: "core-stays-outside",
    setup: (b) => void b.onResolve({ filter: /^\.\/index\.ts$/ }, () => ({ path: "./index.js", external: true })),
  };
  return bundle(join(src, `${name}.ts`), name === "index" ? [] : [shared]);
}

/** What an app holding only these lines ships. `@` stands for src/. */
export async function app(lines: string): Promise<Uint8Array<ArrayBuffer>> {
  const dir = mkdtempSync(join(tmpdir(), "connect-app-"));
  try {
    const file = join(dir, "app.ts");
    writeFileSync(file, lines.replaceAll("@/", `${src}/`));
    return await bundle(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const CORE_APP = `export { connect } from "@/index.ts";\n`;

export const gzipped = (b: Uint8Array<ArrayBuffer>) => Bun.gzipSync(b, { level: 9 }).length;

/** Text only another entry has, found in the core: what an app importing only "." would ship for nothing. The whole
 *  core entry is looked at, and an app that imports only `connect` from it. */
export async function leaks(): Promise<string[]> {
  const text = async (b: Promise<Uint8Array>) => new TextDecoder().decode(await b);
  const inCore = (await text(entry("index"))) + (await text(app(CORE_APP)));
  const found: string[] = [];
  for (const name of OTHERS) {
    // The entry's literal text, less what another source file says too (a path or a header both sides name).
    const rest = readdirSync(src).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== `${name}.ts`);
    const elsewhere = rest.map((f) => readFileSync(join(src, f), "utf8")).join("\n");
    const own = ((await text(entry(name))).match(/[^"'`${}\\]{12,}/g) ?? []).filter((s) => !/[;=(){}]|^[,:]/.test(s) && !elsewhere.includes(s));
    found.push(...own.filter((s) => inCore.includes(s)).map((s) => `./${name}: ${s}`));
  }
  return found;
}

// What an app ships for each entry, minified (`bun build --target=browser --minify`) and gzipped (-9), in bytes.
// `bun run size` prints the table; `bun run size --check` (CI) also fails over budget, or when the core entry holds
// another entry's text.
import { app, CORE_APP, entry, gzipped, leaks } from "./entries.ts";

const measure = async (b: Promise<Uint8Array<ArrayBuffer>>) => b.then((x) => ({ min: x.length, gz: gzipped(x) }));
const core = await measure(app(CORE_APP));

// "+": beyond an app that imports only `connect`.
const plus = async (lines: string) => measure(app(CORE_APP + lines)).then((x) => ({ min: x.min - core.min, gz: x.gz - core.gz }));

const rows: { what: string; min: number; gz: number; budget?: { min: number; gz: number } }[] = [
  { what: ". (connect)", ...core, budget: { min: 30_400, gz: 10_875 } },
  { what: ". (connect, showDoorSheet)", ...(await measure(app(`export { connect, showDoorSheet } from "@/index.ts";\n`))) },
  { what: ". (everything: dist/index.js)", ...(await measure(entry("index"))) },
  { what: "+ ./schema", ...(await plus(`export * from "@/schema.ts";\n`)), budget: { min: 10_100, gz: 4_120 } },
];

const n = (x: number) => x.toLocaleString("en-US");
const over: string[] = [];
console.log("| An app that imports | Minified | Gzipped | Budget |\n|---|---|---|---|");
for (const { what, min, gz, budget } of rows) {
  console.log(`| ${what} | ${n(min)} B | ${n(gz)} B | ${budget ? `${n(budget.min)} / ${n(budget.gz)} B` : ""} |`);
  if (budget && (min > budget.min || gz > budget.gz)) over.push(`${what} is over budget`);
}

if (process.argv.includes("--check")) {
  over.push(...(await leaks()).map((s) => `. holds text of ${s}`));
  for (const o of over) console.error(`size: ${o}`);
  if (over.length) process.exit(1);
  console.log("size: within budget, and . holds no other entry's text");
}

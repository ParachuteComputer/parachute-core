// dist/: one minified ES module per entry (tsc adds the types).
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { entry, OTHERS } from "./entries.ts";

const dist = resolve(import.meta.dir, "../dist");
rmSync(dist, { recursive: true, force: true });
for (const name of ["index", ...OTHERS] as const) await Bun.write(join(dist, `${name}.js`), await entry(name));

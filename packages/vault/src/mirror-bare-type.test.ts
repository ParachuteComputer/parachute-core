// A type with no fields (T-318 §8a) gets a definition sidecar on export: in format 3, the mirror's format since
// schema 34 (T-643), `.parachute/types/<name>.yaml`; a plain tag with a description gets `.parachute/tags/<name>.yaml`.
// The mirror's prune keep-lists must name both, or every mirror run writes the sidecar and then prunes it.
import { describe, test, expect, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeVaultConfig } from "./config.ts";
import { clearVaultStoreCache, getVaultStore } from "./vault-store.ts";
import { buildMirrorDeps } from "./mirror-deps.ts";
import { upsertPlainTag } from "../core/src/tag-schemas.ts";

const ORIG = process.env.PARACHUTE_HOME;
afterEach(() => {
  clearVaultStoreCache();
  if (ORIG === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = ORIG;
});

describe("mirror keeps a bare type's sidecar", () => {
  test("export writes it, prune keeps it", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-bare-type-"));
    process.env.PARACHUTE_HOME = home;
    try {
      fs.mkdirSync(path.join(home, "vault", "data", "bt"), { recursive: true });
      writeVaultConfig({ name: "bt", api_keys: [], created_at: new Date().toISOString() });
      const store = getVaultStore("bt");
      await store.upsertTagRecord("project", { kind: "type" });
      await store.createNote("Alder", { path: "p/alder", tags: ["project"] });
      upsertPlainTag(store.db, "garden", { description: "Things that grow" });
      const outDir = path.join(home, "mirror");
      fs.mkdirSync(outDir, { recursive: true });
      const deps = buildMirrorDeps("bt");
      await deps.runExport({ outDir } as any);
      const sidecar = path.join(outDir, ".parachute", "types", "project.yaml");
      const tagSidecar = path.join(outDir, ".parachute", "tags", "garden.yaml");
      expect(fs.readFileSync(sidecar, "utf8")).toContain("name: project");
      expect(fs.readFileSync(tagSidecar, "utf8")).toContain("Things that grow");
      // A definition the vault no longer has is still pruned: the keep-lists are not "keep everything".
      const staleType = path.join(outDir, ".parachute", "types", "gone.yaml");
      const staleTag = path.join(outDir, ".parachute", "tags", "gone.yaml");
      fs.writeFileSync(staleType, "name: gone\n");
      fs.writeFileSync(staleTag, "name: gone\ndescription: was here\n");
      await deps.runPrune({ outDir } as any);
      expect(fs.existsSync(sidecar)).toBe(true);
      expect(fs.existsSync(tagSidecar)).toBe(true);
      expect(fs.existsSync(staleType)).toBe(false);
      expect(fs.existsSync(staleTag)).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// T-292: what a narrow pass learns about notes it can't see, on four surfaces the October review (G1, R4, R6, R7)
// named and 0.9.1 still left open.
//
// - G1: `/view` rendered an unpublished note for any valid credential, even one with no read on the vault (only
//   `openid`, or only `migrate`). Fixed in packages/vault src/routing.ts `viewAccess`.
// - R4: `order_by=link_count` ranked a tag-limited pass's notes by their links to every note, hidden ones too, so the
//   order told it which of its notes link into what it can't see. Fixed in core/src/notes.ts `queryVisibleNotes`.
// - R6: `GET /types/<name>/effective` listed every indexed field in the vault with the types that declare it.
//   Fixed in core/src/rest/tags.ts.
// - R7: one tag's count (`/tags/<name>`, `/tags?tag=`) still counted notes the vault's `private_tags` hide. Fixed in
//   core/src/rest/tags.ts.
//
// Each was proved red by reverting its fix in packages/vault and rebuilding the candidate.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { enc, must, operator, putType, rest, runId, services } from "../lib.ts";
import { note, pass, resignClaims, view } from "./_lib.ts";

const R = runId("leaks").replace(/-/g, "");
const s = services();
const op = operator();

describe("/view needs read on the vault (G1)", () => {
  const SECRET = `zq${R}viewsecret`;
  let id = "";
  beforeAll(async () => {
    id = await note(`${R}/g1/unpublished`, `not published ${SECRET}`, [`${R}g1`]);
  });

  test("a read pass renders the unpublished note (positive control)", async () => {
    const r = await view(await pass({ level: "read" }), id);
    expect(r.status).toBe(200);
    expect(r.text).toContain(SECRET);
  });

  for (const scope of ["openid", `vault:${s.vaultName}:migrate`]) {
    test(`a valid pass holding only "${scope.replace(s.vaultName, "<vault>")}" reads /view as no pass does`, async () => {
      const token = resignClaims(await pass({ level: "read" }), { scope });
      const r = await view(token, id);
      must(!r.text.includes(SECRET), `/view rendered an unpublished note for a pass without read (status ${r.status})`);
      expect(r.status).toBe(404);
    });
  }
});

describe("order_by=link_count counts only the links a pass can see (R4)", () => {
  const MINE = `${R}mine`;
  const OTHER = `${R}other`;
  let a = "";
  let b = "";
  let c = "";
  beforeAll(async () => {
    a = await note(`${R}/r4/a`, "a", [MINE]);
    b = await note(`${R}/r4/b`, "b", [MINE]);
    c = await note(`${R}/r4/c`, "c", [MINE]);
    const hidden = [await note(`${R}/r4/h1`, "h1", [OTHER]), await note(`${R}/r4/h2`, "h2", [OTHER]), await note(`${R}/r4/h3`, "h3", [OTHER])];
    const link = async (from: string, to: string) => {
      const r = await op.patch(`/notes/${from}`, { links: { add: [{ target: to, relationship: "mentions" }] }, force: true });
      if (r.status !== 200) throw new Error(`setup: linking gave ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
    };
    for (const h of hidden) await link(a, h);
    await link(b, c);
  });

  test("setup works today: the operator sees a's three links rank it first", async () => {
    const r = await op.get(`/notes?tag=${enc(MINE)}&order_by=link_count&sort=desc&include_link_count=true`);
    expect(r.status).toBe(200);
    expect(r.body[0].id).toBe(a);
    expect(r.body[0].linkCount).toBe(3);
  });

  test("the pass's order follows the counts it is shown, and its note linked only to hidden ones ranks last", async () => {
    const scoped = rest(s.vaultViaHub, await pass({ level: "read", tags: [MINE] }));
    for (const path of ["/notes", "/records"]) {
      const r = await scoped.get(`${path}?order_by=link_count&sort=desc&include_link_count=true`);
      expect(r.status).toBe(200);
      const rows: any[] = Array.isArray(r.body) ? r.body : r.body.records ?? r.body.notes;
      expect(rows.map((n) => n.id).sort()).toEqual([a, b, c].sort());
      const counts = rows.map((n) => n.linkCount);
      must(counts.every((n, i) => i === 0 || counts[i - 1] >= n), `${path}: order isn't by the visible counts: ${JSON.stringify(counts)}`);
      expect(rows[rows.length - 1].id).toBe(a);
      expect(rows[rows.length - 1].linkCount).toBe(0);
    }
  });
});

describe("/types/<name>/effective lists only indexed fields an in-scope type declares (R6)", () => {
  const SEEN = `${R}seen`;
  const HIDDEN = `${R}hidden`;
  const SEEN_FIELD = `${R}_seenfield`;
  const HIDDEN_FIELD = `${R}_hiddenfield`;
  beforeAll(async () => {
    for (const [type, field] of [[SEEN, SEEN_FIELD], [HIDDEN, HIDDEN_FIELD]]) {
      const r = await putType(op, type!, { fields: { [field!]: { type: "string", indexed: true } } });
      if (r.status >= 300) throw new Error(`setup: declaring ${type} gave ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
    }
  });

  test("setup works today: the operator sees both indexed fields", async () => {
    const r = await op.get(`/types/${enc(SEEN)}/effective`);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body.indexed_fields)).toContain(HIDDEN_FIELD);
  });

  test("a pass limited to one type sees its own indexed field and nothing of the other type", async () => {
    const scoped = rest(s.vaultViaHub, await pass({ level: "read", tags: [SEEN] }));
    const r = await scoped.get(`/types/${enc(SEEN)}/effective`);
    expect(r.status).toBe(200);
    const listed = JSON.stringify(r.body.indexed_fields);
    expect(listed).toContain(SEEN_FIELD);
    must(!listed.includes(HIDDEN_FIELD) && !listed.includes(HIDDEN), `/effective named an out-of-scope type or its field: ${listed.slice(0, 300)}`);
  });
});

// `private_tags` is set the only way an operator can: in the vault's vault.yaml (see scoped-write.test.ts).
describe("one tag's count leaves out notes private_tags hide (R7)", () => {
  const MINE = `${R}counted`;
  const PRIV = `${R}priv`;
  const yamlPath = join(s.home, "vault", "data", s.vaultName, "vault.yaml");
  let yamlBefore: string | null = null;
  beforeAll(async () => {
    await note(`${R}/r7/open`, "open", [MINE]);
    await note(`${R}/r7/private`, "private", [MINE, PRIV]);
    yamlBefore = existsSync(yamlPath) ? readFileSync(yamlPath, "utf8") : null;
    if (yamlBefore !== null && /^private_tags\s*:/m.test(yamlBefore)) throw new Error("setup: the box's vault.yaml already sets private_tags");
    writeFileSync(yamlPath, `${(yamlBefore ?? `name: ${s.vaultName}\n`).replace(/\n*$/, "\n")}private_tags: [${PRIV}]\n`);
  });
  afterAll(() => {
    if (yamlBefore !== null) writeFileSync(yamlPath, yamlBefore);
  });

  test("setup works today: the pass lists one note under the tag", async () => {
    const scoped = rest(s.vaultViaHub, await pass({ level: "read", tags: [MINE] }));
    const r = await scoped.get(`/notes?tag=${enc(MINE)}`);
    expect(r.status).toBe(200);
    expect(r.body.length).toBe(1);
  });

  test("/tags/<name> and /tags?tag= count the one note the pass can see", async () => {
    const scoped = rest(s.vaultViaHub, await pass({ level: "read", tags: [MINE] }));
    for (const path of [`/tags/${enc(MINE)}`, `/tags?tag=${enc(MINE)}`]) {
      const r = await scoped.get(path);
      expect(r.status).toBe(200);
      const row = Array.isArray(r.body) ? r.body[0] : r.body;
      must(row?.count === 1, `${path} counted ${row?.count} notes, the private one included`);
    }
  });
});

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.ts";
import {
  buildSkillsSnapshot,
  computeSkillsRev,
  MalformedSkillsPinError,
  noteHiddenBySkillsPin,
  parseSkillsPin,
  SKILLS_PIN_NONE,
  SKILLS_PIN_RE,
  SkillsConflictError,
  skillsHiddenForPin,
  withSkillsPrecondition,
} from "./skills-rev.ts";

describe("skillsRev sensitivity matrix and snapshot (T-641 K2)", () => {
  test("deterministic digest across empty vault, reads, and non-skill writes; sensitive to every skill field", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const db = store.db;

    const emptyRev = computeSkillsRev(db);
    expect(emptyRev).toMatch(SKILLS_PIN_RE);
    expect(computeSkillsRev(db)).toBe(emptyRev);
    expect(buildSkillsSnapshot(db)).toEqual({ rev: emptyRev, skills: [] });

    // Non-skill create/update/attachment/delete must NOT change skillsRev
    const regular = await store.createNote("Regular note", {
      path: "Notes/Regular",
      tags: ["note"],
      metadata: { status: "open" },
      skillAuthority: "caller-may",
    });
    expect(computeSkillsRev(db)).toBe(emptyRev);
    await store.updateNote(regular.id, { content: "Regular note edited", skillAuthority: "caller-may" });
    await store.addAttachment(regular.id, "2026/r.txt", "text/plain", { size: 4 }, { skillAuthority: "caller-may" });
    expect(computeSkillsRev(db)).toBe(emptyRev);

    // 1. Add skill -> rev changes
    const skill = await store.createNote("Follow style guide v1.", {
      path: "Skills/Style Guide",
      tags: ["parachute/skill"],
      metadata: { description: "Writing style rules", owner_note: "v1" },
      actor: "owner-1",
      via: "api",
      skillAuthority: "caller-may",
    });
    const rev1 = computeSkillsRev(db);
    expect(rev1).not.toBe(emptyRev);
    expect(rev1).toMatch(SKILLS_PIN_RE);

    // Reads never move skillsRev
    await store.getNote(skill.id);
    await store.queryNotes({ tags: ["parachute/skill"] });
    const snap1 = buildSkillsSnapshot(db);
    expect(snap1.rev).toBe(rev1);
    expect(snap1.skills).toHaveLength(1);
    expect(snap1.skills[0]).toMatchObject({
      id: skill.id,
      path: "Skills/Style Guide",
      name: "style-guide",
      fields: { description: "Writing style rules", owner_note: "v1" },
      body: "Follow style guide v1.",
      links: [],
      last_updated_by: "owner-1",
    });
    expect(snap1.skills[0]!.hash).toMatch(SKILLS_PIN_RE);
    const hash1 = snap1.skills[0]!.hash;
    expect(computeSkillsRev(db)).toBe(rev1);

    // 2. Body edit EVEN WHEN updated_at does NOT move (skipUpdatedAt: true) -> rev & per-skill hash change
    const beforeUpdatedAt = (await store.getNote(skill.id))!.updatedAt;
    await store.updateNote(skill.id, {
      content: "Follow style guide v2.",
      skipUpdatedAt: true,
      skillAuthority: "caller-may",
    });
    expect((await store.getNote(skill.id))!.updatedAt).toBe(beforeUpdatedAt);
    const snap2 = buildSkillsSnapshot(db);
    expect(snap2.rev).not.toBe(rev1);
    expect(snap2.skills[0]!.hash).not.toBe(hash1);

    // 3. Fields (metadata) edit -> changes
    const revBeforeFields = snap2.rev;
    await store.updateNote(skill.id, {
      metadata: { description: "Writing style rules (updated)", owner_note: "v2" },
      skillAuthority: "caller-may",
    });
    const revAfterFields = computeSkillsRev(db);
    expect(revAfterFields).not.toBe(revBeforeFields);

    // 4. Path edit -> changes
    await store.updateNote(skill.id, { path: "Skills/Editorial Style", skillAuthority: "caller-may" });
    const revAfterPath = computeSkillsRev(db);
    expect(revAfterPath).not.toBe(revAfterFields);

    // 5. Extension edit -> changes
    await store.updateNote(skill.id, { extension: "txt", skillAuthority: "caller-may" });
    const revAfterExt = computeSkillsRev(db);
    expect(revAfterExt).not.toBe(revAfterPath);

    // 6. Types/tags edit -> changes
    await store.tagNote(skill.id, ["editorial"], { skillAuthority: "caller-may" });
    const revAfterTag = computeSkillsRev(db);
    expect(revAfterTag).not.toBe(revAfterExt);

    // 7. Attachment add / metadata edit / delete -> each changes rev
    const att = await store.addAttachment(skill.id, "2026/ref.txt", "text/plain", { size: 12 }, { skillAuthority: "caller-may" });
    const revAfterAttAdd = computeSkillsRev(db);
    expect(revAfterAttAdd).not.toBe(revAfterTag);

    await store.setAttachmentMetadata(att.id, { size: 12, transcript: "spoken rule" }, { skillAuthority: "caller-may" });
    const revAfterAttMeta = computeSkillsRev(db);
    expect(revAfterAttMeta).not.toBe(revAfterAttAdd);

    await store.deleteAttachment(skill.id, att.id, { skillAuthority: "caller-may" });
    const revAfterAttDel = computeSkillsRev(db);
    expect(revAfterAttDel).not.toBe(revAfterAttMeta);
    expect(revAfterAttDel).toBe(revAfterTag);

    // 8. A second parachute/skill record is included in skillsRev & snapshot
    const subSkill = await store.createNote("Second skill instructions", {
      path: "Skills/SubRule",
      tags: ["parachute/skill"],
      metadata: { description: "Second skill" },
      skillAuthority: "caller-may",
    });
    const revWithSub = computeSkillsRev(db);
    expect(revWithSub).not.toBe(revAfterAttDel);
    const snapWithSub = buildSkillsSnapshot(db);
    expect(snapWithSub.skills.map((s) => s.id).sort()).toEqual([skill.id, subSkill.id].sort());

    // 9. Links from skill appear in snapshot (sorted), and move the revision
    const revBeforeLink = computeSkillsRev(db);
    await store.createLink(skill.id, regular.id, "references");
    const revWithLink = computeSkillsRev(db);
    expect(revWithLink).not.toBe(revBeforeLink);
    const snapWithLinks = buildSkillsSnapshot(db);
    const skillItem = snapWithLinks.skills.find((s) => s.id === skill.id)!;
    expect(skillItem.links).toEqual([{ target_id: regular.id, target_path: "Notes/Regular", relationship: "references" }]);

    // 10. Delete skill -> rev changes (back to empty when all skills deleted)
    await store.deleteNote(subSkill.id, { skillAuthority: "caller-may" });
    expect(computeSkillsRev(db)).not.toBe(revWithLink);
    await store.deleteLink(skill.id, regular.id, "references");
    expect(computeSkillsRev(db)).toBe(revAfterTag);
    await store.deleteNote(skill.id, { skillAuthority: "caller-may" });
    expect(computeSkillsRev(db)).toBe(emptyRev);

    db.close();
  });

  test("parseSkillsPin fails closed on malformed values and allows absent/none/64-hex", () => {
    expect(parseSkillsPin(undefined)).toBeNull();
    expect(parseSkillsPin({})).toBeNull();
    expect(parseSkillsPin({ skills_pin: undefined })).toBeNull();
    expect(parseSkillsPin({ skills_pin: SKILLS_PIN_NONE })).toBe("none");
    const valid = "0123456789abcdef".repeat(4);
    expect(parseSkillsPin({ skills_pin: valid })).toBe(valid);

    for (const bad of [null, "", "NONE", "0123456789ABCDEF".repeat(4), "a".repeat(63), "a".repeat(65), "g".repeat(64), 123, true, [], {}]) {
      expect(() => parseSkillsPin({ skills_pin: bad })).toThrow(MalformedSkillsPinError);
    }
  });

  test("skillsHiddenForPin & noteHiddenBySkillsPin hide only skill records when pin is none or stale", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const db = store.db;
    const skill = await store.createNote("Secret rule", { path: "Skills/Secret", tags: ["parachute/skill"], skillAuthority: "caller-may" });
    const regular = await store.createNote("Public note", { path: "Notes/Public", tags: ["note"], skillAuthority: "caller-may" });
    const rev = computeSkillsRev(db);

    // Unpinned
    expect(skillsHiddenForPin(db, null)).toBe(false);
    expect(noteHiddenBySkillsPin(db, skill, null)).toBe(false);
    expect(noteHiddenBySkillsPin(db, regular, null)).toBe(false);

    // Matching pin
    expect(skillsHiddenForPin(db, rev)).toBe(false);
    expect(noteHiddenBySkillsPin(db, skill, rev)).toBe(false);
    expect(noteHiddenBySkillsPin(db, regular, rev)).toBe(false);

    // "none"
    expect(skillsHiddenForPin(db, "none")).toBe(true);
    expect(noteHiddenBySkillsPin(db, skill, "none")).toBe(true);
    expect(noteHiddenBySkillsPin(db, regular, "none")).toBe(false);

    // Stale pin (after edit)
    await store.updateNote(skill.id, { content: "Secret rule v2", skillAuthority: "caller-may" });
    expect(skillsHiddenForPin(db, rev)).toBe(true);
    expect(noteHiddenBySkillsPin(db, skill, rev)).toBe(true);
    expect(noteHiddenBySkillsPin(db, regular, rev)).toBe(false);

    db.close();
  });

  test("withSkillsPrecondition checks if_skills_rev atomically and computes skills_rev_after inside the same txn", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const db = store.db;
    const rev0 = computeSkillsRev(db);

    // Match succeeds and returns updated rev
    const ok = await withSkillsPrecondition(db, rev0, true, async () =>
      store.createNote("Rule 1", { path: "Skills/R1", tags: ["parachute/skill"], skillAuthority: "caller-may" }),
    );
    expect(ok.skills_rev_after).toBe(computeSkillsRev(db));
    expect(ok.skills_rev_after).not.toBe(rev0);

    // Stale rev throws SkillsConflictError and leaves DB untouched
    let caught: unknown;
    try {
      await withSkillsPrecondition(db, rev0, true, async () =>
        store.createNote("Should not land", { path: "Skills/R2", tags: ["parachute/skill"], skillAuthority: "caller-may" }),
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SkillsConflictError);
    expect((caught as SkillsConflictError).code).toBe("SKILLS_CHANGED");
    expect((caught as SkillsConflictError).error_type).toBe("skills_changed");
    expect((caught as SkillsConflictError).status).toBe(409);
    expect((caught as SkillsConflictError).current_skills_rev).toBe(ok.skills_rev_after);
    expect((caught as SkillsConflictError).expected_skills_rev).toBe(rev0);
    expect(await store.getNoteByPath("Skills/R2")).toBeNull();

    // Concurrent racing writes with the SAME if_skills_rev serialize cleanly: exactly one wins, one gets 409
    const rev1 = ok.skills_rev_after;
    const outcomes = await Promise.allSettled([
      withSkillsPrecondition(db, rev1, true, async () => {
        await Promise.resolve();
        return store.createNote("Racer A", { path: "Skills/RacerA", tags: ["parachute/skill"], skillAuthority: "caller-may" });
      }),
      withSkillsPrecondition(db, rev1, true, async () => {
        await Promise.resolve();
        return store.createNote("Racer B", { path: "Skills/RacerB", tags: ["parachute/skill"], skillAuthority: "caller-may" });
      }),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(SkillsConflictError);

    db.close();
  });
});

describe("skillsRev is remembered only while the database is unchanged", () => {
  test("a skill edit through another connection, or rolled back on this one, is seen at once", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "skills-rev-cache-"));
    try {
      const file = join(dir, "v.db");
      const a = new SqliteStore(new Database(file));
      const skill = await a.createNote("Rule v1.", { path: "Skills/Rule", tags: ["parachute/skill"], skillAuthority: "caller-may" });
      const pinned = computeSkillsRev(a.db);
      expect(skillsHiddenForPin(a.db, pinned)).toBe(false);

      // Another connection (the CLI, a pack install) edits the skill: this connection's next check must see it.
      const b = new SqliteStore(new Database(file));
      await b.updateNote(skill.id, { content: "Rule v2.", skillAuthority: "caller-may" });
      expect(skillsHiddenForPin(a.db, pinned)).toBe(true);
      const afterOther = computeSkillsRev(a.db);
      expect(afterOther).toBe(computeSkillsRev(b.db));

      // A write that rolls back leaves the revision as it was.
      await expect(
        withSkillsPrecondition(a.db, undefined, true, async () => {
          await a.updateNote(skill.id, { content: "Rule v3, never kept.", skillAuthority: "caller-may" });
          expect(computeSkillsRev(a.db)).not.toBe(afterOther); // read inside the open transaction
          throw new Error("abort");
        }),
      ).rejects.toThrow("abort");
      expect(computeSkillsRev(a.db)).toBe(afterOther);

      // The same again, then a new transaction reads the revision before it writes: it must see the real one.
      await expect(
        withSkillsPrecondition(a.db, undefined, true, async () => {
          await a.updateNote(skill.id, { content: "Rule v4, never kept.", skillAuthority: "caller-may" });
          computeSkillsRev(a.db);
          throw new Error("abort");
        }),
      ).rejects.toThrow("abort");
      const next = await withSkillsPrecondition(a.db, afterOther, true, async () => "checked inside");
      expect(next.result).toBe("checked inside");
      a.db.close();
      b.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("a link added to or dropped from a skill moves skillsRev; a link to it from another record doesn't", async () => {
  const store = new SqliteStore(new Database(":memory:"));
  const skill = await store.createNote("Rule.", { path: "Skills/Rule", tags: ["parachute/skill"], skillAuthority: "caller-may" });
  const other = await store.createNote("Other.", { path: "Notes/Other", skillAuthority: "caller-may" });
  const r0 = computeSkillsRev(store.db);
  await store.createLink(other.id, skill.id, "mentions");
  expect(computeSkillsRev(store.db)).toBe(r0);
  await store.createLink(skill.id, other.id, "follow");
  const r1 = computeSkillsRev(store.db);
  expect(r1).not.toBe(r0);
  await store.deleteLink(skill.id, other.id, "follow");
  expect(computeSkillsRev(store.db)).toBe(r0);
  store.db.close();
});

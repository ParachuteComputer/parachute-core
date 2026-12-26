/** A scope name comes back from an export, so it can hold anything: one this door doesn't write can't be placed, and never throws. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { SqliteStore } from "../core/src/store.ts";
import { linkScopeName, linkScopeView } from "./link-scope.ts";

const db = new Database(":memory:");
const store = new SqliteStore(db);

test.each(["null", "5", '"x"', "[]", "{}", "{", '{"tags":null,"pin":null}', '{"tags":"work","pin":"p"}', '{"tags":[1],"pin":"p"}', '{"tags":["work"],"pin":5}', '{"tags":["work"],"pin":null,"deny":["x"]}'])(
  "a link scope of %s can't be placed", async (json) => {
    await store.createNote("w", { tags: ["work"], skillAuthority: "owner" });
    expect(linkScopeView(store, db, linkScopeName(["work"], null, null)!)).toBeFunction();
    expect(linkScopeView(store, db, linkScopeName(["work"], null, ["Todo/"])!)).toBeFunction();
    expect(linkScopeView(store, db, `view:${json}`)).toBeNull();
    expect(linkScopeView(store, db, `view+folders:${json}`)).toBeNull();
    expect(linkScopeView(store, db, 'view:{"tags":["work"],"pin":null,"folders":["Todo/"]}')).toBeNull();
  });

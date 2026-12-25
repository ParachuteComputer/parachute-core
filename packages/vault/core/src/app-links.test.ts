/**
 * app-links.ts: the three addresses, and which of a vault's applets a record's reply names. The door contract
 * (contracts/suites/door/app-links.test.ts) holds what a write's reply says on a running door; these hold the rules
 * of the claim (the app's own `opens` rule, src/applet/opens.ts there) and of what counts as an app address.
 */
import { describe, expect, test } from "bun:test";
import { appCoordinates, appOrigin, linksFor as links, MAX_OPEN_IN, openingApplets, type AppAddress, type LinkedRecord } from "./app-links.ts";

const app = { origin: "https://my.parachute.computer", vault: "home" };
/** An applet that reads Tasks/ and has one screen, `one`; `manifest` adds to or replaces its manifest's keys (schema 34:
 * a `parachute/applet` whose manifest keys sit flat in `fields`, `id` renamed `slug`; spec §4.3). */
const applet = (id: string, name: string, opens: unknown, more: Partial<LinkedRecord> = {}, manifest: Record<string, unknown> = {}): LinkedRecord => ({
  id,
  path: `Applets/${name}`,
  tags: ["parachute/applet"],
  extension: "tsx",
  content: "export default () => null;",
  metadata: {
    contract: 2, slug: name.toLowerCase().replace(/ /g, "-"), name, access: [{ vault: "here", allow: [{ path: "Tasks/", verbs: ["read", "update"] }] }], screens: [{ id: "one", name: "One" }], ...manifest,
    opens,
  },
  ...more,
});
/** As a write's reply makes them: the vault's applet records read, then the record's links. */
const linksFor = (a: AppAddress, record: LinkedRecord, applets: LinkedRecord[] = []) => links(a, record, openingApplets(applets));
const task = (path: string, tags: string[] = ["task"]): LinkedRecord => ({ id: "01TASK", path, tags });

describe("app address", () => {
  test("an origin: https anywhere, http only on this machine; nothing with a path, a query or a name in it", () => {
    expect(appOrigin("https://my.parachute.computer")).toBe("https://my.parachute.computer");
    expect(appOrigin(" https://box.example:8443/ ")).toBe("https://box.example:8443");
    expect(appOrigin("http://127.0.0.1:4173")).toBe("http://127.0.0.1:4173");
    expect(appOrigin("http://localhost:4173")).toBe("http://localhost:4173");
    for (const bad of ["http://box.example", "https://box.example/app", "https://u:p@box.example", "https://box.example/?x=1", "ftp://box.example", "javascript:alert(1)", "none", "", null, 3]) {
      expect(appOrigin(bad), String(bad)).toBeNull();
    }
  });

  test("vault-info names the address and a record's; with no app it says null and gives no address", () => {
    expect(appCoordinates(app)).toEqual({ app: "https://my.parachute.computer", record_link: "https://my.parachute.computer/v/home/n/<id>" });
    expect(appCoordinates(null)).toEqual({ app: null });
  });
});

describe("links for a record", () => {
  test("a record, an applet, and a vault name or id that needs escaping", () => {
    expect(linksFor(app, task("Tasks/Buy milk"))).toEqual({ link: "https://my.parachute.computer/v/home/n/01TASK" });
    expect(linksFor(app, applet("01APP", "Tasks", []))).toEqual({ link: "https://my.parachute.computer/v/home/a/01APP" });
    expect(linksFor({ origin: "https://a.example/", vault: "my vault" }, { id: "a/b?c" }).link).toBe("https://a.example/v/my%20vault/n/a%2Fb%3Fc");
  });

  test("open_in names an applet only when its opens claims the record: the type (or one beneath it), strictly inside the folder", () => {
    const tasks = applet("01APP", "Tasks", [{ type: "task", path: "Tasks/" }]);
    const inApplet = [{ applet: "Tasks", link: "https://my.parachute.computer/v/home/a/01APP?note=01TASK" }];
    expect(linksFor(app, task("Tasks/Buy milk"), [tasks]).open_in).toEqual(inApplet);
    expect(linksFor(app, task("Tasks/Home/Buy milk", ["task/errand"]), [tasks]).open_in).toEqual(inApplet);
    for (const [why, r] of [
      ["another folder", task("Work/Buy milk")],
      ["the folder itself", task("Tasks/")],
      ["a folder that only starts the same", task("Tasks2/Buy milk")],
      ["another type", task("Tasks/Buy milk", ["note"])],
      ["a type that only starts the same", task("Tasks/Buy milk", ["tasklist"])],
      ["a path that climbs", task("Tasks/../Private/x")],
      ["no path", { id: "01TASK", tags: ["task"] }],
    ] as const) {
      expect(linksFor(app, r, [tasks]).open_in, why).toBeUndefined();
    }
  });

  test("the screen an entry names rides along; an applet the app can't run opens nothing", () => {
    expect(linksFor(app, task("Tasks/x"), [applet("01APP", "Tasks", [{ type: "task", path: "Tasks/", screen: "one" }])]).open_in![0]!.link).toBe(
      "https://my.parachute.computer/v/home/a/01APP?note=01TASK&screen=one",
    );
    const none = (a: LinkedRecord) => expect(linksFor(app, task("Tasks/x"), [a]).open_in).toBeUndefined();
    none(applet("01APP", "Tasks", [{ type: "task", path: "Tasks/" }], { extension: "md" })); // a note, never runs
    none(applet("01APP", "Tasks", [{ type: "task", path: "Tasks/" }], { metadata: { name: "Tasks", opens: [{ type: "task", path: "Tasks/" }] } }));
    none({ ...applet("01APP", "Tasks", [{ type: "task", path: "Tasks/" }]), tags: ["note"] }); // not an applet
    none({ ...applet("01APP", "Tasks", [{ type: "task", path: "Tasks/" }]), tags: ["applet"] }); // the plain word is no longer the platform's (spec §5.1)
  });

  test("a type named by a domain may be opened, up to 128 characters; a dot anywhere else is refused", () => {
    const opens = (type: string) => linksFor(app, task("Tasks/x", [type]), [applet("01APP", "Tasks", [{ type, path: "Tasks/" }])]).open_in?.length;
    for (const type of ["computer.parachute/contact", "dev.example.app/thing/part", `dev.example.app/${"a".repeat(112)}`]) expect([type, opens(type)]).toEqual([type, 1]);
    for (const type of ["v1.2", "task.x", "task/v1.2", "Dev.example/thing", `dev.example.app/${"a".repeat(113)}`, "a".repeat(65)]) expect([type, opens(type)]).toEqual([type, undefined]);
  });

  // The app refuses the whole `opens` list for any of these (its parseOpens), so the applet opens nothing by itself
  // there, and a link naming it would open the applet without the record.
  test("an opens list the app refuses names nothing: each of the app's own rules", () => {
    const ok = { type: "task", path: "Tasks/" };
    const none = (opens: unknown, manifest: Record<string, unknown> = {}) => expect(linksFor(app, task("Tasks/x"), [applet("01APP", "Tasks", opens, {}, manifest)]).open_in, JSON.stringify(opens)).toBeUndefined();
    none("task");
    none([ok, "junk"]); // one bad entry refuses the list
    none([{ ...ok, extra: 1 }]); // a key the app doesn't know
    none([{ type: "*", path: "Tasks/" }]);
    none([{ type: "Task", path: "Tasks/" }]); // a type is a lower-case tag
    none([ok, { type: "publish", path: "Tasks/" }]); // the app's own types
    none([ok, { type: "parachute-x", path: "Tasks/" }]);
    none([{ type: "task", path: "Tasks" }]); // a folder ends in /
    none([{ type: "task", path: "Tasks/../" }]);
    none([ok, { type: "task", path: "Applets/" }]); // the app's own folders
    none([ok, ok]); // the same type and folder twice
    none([{ ...ok, screen: "two" }]); // not one of its screens
    none([ok], { access: [{ vault: "here", allow: [{ path: "Seeds/", verbs: ["read"] }] }] }); // a folder it can't read
    none([ok], { access: [{ vault: "here", allow: [{ path: "Tasks/", verbs: ["create"] }] }] }); // or can only add to
    none([ok], { access: undefined });
    none(Array.from({ length: 9 }, (_, i) => ({ type: `task${i}`, path: "Tasks/" }))); // more than 8
    // a hidden character in the folder (the record sits inside it), or in the name the reply would show, at its edge too
    expect(linksFor(app, task("Tasks/S\u200b/x"), [applet("01APP", "Tasks", [{ type: "task", path: "Tasks/S\u200b/" }])]).open_in).toBeUndefined();
    none([ok], { name: "Tas\u200bks" });
    none([ok], { name: "Tasks\u2028" });
    // a screens list the app refuses, which refuses the applet there
    for (const screens of [null, "x", ["junk"], [{ id: "Bad ID", name: "x" }], [{ id: "one", name: "One" }, { id: "one", name: "Again" }], [{ id: "one", name: "One", extra: 1 }]]) none([ok], { screens });
    // an applet that names no screens has one, `home`
    expect(linksFor(app, task("Tasks/x"), [applet("01APP", "Tasks", [{ ...ok, screen: "home" }], {}, { screens: undefined })]).open_in![0]!.link).toMatch(/&screen=home$/);
    none([{ ...ok, screen: "home" }]); // not when it names its own, and `home` isn't one of them
    // a folder inside one it reads is fine
    expect(linksFor(app, task("Tasks/Home/x"), [applet("01APP", "Tasks", [{ type: "task", path: "Tasks/Home/" }])]).open_in).toHaveLength(1);
  });

  test(`at most ${MAX_OPEN_IN} applets are named, and an applet record never names applets`, () => {
    const many = Array.from({ length: 6 }, (_, i) => applet(`01APP${i}`, `Tasks ${i}`, [{ type: "task", path: "Tasks/" }]));
    expect(linksFor(app, task("Tasks/x"), many).open_in!.map((o) => o.applet)).toEqual(["Tasks 0", "Tasks 1", "Tasks 2"]);
    const self = applet("01APP", "Tasks", [{ type: "task", path: "Tasks/" }], { tags: ["parachute/applet", "task"], path: "Tasks/Self" });
    expect(linksFor(app, self, [self, ...many])).toEqual({ link: "https://my.parachute.computer/v/home/a/01APP" });
  });
});

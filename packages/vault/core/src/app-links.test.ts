/**
 * app-links.ts: the three addresses, and which of a vault's applets a record's reply names. The door contract
 * (contracts/suites/door/app-links.test.ts) holds what a write's reply says on a running door; these hold the rules
 * of the claim (the app's own `opens` rule, src/applet/opens.ts there) and of what counts as an app address.
 */
import { describe, expect, test } from "bun:test";
import { appBriefLine, appOrigin, linksFor, MAX_OPEN_IN, recordLinkTemplate, type LinkedRecord } from "./app-links.ts";

const app = { origin: "https://my.parachute.computer", vault: "home" };
const applet = (id: string, name: string, opens: unknown, more: Partial<LinkedRecord> = {}): LinkedRecord => ({
  id,
  path: `Applets/${name}`,
  tags: ["applet"],
  extension: "tsx",
  content: "export default () => null;",
  metadata: { applet: { contract: 2, id: name.toLowerCase().replace(/ /g, "-"), name }, opens },
  ...more,
});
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

  test("the brief's line names the address and a record's; with no app it says so and gives no address", () => {
    expect(appBriefLine(app)).toContain("Parachute app: `https://my.parachute.computer`");
    expect(appBriefLine(app)).toContain(`\`${recordLinkTemplate(app)}\``);
    expect(appBriefLine(null)).toMatch(/No web app here/);
    expect(appBriefLine(null)).not.toMatch(/https?:/);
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

  test("the screen an entry names rides along; an applet the app can't run, or a broken opens list, opens nothing", () => {
    expect(linksFor(app, task("Tasks/x"), [applet("01APP", "Tasks", [{ type: "task", path: "Tasks/", screen: "one" }])]).open_in![0]!.link).toBe(
      "https://my.parachute.computer/v/home/a/01APP?note=01TASK&screen=one",
    );
    const none = (a: LinkedRecord) => expect(linksFor(app, task("Tasks/x"), [a]).open_in).toBeUndefined();
    none(applet("01APP", "Tasks", [{ type: "task", path: "Tasks/" }], { extension: "md" })); // a note, never runs
    none(applet("01APP", "Tasks", [{ type: "task", path: "Tasks/" }], { metadata: { applet: { name: "Tasks" }, opens: [{ type: "task", path: "Tasks/" }] } }));
    none(applet("01APP", "Tasks", [{ type: "*", path: "Tasks/" }]));
    none(applet("01APP", "Tasks", [{ type: "task", path: "Tasks" }]));
    none(applet("01APP", "Tasks", [{ type: "task", path: "Tasks/" }, "junk"])); // one bad entry refuses the list, as in the app
    none(applet("01APP", "Tasks", "task"));
    none({ ...applet("01APP", "Tasks", [{ type: "task", path: "Tasks/" }]), tags: ["note"] }); // not an applet
  });

  test(`at most ${MAX_OPEN_IN} applets are named, and an applet record never names applets`, () => {
    const many = Array.from({ length: 6 }, (_, i) => applet(`01APP${i}`, `Tasks ${i}`, [{ type: "task", path: "Tasks/" }]));
    expect(linksFor(app, task("Tasks/x"), many).open_in!.map((o) => o.applet)).toEqual(["Tasks 0", "Tasks 1", "Tasks 2"]);
    const self = applet("01APP", "Tasks", [{ type: "applet", path: "Applets/" }]);
    expect(linksFor(app, self, [self, ...many])).toEqual({ link: "https://my.parachute.computer/v/home/a/01APP" });
  });
});

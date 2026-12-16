// `parachute serve` on a home in a network namespace of its own, asked over HTTP from inside it (parachute-yaml,
// box-backup). Runs only under `bun run candidate`. Nothing here imports vault or hub code.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { candidate } from "../candidate-lib.ts";
import { candidateEnv } from "../../harness/candidate.ts";

// A box's vault listens on 1940 and the run's own box already holds it in the sandbox, so each serve here runs in a
// network namespace of its own (`unshare --net`, as shutdown.test.ts does) and is asked over HTTP from inside it
// (`nsenter` + bun), never from outside. Made-up data only.
const UNSHARE = Bun.which("unshare") ?? "/usr/bin/unshare";
const NSENTER = Bun.which("nsenter") ?? "/usr/bin/nsenter";
// Runs inside the box's namespace: one GET with node:http (a harness file never calls fetch itself, see guard.test.ts).
const ASK = `const http = require("node:http");
const headers = process.argv[2] ? { authorization: "Bearer " + process.argv[2] } : {};
http.get(process.argv[1], { headers }, (res) => {
  let body = "";
  res.on("data", (d) => (body += d));
  res.on("end", () => console.log(JSON.stringify({ status: res.statusCode, body })));
}).on("error", () => console.log(JSON.stringify({ status: 0, body: "" })));`;

export interface NsServe {
  proc: ReturnType<typeof Bun.spawn>;
  log(): string;
  ask(url: string, token?: string): Promise<{ status: number; body: any }>;
  /** `parachute <args>` on the same home, inside the namespace: a command that talks to the running hub. */
  cli(args: string[], env?: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }>;
  stop(): Promise<void>;
}

/** `parachute serve` on `h` inside a fresh network namespace, with only `env` (plus the candidate's own). */
export function serveInNs(h: string, env: Record<string, string> = {}): NsServe {
  const c = candidate();
  const logPath = join(dirname(h), `serve-${Date.now()}.log`);
  const proc = Bun.spawn([UNSHARE, "--net", "--", "sh", "-c", 'ip link set lo up && exec "$@"', "sh", c.bin, "serve"], {
    env: candidateEnv(c, h, { EMBEDDINGS_ENABLED: "false", ...env }),
    cwd: dirname(h),
    stdout: Bun.file(logPath),
    stderr: Bun.file(logPath),
  });
  return {
    proc,
    log: () => (existsSync(logPath) ? readFileSync(logPath, "utf8").replace(/pvk_[A-Za-z0-9_-]+/g, "pvk_<redacted>") : ""),
    async ask(url, token = "") {
      const p = Bun.spawn([NSENTER, `--net=/proc/${proc.pid}/ns/net`, "--", process.execPath, "-e", ASK, url, token], {
        env: { PATH: "/usr/bin:/bin" },
        stdout: "pipe",
        stderr: "ignore",
      });
      const out = await new Response(p.stdout).text();
      await p.exited;
      try {
        const r = JSON.parse(out.trim().split("\n").pop()!);
        let body: any = r.body;
        try { body = JSON.parse(r.body); } catch {}
        return { status: r.status as number, body };
      } catch {
        return { status: 0, body: out };
      }
    },
    async cli(args, extra = {}) {
      const p = Bun.spawn([NSENTER, `--net=/proc/${proc.pid}/ns/net`, "--", c.bin, ...args], {
        env: candidateEnv(c, h, { EMBEDDINGS_ENABLED: "false", ...env, ...extra }),
        cwd: dirname(h),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { code, stdout, stderr };
    },
    async stop() {
      if (proc.exitCode === null) proc.kill("SIGTERM");
      await Promise.race([proc.exited, Bun.sleep(10_000)]);
      if (proc.exitCode === null) proc.kill("SIGKILL");
    },
  };
}


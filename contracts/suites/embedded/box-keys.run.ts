// Run by in-process-auth.test.ts in a network of its own (_lib.ts inOwnNetwork): `parachute serve` with
// PARACHUTE_HUB_JWKS_ORIGIN pointed at a trap that counts every request and answers 503. It reports what the vault
// answered for a hub token before and after the hub revoked it, and what reached the trap. The assertions are in
// in-process-auth.test.ts.
import { freePort, newHome, safeFetch } from "../candidate-lib.ts";
import { json, must, report, tail } from "./_lib.ts";
import { binaries, run, serveBox } from "./_stock.ts";

await report(async () => {
  const info = await binaries();
  const home = newHome("boxkeys");
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const hits: string[] = [];
  const trap = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req: Request) => {
      hits.push(new URL(req.url).pathname);
      return new Response("trap", { status: 503 });
    },
  });
  const env: Record<string, string> = {
    PORT: String(port),
    PARACHUTE_HUB_ORIGIN: origin,
    PARACHUTE_HUB_JWKS_ORIGIN: `http://127.0.0.1:${trap.port}`,
    EMBEDDINGS_ENABLED: "false",
  };
  try {
    const made = await run(info, home, ["create", "keysv", "--no-mirror", "--json"], env, true);
    must(made.code === 0, `setup: parachute-vault create exited ${made.code}: ${tail(made.stderr)}`);
    const box = await serveBox(info, home, "keysv", env);
    try {
      const rot = await run(info, home, ["auth", "rotate-operator"], env);
      must(rot.code === 0, `setup: auth rotate-operator exited ${rot.code}: ${tail(rot.stderr)}`);
      const mint = await run(info, home, ["auth", "mint-token", "--scope", "vault:keysv:read", "--json"], env);
      const minted = json(mint.stdout);
      must(mint.code === 0 && typeof minted?.token === "string", `setup: auth mint-token exited ${mint.code}: ${tail(mint.stderr)}`);
      const read = async () => {
        const r = await safeFetch(`${box.hub}/vault/keysv/api/notes?limit=1`, { headers: { authorization: `Bearer ${minted.token}` } });
        return { status: r.status, body: (await r.text()).slice(0, 300) };
      };
      const before = await read();
      const rev = await run(info, home, ["auth", "revoke-token", minted.jti, "--json"], env);
      must(rev.code === 0, `setup: auth revoke-token exited ${rev.code}: ${tail(rev.stderr)}`);
      const after = await read();
      return { processModel: info.processModel, before, after, hits };
    } finally {
      await box.stop();
    }
  } finally {
    trap.stop(true);
  }
});

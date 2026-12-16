/**
 * Vaults registered in a home whose database is gone (T-700 P0-1): a `vault/data/<name>/vault.yaml` with no
 * `vault.db` beside it. The vault never makes such a database again empty (it serves 503 vault_data_missing);
 * `parachute status`, `parachute doctor` and the backup each name these, from this one reading.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export function vaultsMissingData(home: string): string[] {
  const data = join(home, "vault", "data");
  try {
    return readdirSync(data)
      .filter((n) => !n.startsWith(".") && existsSync(join(data, n, "vault.yaml")) && !existsSync(join(data, n, "vault.db")))
      .sort();
  } catch {
    return [];
  }
}

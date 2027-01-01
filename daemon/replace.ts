import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";

export function replace(path: string, body: string) {
  const tmp = `${path}.${randomUUID()}`;
  writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}

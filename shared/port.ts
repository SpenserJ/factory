import { createHash } from "node:crypto";

// Binding the same loopback port serializes daemon startup for this state directory.
export function daemonPort(home: string) {
  return 20000 + (createHash("sha256").update(home).digest().readUInt16BE() % 25000);
}

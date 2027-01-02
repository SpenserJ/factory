import { fileURLToPath } from "node:url";

// Expire only the first discovery deadline in this test's daemon, not the CLI, agent or retry.
if (process.argv[1] === fileURLToPath(new URL("../daemon/main.ts", import.meta.url))) {
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    if (ms !== 10000) return timeout(ms);
    AbortSignal.timeout = timeout;
    return timeout(0);
  };
}

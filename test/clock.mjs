import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";

if (process.argv[1]?.endsWith("/daemon/main.ts")) {
  Date.now = () => Number(readFileSync(`${process.env.FACTORY_HOME}/now`, "utf8"));
  const sleep = timers.setTimeout;
  timers.setTimeout = (ms, ...args) => sleep(Math.min(ms, 20), ...args);
  syncBuiltinESMExports();
}

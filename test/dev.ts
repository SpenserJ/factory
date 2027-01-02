import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dev, simulated } from "./simulated.ts";

mkdirSync(".factory-dev", { recursive: true, mode: 0o700 });
const home = join(realpathSync("."), ".factory-dev");
if (realpathSync(home) !== home) throw Error("Expected a checkout-local .factory-dev directory");
const { cli, configure, env, suite } = simulated(home);
const prebuilt = process.env.FACTORY_UI === "test";
if (!prebuilt) env.FACTORY_UI = "dev";
const args = process.argv.slice(2);
if (!args.length) args.push("open");
if (args[0] !== "stop" && args[0] !== "--help" && args[0] !== "-h") {
  suite();
  if (!existsSync(join(home, "config.json"))) configure({ dev });
  if (args[0] === "open") {
    if (!prebuilt) {
      const { build } = await import("vite");
      const root = fileURLToPath(new URL("../web", import.meta.url));
      await build({ root, mode: "dev", build: { outDir: join(home, "dist") }, logLevel: "error" });
    }
    const marker = join(home, "seeded");
    if (!existsSync(marker)) {
      if (JSON.parse((await cli("list")).stdout).length === 0) await cli("queue", "--paused", "dev", "app#1");
      writeFileSync(marker, "");
    }
  }
}
Object.assign(process.env, env);
process.argv = [process.execPath, "cli/main.ts", ...args];
await import("../cli/main.ts");

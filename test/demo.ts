import { globSync, mkdirSync, mkdtempSync } from "node:fs";

const features = process.argv.slice(2);
const files = globSync("*.test.ts", { cwd: new URL("./demos/", import.meta.url) }).sort();
const selected = features.length ? features.map((feature) => `${feature}.test.ts`) : files;
for (const file of selected)
  if (!files.includes(file)) throw Error(`Unknown demo: ${file}. Available: ${files.join(", ")}`);

mkdirSync("pr-media", { recursive: true });
process.env.FACTORY_DEMO_DIR = mkdtempSync("pr-media/demo-");
console.log(`Recording to ${process.env.FACTORY_DEMO_DIR}`);
for (const file of selected) await import(`./demos/${file}`);

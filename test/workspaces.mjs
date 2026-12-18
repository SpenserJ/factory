#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [command, arg, ...args] = process.argv.slice(2);
const { FACTORY_HOME: home, SEED: seed } = process.env;
const dir = join(home, "factory workspaces");
const state = join(home, "catalog");
const catalog = existsSync(state) ? JSON.parse(readFileSync(state)) : [];
if (command === "add") {
  assert.ok(catalog.some((w) => w.root === process.cwd()));
  mkdirSync(arg, { recursive: true });
  process.exit();
}
assert.equal(process.env.WORKFLOWS_WORKSPACES_ROOT, dir);
const modern = ["reject", "skip", "ready"].some((file) => existsSync(join(home, file)));
if (arg === "--json" && args.includes("--help")) process.exit(modern ? 0 : 1);
if (command === "remove") {
  const root = arg;
  assert.ok(catalog.some((w) => w.root === root));
  assert.deepEqual(args.slice(0, 2), ["--yes", "--json"]);
  writeFileSync(join(home, "removal"), JSON.stringify(args), { flag: "a" });
  if (existsSync(join(root, "stray")) && !args.includes("--force")) {
    console.log(JSON.stringify({ error: { message: "Undeclared content: stray", reason: "undeclared-content" } }));
    process.exit(1);
  }
  if (existsSync(join(root, "dirty")) && !args.includes("--force")) {
    console.log(JSON.stringify({ error: { message: "Uncommitted edits in app", reason: "dirty-worktree" } }));
    process.exit(1);
  }
  rmSync(root, { recursive: true });
  console.log(JSON.stringify({ root }));
  process.exit();
}
function report(workspace, changed) {
  writeFileSync(state, JSON.stringify(catalog));
  if (args.at(-1) === "--json") console.log(JSON.stringify({ workspace, changed }));
  else console.log("Human-readable output only");
  process.exit();
}
if (command === "list") {
  assert.equal(arg, "--json");
  console.log(JSON.stringify(catalog));
  process.exit();
}
if (command === "add-pr") {
  const item = catalog.find((w) => w.root === process.cwd());
  assert.ok(item);
  if (existsSync(join(home, "skip"))) report(item, false);
  if (arg.startsWith("https://github.com/example/app/")) process.exit();
  if (!existsSync("other/lib")) {
    execFileSync("git", ["clone", "-q", "app", "other/lib"]);
    execFileSync("git", ["-C", "other/lib", "remote", "set-url", "origin", join(home, "fork")]);
    execFileSync("git", [
      "-C",
      "other/lib",
      "config",
      `url.${join(process.cwd(), "app")}.insteadOf`,
      "https://github.com/other/lib.git",
    ]);
    execFileSync("git", ["-C", "app", "update-ref", `refs/pull/${arg.split("/").at(-1)}/head`, "HEAD"]);
    writeFileSync("other/lib/.git/info/exclude", "pin\n");
  }
  writeFileSync("other/lib/pin", arg);
  item.entries.push({ name: "other/lib", role: "context", ref: "topic", pr: { url: arg } });
  report(item, true);
}
assert.equal(command, "create");
if (existsSync(join(home, "fail-create"))) {
  console.error("clone refused");
  process.exit(1);
}
assert.deepEqual(
  args.slice(0, 2).map((a) => a.toLowerCase()),
  ["--project", "example/app"],
);
const writable = args[2] === "--branch";
if (writable) assert.ok(args[3]);
const root = join(dir, arg);
const existing = catalog.find((w) => w.root === root);
if (existing) {
  rmSync(join(root, "reject"), { force: true });
  report(existing, false);
}
mkdirSync(root, { recursive: true });
mkdirSync(join(root, ".workflows"));
writeFileSync(join(root, ".workflows/workspace.json"), JSON.stringify({ defaultOwner: "example" }));
if (existsSync(join(home, "reject"))) writeFileSync(join(root, "reject"), "");
if (existsSync(join(home, "hold-create-session"))) writeFileSync(join(root, "hold-next"), "");
cpSync(join(seed, "example/app"), join(root, "app"), { recursive: true });
const entries = [{ name: "app", role: writable ? "feature" : "context", ref: writable ? args[3] : "main" }];
for (let i = writable ? 4 : 2; i < args.length && args[i] !== "--json"; i += 2) {
  assert.equal(args[i], "--include");
  mkdirSync(join(root, args[i + 1]), { recursive: true });
  entries.push({ name: args[i + 1], role: "context", ref: "main" });
}
catalog.push({ name: arg, root, entries });
report(catalog.at(-1), true);

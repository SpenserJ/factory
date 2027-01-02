#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

if (import.meta.main) {
  try {
    const output = workspaces(process.argv.slice(2), process.env, process.cwd());
    if (output) console.log(output);
  } catch (error) {
    if (error.code !== 1) throw error;
    if (error.stdout) console.log(error.stdout);
    if (error.message) console.error(error.message);
    process.exitCode = 1;
  }
}

export function workspaces([command, arg, ...args], env, cwd) {
  const { FACTORY_HOME: home, SEED: seed } = env;
  function fail(message = "", stdout = "") {
    throw Object.assign(Error(message), { code: 1, stdout, stderr: message });
  }
  const dir = join(home, "factory workspaces");
  const state = join(home, "catalog");
  const catalog = existsSync(state) ? JSON.parse(readFileSync(state)) : [];
  if (command === "add") {
    assert.ok(catalog.some((w) => w.root === cwd));
    mkdirSync(join(cwd, arg), { recursive: true });
    return "";
  }
  assert.equal(env.WORKFLOWS_WORKSPACES_ROOT, dir);
  const modern = ["reject", "skip", "ready"].some((file) => existsSync(join(home, file)));
  if (arg === "--json" && args.includes("--help")) return modern ? "" : fail();
  if (command === "remove") {
    const root = arg;
    assert.ok(catalog.some((w) => w.root === root));
    assert.deepEqual(args.slice(0, 2), ["--yes", "--json"]);
    writeFileSync(join(home, "removal"), JSON.stringify(args), { flag: "a" });
    if (existsSync(join(root, "stray")) && !args.includes("--force")) {
      fail("", JSON.stringify({ error: { message: "Undeclared content: stray", reason: "undeclared-content" } }));
    }
    if (existsSync(join(root, "dirty")) && !args.includes("--force")) {
      fail("", JSON.stringify({ error: { message: "Uncommitted edits in app", reason: "dirty-worktree" } }));
    }
    rmSync(root, { recursive: true });
    return JSON.stringify({ root });
  }
  function report(workspace, changed) {
    writeFileSync(state, JSON.stringify(catalog));
    return args.at(-1) === "--json" ? JSON.stringify({ workspace, changed }) : "Human-readable output only";
  }
  if (command === "list") {
    assert.equal(arg, "--json");
    return JSON.stringify(catalog);
  }
  if (command === "add-pr") {
    const item = catalog.find((w) => w.root === cwd);
    assert.ok(item);
    if (existsSync(join(home, "skip"))) return report(item, false);
    if (arg.startsWith("https://github.com/example/app/")) return "";
    if (!existsSync(join(cwd, "other/lib"))) {
      const git = (...args) => execFileSync("git", args, { cwd });
      git("clone", "-q", "app", "other/lib");
      git("-C", "other/lib", "remote", "set-url", "origin", join(home, "fork"));
      git("-C", "other/lib", "config", `url.${join(cwd, "app")}.insteadOf`, "https://github.com/other/lib.git");
      git("-C", "app", "update-ref", `refs/pull/${arg.split("/").at(-1)}/head`, "HEAD");
      writeFileSync(join(cwd, "other/lib/.git/info/exclude"), "pin\n");
    }
    writeFileSync(join(cwd, "other/lib/pin"), arg);
    item.entries.push({ name: "other/lib", role: "context", ref: "topic", pr: { url: arg } });
    return report(item, true);
  }
  assert.equal(command, "create");
  if (existsSync(join(home, "fail-create"))) {
    fail("clone refused");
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
    return report(existing, false);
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
  return report(catalog.at(-1), true);
}

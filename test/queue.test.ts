import assert from "node:assert/strict";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { dev, fixture } from "./fixture.ts";

test("queue separates options from string parameters and passes everything after -- literally", async (t) => {
  const { cli, configure, adopt } = fixture(t, "process");
  const { workspace } = adopt();
  const string = { type: "string" };
  configure({ dev: { ...dev, params: { ...dev.params, value: string, first: string, second: string } } });
  const { stdout } = await cli(
    "queue",
    "--paused",
    "dev",
    "app#27",
    "--workspace",
    workspace,
    "001",
    "false",
    "--",
    "--help",
    "--paused",
  );
  const request = JSON.parse(stdout);
  assert.equal(request.workspace, workspace);
  assert.deepEqual(request.params, {
    issue: "example/app#27",
    note: "001",
    value: "false",
    first: "--help",
    second: "--paused",
  });
  assert.deepEqual(JSON.parse((await cli("list")).stdout), [request]);
  await assert.rejects(
    cli("queue", "dev", "app#28", "--paused", "false", "001", "a", "b", "c"),
    /too many parameters/i,
  );
});

for (const xdg of ["custom", "", "relative"]) {
  test(`queue reads ${xdg === "custom" ? "XDG config" : `~/.config for ${xdg || "empty"} XDG_CONFIG_HOME`}`, async (t) => {
    const { home, cli, env } = fixture(t, "process");
    const root = join(home, xdg === "custom" ? "custom" : ".config");
    const dir = join(root, "factory");
    mkdirSync(dir, { recursive: true });
    renameSync(join(home, "config.json"), join(dir, "config.json"));
    Object.assign(env, { HOME: home, FACTORY_HOME: undefined, XDG_CONFIG_HOME: xdg === "custom" ? root : xdg });
    const result = await cli("queue", "--paused", "dev", "app#1");
    assert.equal(JSON.parse(result.stdout).key.issue, "example/app#1");
  });
}

test("queue validates even unused pipelines and never prompts on pipes", async (t) => {
  const { cli, configure } = fixture(t, "process");
  const queue = (...args: string[]) => cli("queue", "--paused", "dev", ...args);
  configure({ dev, other: { ...dev, items: [...dev.items, ...dev.items] } });
  await assert.rejects(queue("app#1"), /other.*duplicate.*implement/i);
  configure({ dev: { ...dev, items: [...dev.items, { kind: "step", name: "Implement", prompt: "/again" }] } });
  await assert.rejects(queue("app#1"), /duplicate.*Implement/i);
  configure({ dev });
  await assert.rejects(queue(), /missing.*issue/i);
  await assert.rejects(queue("not-an-issue"), /invalid.*work-item/i);
  configure({ dev: { ...dev, key: ["note"] } });
  await assert.rejects(queue("app#1"), /key.*note/i);
});

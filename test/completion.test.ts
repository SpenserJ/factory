import { waitFor } from "./wait-for.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { fixture } from "./fixture.ts";

test("missing MCP discovery fails explicitly; Retry accepts only identical repeats", async (t) => {
  const { read, cli, adopt, env } = fixture(t, "process");
  env.NODE_OPTIONS = `--import=${new URL("./expire-discovery.mjs", import.meta.url).href}`;
  const { workspace } = adopt();
  writeFileSync(join(workspace, "skip-mcp"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  await waitFor(async () =>
    assert.match((await read("show", id)).error, /Factory MCP setup failed: Copilot did not discover completion tools/),
  );
  const failed = await read("show", id);
  assert.ok(!existsSync(join(workspace, failed.folder, failed.step, "HANDOFF.md.received")));
  renameSync(join(workspace, "skip-mcp"), join(workspace, "finish"));
  writeFileSync(join(workspace, "finish"), "duplicates");
  await cli("retry", id);
  await waitFor(async () => assert.equal((await read("show", id)).status, "done"));
  const done = await read("show", id);
  assert.equal(readFileSync(join(workspace, done.folder, done.step, "HANDOFF.md.repeated"), "utf8"), "complete_step");
});

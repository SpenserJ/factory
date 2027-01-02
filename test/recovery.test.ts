import assert from "node:assert/strict";
import { test } from "vitest";
import { commands } from "../cli/commands.ts";
import { daemonRequest, fixture } from "./fixture.ts";

test("a delayed Stop Step cannot interrupt a fresh retry", async (t) => {
  const { cli, adopt, home, read, request } = fixture(t);
  const { workspace } = adopt();
  const { id, runId, generation } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const stop = `/stop-step/${id}/${runId}/${generation}`;
  for (const path of [`/cancel/${id}`, `/cancel/${id}/${generation}`, `/cancel/${id}/${runId}`, `${stop}.5`])
    assert.equal((await daemonRequest(home, "POST", path)).status, 400);
  assert.equal((await daemonRequest(home, "POST", `/cancel/missing/${runId}/${generation}`)).status, 404);
  assert.equal((await daemonRequest(home, "POST", `/cancel/${id}/${crypto.randomUUID()}/${generation}`)).status, 409);
  await request("POST", stop);
  await request("POST", `/retry/${id}/${runId}/${generation}`);
  const stale = await daemonRequest(home, "POST", stop);
  assert.equal(stale.status, 409);
  assert.match(await stale.json(), /attempt changed/i);
  assert.equal((await read("show", id)).status, "running");
});

test("CLI Cancel does not retarget after a retry between lookup and submission", async (t) => {
  const { cli, adopt, request, read } = fixture(t);
  const { workspace } = adopt();
  const { id, runId, generation } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const paths: string[] = [];
  const command = commands(async (method, path) => {
    paths.push(path);
    const result = await request(method, path);
    if (paths.length === 1) {
      await cli("stop-step", id);
      await cli("retry", id);
    }
    return result;
  }, {});
  await assert.rejects(command.parseAsync(["cancel", id], { from: "user" }), /attempt changed/i);
  assert.deepEqual(paths, [`/runs/${id}`, `/cancel/${id}/${runId}/${generation}`]);
  assert.equal((await read("show", id)).status, "running");
});

import assert from "node:assert/strict";
import { test } from "vitest";
import { daemonRequest, fixture } from "./fixture.ts";

test("a delayed Stop Step cannot interrupt a fresh retry", async (t) => {
  const { cli, adopt, home, read, request } = fixture(t);
  const { workspace } = adopt();
  const { id, generation } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const stop = `/stop-step/${id}/${generation ?? 0}`;
  await request("POST", stop);
  await request("POST", `/retry/${id}`);
  const stale = await daemonRequest(home, "POST", stop);
  assert.equal(stale.status, 409);
  assert.match(await stale.json(), /attempt changed/i);
  assert.equal((await read("show", id)).status, "running");
});

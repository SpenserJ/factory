import { waitFor } from "../wait-for.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "vitest";
import { dev, fixture } from "../fixture.ts";
import { record } from "./record.ts";

async function setup(t: TestContext, resume: boolean, monitor = false) {
  const { cli, configure, adopt, read } = fixture(t);
  const { workspace } = adopt();
  const put = (name: string, value = "") => writeFileSync(join(workspace, name), value);
  configure({
    dev: {
      ...dev,
      items: [
        ...dev.items,
        {
          kind: "step",
          name: "check",
          returnLimit: 3,
          prompt: "/check",
          routes: { changes: { target: "implement", description: "Fix a reproducible failure." } },
        },
        {
          kind: "step",
          name: "monitor",
          returnLimit: 1,
          prompt: "/monitor",
          routes: { retest: { target: "check", description: "Repeat verification." } },
        },
      ],
    },
  });
  put("finish");
  if (resume) put("resume");
  put(
    "outcome-check",
    JSON.stringify({ outcome: "changes", reason: "test failed", revision: "r1", evidence: "fix rounding" }),
  );
  if (monitor) {
    put("outcome-monitor", retest);
    put("outcome-monitor.next", retest);
  }
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  return { cli, put, show: () => read("show", id) };
}

const retest = JSON.stringify({
  outcome: "retest",
  reason: "missing assertion",
  revision: "r2",
  evidence: "check totals",
});

test("grant one extra visit and inspect its history", async (t) => {
  const { cli, put, show } = await setup(t, true, true);
  const { page, click, shot } = await record(t, "revisit-extra");
  await page.goto((await cli("open", "--print")).stdout.trim());
  await click(page.getByText("Run 1: blocked"));
  const dialog = page.getByRole("dialog");
  await dialog.getByText(/Return limit reached/).waitFor();
  assert.equal((await show()).routing.bySource.monitor.remaining, 0);
  await dialog.getByText("check: 2 of 3 automatic returns left").first().waitFor();
  await shot("limit");
  put("outcome-monitor", retest);
  await dialog.getByLabel("Optional guidance").fill("use cents");
  await click(dialog.getByRole("button", { name: "Allow one extra visit" }));
  await waitFor(async () => assert.equal((await show()).routing.returns.length, 3), { timeout: 10000 });
  await dialog.waitFor({ state: "hidden" });
  await click(page.getByText("Run 1: blocked"));
  await dialog
    .getByText(/Return limit reached for monitor: 0 automatic/)
    .first()
    .waitFor();
  const history = dialog.getByRole("region", { name: "Visit history" });
  await click(history.getByText("check", { exact: true }));
  await history.getByText(/Return 3 from monitor at r2: missing assertion.*check totals use cents/).waitFor();
  await shot("history");
  await click(dialog.getByRole("button", { name: "Cancel Run" }));
  await waitFor(async () => assert.equal((await show()).status, "cancelled"), { timeout: 10000 });
});

test("recover a failed resume with a fresh Session", async (t) => {
  const { cli, put, show } = await setup(t, false);
  const { page, click, shot } = await record(t, "revisit-recovery");
  await page.goto((await cli("open", "--print")).stdout.trim());
  await click(page.getByRole("button", { name: "Context" }));
  await click(page.getByRole("button", { name: "Open Task" }));
  const dialog = page.getByRole("dialog");
  await dialog.getByText(/Start fresh uses permitted history/).waitFor();
  assert.equal((await show()).routing.returns.length, 1);
  await shot("failed-resume");
  put("resume");
  await click(dialog.getByRole("button", { name: "Start fresh" }));
  await waitFor(async () => assert.equal((await show()).status, "done"), { timeout: 10000 });
  await dialog.waitFor({ state: "hidden" });
  await click(page.getByText("Run 1: done"));
  await dialog.getByText("Run 1: done").waitFor();
  const done = await show();
  assert.equal(done.status, "done");
  assert.equal(done.routing.returns.length, 1);
  assert.notEqual(done.steps[0].sessionId, done.steps[0].attempts[0].sessionId);
  await shot("recovered");
});

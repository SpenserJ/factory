import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { dev, fixture } from "../fixture.ts";
import { record } from "./record.ts";

test("move a waiting Run to its next Step", async (t) => {
  const { read, cli, configure, adopt } = fixture(t);
  const { workspace } = adopt();
  configure({
    dev: {
      ...dev,
      items: [...dev.items, { kind: "step", name: "review", prompt: "/review" }],
    },
  });
  writeFileSync(join(workspace, "finish"), "");
  writeFileSync(join(workspace, "ask-implement"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#42", "--workspace", workspace)).stdout);
  const { page, click, shot } = await record(t, "recovery-move");
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Run 1: waiting").waitFor();
  await shot("waiting");
  await click(page.getByText("Open Task"));
  await click(page.getByRole("button", { name: "Move to Step" }));
  await page.getByText(/Skip: implement/).waitFor();
  await page.getByLabel("Optional instructions").fill("Continue with the review");
  await shot("move-preview");
  await click(page.getByRole("button", { name: "Confirm move" }));
  await page.getByText("Run 1: done").waitFor();
  await click(page.getByText("Run 1: done"));
  await page.getByRole("button", { name: "implement: skipped" }).waitFor();
  await page.getByRole("button", { name: "review: done" }).waitFor();
  assert.deepEqual(
    (await read("show", id)).steps.map((step: { status: string }) => step.status),
    ["skipped", "done"],
  );
  await shot("moved");
});

test("restart a waiting Step with a fresh Session", async (t) => {
  const { read, cli, adopt } = fixture(t);
  const { workspace } = adopt();
  writeFileSync(join(workspace, "finish"), "");
  writeFileSync(join(workspace, "ask-implement"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#43", "--workspace", workspace)).stdout);
  const { page, click, shot } = await record(t, "recovery-restart");
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Run 1: waiting").waitFor();
  const before = await read("show", id);
  await click(page.getByText("Open Task"));
  await click(page.getByRole("button", { name: "Restart Step" }));
  await page.getByText(/Previous Sessions: copilot-/).waitFor();
  await page.getByRole("combobox", { name: "Session" }).selectOption("fresh");
  await shot("restart-preview");
  rmSync(join(workspace, "ask-implement"));
  await click(page.getByRole("button", { name: "Confirm restart" }));
  await page.getByText("Run 1: done").waitFor();
  const after = await read("show", id);
  assert.notEqual(after.steps[0].sessionId, before.steps[0].sessionId);
  assert.equal(after.steps[0].attempts[0].sessionId, before.steps[0].sessionId);
  await click(page.getByText("Run 1: done"));
  await page.getByText(/Attempt 1:/).waitFor();
  await shot("restarted");
});

test("check a blocked Wait immediately", async (t) => {
  const { read, home, cli, configure, adopt } = fixture(t);
  const { workspace } = adopt();
  configure({
    dev: {
      ...dev,
      items: [{ kind: "wait", condition: "issue-unblocked", intervalSeconds: 3600 }, ...dev.items],
    },
  });
  writeFileSync(join(workspace, "finish"), "");
  const responsePath = join(home, "response");
  function reply(states: string[]) {
    const nodes = states.map((state, index) => ({
      id: `I${index + 17}`,
      state,
      number: index + 17,
      repository: { nameWithOwner: "example/lib" },
    }));
    writeFileSync(
      responsePath,
      JSON.stringify({
        data: {
          repository: {
            issue: {
              blockedBy: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
            },
          },
        },
      }),
    );
  }
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
if test "$1" = config; then echo https; exit 0; fi
printf 'HTTP/2.0 200 OK\\n\\n'
cat "$FACTORY_HOME/response"
`,
    { mode: 0o700 },
  );
  reply(["OPEN"]);
  const { id } = JSON.parse((await cli("queue", "dev", "app#44", "--workspace", workspace)).stdout);
  const { page, click, shot } = await record(t, "recovery-check");
  await page.goto((await cli("open", "--print")).stdout.trim());
  await click(page.getByText("Run 1: wait", { exact: true }));
  await page.getByRole("dialog").getByText("Waiting on example/lib#17.").waitFor();
  await shot("blocked");
  reply([]);
  await click(page.getByRole("button", { name: "Check now" }));
  await page.getByRole("dialog").getByText("Run 1: done").waitFor();
  const run = await read("show", id);
  assert.equal(run.steps[0].status, "done");
  await shot("cleared");
});

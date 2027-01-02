import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { dev, fixture } from "../fixture.ts";
import { record } from "./record.ts";

test("merge Wait displays its PR, active reaction and queued events", async (t) => {
  const { cli, configure, adopt, request, home } = fixture(t);
  const { workspace } = adopt();
  configure({
    dev: {
      ...dev,
      items: [
        ...dev.items,
        {
          kind: "wait",
          condition: "merged",
          pr: "https://github.com/example/app/pull/12",
          reactions: [{ event: "review-feedback", step: { kind: "step", name: "respond", prompt: "/respond" } }],
        },
      ],
    },
  });
  const repo = { full_name: "example/app" };
  const pull = { state: "open", merged: false, number: 12, base: { repo }, head: { repo } };
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
if test "$2" = --paginate; then echo '[[]]'; exit; fi
test "$4" = --include && echo 'HTTP/2.0 200 OK\n'
echo '${JSON.stringify(pull)}'\n`,
  );
  writeFileSync(join(workspace, "finish"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const { page, shot } = await record(t, "merge-wait");
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Run 1: wait", { exact: true }).click();
  await page.getByText("Wait for merge: example/app#12").waitFor();
  await page.getByText("PR is still open.").waitFor();
  await page.getByText(/^Next check:/).waitFor();
  await shot("watching");
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  await request("POST", `/reactions/${id}`, { event: "review-feedback", id: "first" });
  await page.getByRole("dialog").getByText("Run 1: running").waitFor();
  await page.getByText("Active: respond.1").waitFor();
  await request("POST", `/reactions/${id}`, { event: "review-feedback", id: "second" });
  await page.getByText("Pending: review-feedback (1)").waitFor();
  await shot("reacting");
});

test("closed unmerged PR requires intervention until Retry confirms the merge", async (t) => {
  const { cli, configure, adopt, home, read } = fixture(t);
  const { workspace } = adopt();
  configure({
    dev: {
      ...dev,
      items: [
        ...dev.items,
        {
          kind: "wait",
          condition: "merged",
          pr: "https://github.com/example/app/pull/12",
        },
      ],
    },
  });
  const repo = { full_name: "example/app" };
  function state(merged: boolean) {
    writeFileSync(
      join(home, "response"),
      "HTTP/2.0 200 OK\n\n" +
        JSON.stringify({
          state: "closed",
          merged,
          number: 12,
          base: { repo },
          head: { repo },
        }),
    );
  }
  writeFileSync(
    join(home, "gh"),
    '#!/bin/sh\nif test "$4" = --include; then cat "$FACTORY_HOME/response"; else tail -1 "$FACTORY_HOME/response"; fi\n',
    { mode: 0o700 },
  );
  state(false);
  writeFileSync(join(workspace, "finish"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const { page, click, shot } = await record(t, "merge-retry");
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("example/app#12: PR closed. Resolve and Retry.").waitFor();
  await shot("closed-unmerged");
  state(true);
  await click(page.getByRole("button", { name: "Retry", exact: true }));
  await page.getByText("Done · 1").waitFor();
  assert.equal((await read("show", id)).status, "done");
  await shot("merge-confirmed");
});

for (const scenario of [
  { name: "blocker-cleared", initial: "OPEN", result: "blocked", final: ["CLOSED"], outcome: "resumed" },
  { name: "blocker-unknown", initial: "UNKNOWN", result: "unknown", final: [], outcome: "confirmed-clear" },
  { name: "jira-blocker", initial: "new", result: "blocked", final: ["done"], outcome: "handoff", jira: true },
]) {
  const issue = scenario.jira ? "APP-42" : "example/app#42";
  test(`${scenario.result} blocker status holds the Run without a Session until ${issue} is clear`, async (t) => {
    const { read, home, cli, configure, adopt } = fixture(t);
    const { workspace } = adopt();
    configure({
      dev: { ...dev, items: [{ kind: "wait", condition: "issue-unblocked", intervalSeconds: 1 }, ...dev.items] },
    });
    writeFileSync(join(home, scenario.jira ? "acli" : "gh"), '#!/bin/sh\ncat "$FACTORY_HOME/response"\n', {
      mode: 0o700,
    });
    function response(states: string[]) {
      if (scenario.jira) {
        const issuelinks = states.map((key) => ({
          type: { inward: "is blocked by" },
          inwardIssue: { key: "LIB-17", fields: { status: { statusCategory: { key } } } },
        }));
        return writeFileSync(join(home, "response"), JSON.stringify({ key: issue, fields: { issuelinks } }));
      }
      const blockedBy = {
        totalCount: states.length,
        pageInfo: { hasNextPage: false },
        nodes: states.map((state, i) => ({
          state,
          id: String(i),
          number: i + 17,
          repository: { nameWithOwner: "example/lib" },
        })),
      };
      writeFileSync(
        join(home, "response"),
        `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify({ data: { repository: { issue: { blockedBy } } } })}`,
      );
    }
    response([scenario.initial]);
    const { id } = JSON.parse((await cli("queue", "dev", issue, "--workspace", workspace)).stdout);
    const show = () => read("show", id);
    const { page, shot } = await record(t, scenario.name);
    await page.goto((await cli("open", "--print")).stdout.trim());
    await page.getByText("Run 1: wait", { exact: true }).click();
    await page.getByText(`${issue}: Waiting for issue blockers to clear.`).waitFor();
    if (scenario.result === "unknown") {
      await page.getByText("Readiness unknown. Could not verify all blockers.").waitFor();
    } else {
      await page.getByText("Still blocked.").waitFor();
      await page
        .getByRole("dialog")
        .getByText(`Waiting on ${scenario.jira ? "LIB-17" : "example/lib#17"}.`)
        .waitFor();
    }
    await page.getByText(/^Next check:/).waitFor();
    const held = await show();
    assert.equal(held.status, "wait");
    assert.equal(held.sessionId, "");
    await shot(scenario.result);

    writeFileSync(join(workspace, "finish"), "");
    response(scenario.final);
    await page.getByRole("dialog").getByText("Run 1: done").waitFor();
    await page.getByRole("button", { name: "implement: done" }).waitFor();
    await page
      .locator(".pane .markdown")
      .getByText(/No changes needed/)
      .waitFor();
    assert.equal((await show()).status, "done");
    await shot(scenario.outcome);
  });
}

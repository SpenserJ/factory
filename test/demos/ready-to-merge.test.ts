import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { dev, fixture } from "../fixture.ts";
import { record } from "./record.ts";

const pr = "https://github.com/example/app/pull/12";
const sha = "a".repeat(40);

async function task(t: Parameters<typeof fixture>[0], name: string) {
  const { home, cli, configure, adopt, read } = fixture(t);
  const { workspace } = adopt();
  configure({
    dev: {
      ...dev,
      items: [
        ...dev.items,
        { kind: "wait", condition: "ready-to-merge", pr, intervalSeconds: 1 },
        { kind: "gate", name: "merge", action: "merge" },
      ],
    },
  });
  writeFileSync(join(workspace, "finish"), "");
  const repo = { full_name: "example/app" };
  const pull = { state: "open", merged: false, number: 12, base: { repo }, head: { repo } };
  const merged = { ...pull, state: "closed", merged: true };
  const pageInfo = { hasNextPage: false, endCursor: null };
  const pullRequest = {
    state: "OPEN",
    headRefOid: sha,
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    isDraft: false,
    commits: {
      nodes: [
        {
          commit: {
            oid: sha,
            statusCheckRollup: {
              contexts: {
                totalCount: 2,
                pageInfo,
                nodes: [
                  { __typename: "CheckRun", id: "build", name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
                  { __typename: "StatusContext", id: "lint", context: "lint", state: "SUCCESS" },
                ],
              },
            },
          },
        },
      ],
    },
    reviewThreads: {
      totalCount: 1,
      pageInfo,
      nodes: [
        {
          id: "thread-1",
          path: "src/app.ts",
          isResolved: false,
          comments: { nodes: [{ url: `${pr}#discussion_r1` }] },
        },
      ],
    },
  };
  writeFileSync(join(home, "response"), `HTTP/2.0 200 OK\n\n${JSON.stringify(pull)}`);
  writeFileSync(join(home, "merged"), `HTTP/2.0 200 OK\n\n${JSON.stringify(merged)}`);
  writeFileSync(
    join(home, "graphql"),
    `HTTP/2.0 200 OK\n\n${JSON.stringify({
      data: { repository: { pullRequest } },
    })}`,
  );
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
cd "$FACTORY_HOME"
if test "$1" = pr; then
  echo "$*" >> calls
  cp merged response
elif test "$4" = repos/example/app/pulls/12; then
  tail -1 response
elif test "$5" = repos/example/app/pulls/12; then
  cat response
elif test "$5" = graphql; then
  cat graphql
else
  exit 1
fi
`,
    { mode: 0o700 },
  );
  const { id } = JSON.parse((await cli("queue", "dev", "app#42", "--workspace", workspace)).stdout);
  const { page, click, shot } = await record(t, name);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByRole("button", { name: "Merge", exact: true }).waitFor();
  return {
    home,
    id,
    page,
    click,
    shot,
    show: () => read("show", id),
  };
}

test("review readiness and merge the approved PR", async (t) => {
  const demo = await task(t, "ready-to-merge-approved");
  await demo.click(demo.page.getByRole("button", { name: "Context" }));
  await demo.page.getByText("Merge status: CLEAN. Approvals: APPROVED.").waitFor();
  await demo.page.getByText("Open threads: 1").waitFor();
  await demo.shot("ready");
  await demo.click(demo.page.getByRole("button", { name: "Merge", exact: true }));
  await demo.page.getByText("Done · 1").waitFor();
  assert.equal((await demo.show()).status, "done");
  assert.deepEqual(readFileSync(join(demo.home, "calls"), "utf8").trim().split("\n"), [
    `pr merge ${pr} --squash --match-head-commit ${sha}`,
  ]);
  await demo.shot("merged");
});

test("recognize an external merge without attempting another merge", async (t) => {
  const demo = await task(t, "ready-to-merge-external");
  await demo.page.getByRole("button", { name: "Merge", exact: true }).waitFor();
  await demo.shot("approval-pending");
  writeFileSync(join(demo.home, "response"), readFileSync(join(demo.home, "merged")));
  await demo.page.getByText("Done · 1").waitFor();
  assert.equal((await demo.show()).status, "done");
  assert.equal(existsSync(join(demo.home, "calls")), false);
  await demo.shot("external-merge");
});

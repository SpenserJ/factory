import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { dev, fixture } from "../fixture.ts";
import { record } from "./record.ts";

const url = "https://github.com/example/app/pull/12";

function github(home: string, id: string) {
  const repo = { full_name: "Example/App" };
  const data = {
    number: 12,
    state: "open",
    merged: false,
    head: { repo, ref: `factory/${id}` },
    base: { repo, ref: "main" },
  };
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
test "$4" = repos/example/app/pulls/12 || exit 1
echo '${JSON.stringify(data)}'
`,
  );
}

async function task(t: Parameters<typeof fixture>[0], name: string, report: object) {
  const { home, cli, configure, adopt } = fixture(t);
  const { workspace } = adopt();
  const put = (file: string, value: unknown) =>
    writeFileSync(join(workspace, file), typeof value === "string" ? value : JSON.stringify(value));
  const reviews = ["my-code-review", "code-review"].map((name) => ({ kind: "step", name, prompt: `/${name}` }));
  configure({
    dev: {
      ...dev,
      items: [
        ...dev.items,
        { kind: "parallel", steps: reviews },
        { kind: "step", name: "address-review", prompt: "/address-review" },
        { kind: "step", name: "pr", prompt: "/pr" },
        { kind: "gate", name: "publish" },
        { kind: "step", name: "next", prompt: "/next" },
      ],
    },
  });
  put("dev-reviews", "");
  put("my-code-review", "[]");
  put("code-review", "[]");
  put("decisions", "None");
  put("pr-draft", {
    items: [
      {
        id: "pr",
        target: { kind: "github-pr", locator: "example/app" },
        content:
          "Action: open\nHead: factory/TASK_ID\nBase: main\nTitle: Draft and open the Task's PR\n\nReviewed changes",
        why: "Let the Task open a reviewed PR and retain its URL.",
      },
    ],
  });
  put("report", report);
  put("finish", "");
  const { id } = JSON.parse((await cli("queue", "--paused", "dev", "app#42", "--workspace", workspace)).stdout);
  const { page, click, shot } = await record(t, name);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await click(page.getByText("Run 1: paused"));
  await click(page.getByRole("button", { name: "Start" }));
  await page.getByRole("heading", { name: "publish: Review Draft" }).waitFor();
  return {
    id,
    home,
    page,
    click,
    shot,
    put,
    show: async () => JSON.parse((await cli("show", id)).stdout),
  };
}

test("review and approve the Task's PR, then record its verified URL", async (t) => {
  const demo = await task(t, "pr-approved", {
    status: "done",
    produced: [url],
    posted: [{ id: "pr", url }],
    missing: [],
  });
  github(demo.home, demo.id);
  await demo.shot("review");
  await demo.click(demo.page.getByRole("button", { name: "Approve (1)" }));
  await demo.page.getByText("Run 1: done").waitFor();
  const run = await demo.show();
  assert.equal(run.prUrl, url);
  assert.match(run.steps.at(-2).handoff, new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  await demo.shot("recorded");
});

test("reconcile an uncertain PR result and preserve its URL", async (t) => {
  const demo = await task(t, "pr-reconcile", {
    status: "failed",
    produced: [],
    posted: [],
    missing: [],
    uncertain: ["pr"],
  });
  github(demo.home, demo.id);
  await demo.shot("review");
  await demo.click(demo.page.getByRole("button", { name: "Approve (1)" }));
  await demo.page.getByRole("heading", { name: "Posting Gate: Confirm uncertain posts" }).waitFor();
  await demo.shot("uncertain");
  const result = demo.page.getByLabel("Result");
  await result.selectOption("posted");
  await demo.page.getByLabel("Posted URL").fill(url);
  await demo.shot("reconcile");
  await demo.click(demo.page.getByRole("button", { name: "Record completion" }));
  await demo.page.getByText("Run 1: done").waitFor();
  assert.equal((await demo.show()).prUrl, url);
  await demo.shot("recorded");
});

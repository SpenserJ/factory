import { waitFor } from "./wait-for.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "vitest";
import { setTimeout as wait } from "node:timers/promises";
import { daemonRequest, dev, fixture } from "./fixture.ts";
import type { Run } from "../shared/index.ts";
import { draft, type Batch } from "../shared/index.ts";
import { postingItem, previewAttachments } from "../daemon/attachments.ts";
import { defined } from "../shared/defined.ts";

const items = ["first", "second"].map((id) => ({
  id,
  content: `Body ${id}`,
  why: "Context",
  target: { kind: "github-issue-comment", locator: "example/app#1" },
}));
const choices = items.map(({ id }) => ({ id, include: true }));
const first = { id: "first", url: "https://github.com/example/app/issues/1#issuecomment-1" };
const second = { id: "second", url: "https://github.com/example/app/issues/1#issuecomment-2" };

test("review attachments resolve in Markdown images only, including inline comments", async (t) => {
  const { home } = fixture(t);
  mkdirSync(join(home, "pr-media"));
  writeFileSync(join(home, "pr-media/report.pdf"), "results");
  const tag = "![pr-media/report.pdf]()";
  const literal = `\`${tag}\`\n\n![pr-media/remote.png](https://example.org/image.png)`;
  const batch: Batch = {
    phase: "preview",
    posted: [],
    items: [
      {
        id: "review",
        target: { kind: "github-pr-review", locator: "example/app#1" },
        content: literal,
        why: "Results",
        include: true,
        review: {
          event: "COMMENT",
          comments: [{ path: "main.ts", line: 1, side: "RIGHT", body: `${tag} and ${tag}` }],
        },
      },
      { id: "other", target: { kind: "jira-comment", locator: "APP-1" }, content: tag, why: "Other", include: true },
    ],
  };
  await previewAttachments({ attachmentRoot: home }, batch);
  const item = defined(batch.items[0]);
  assert.equal(item.attachments?.length, 1);
  assert.equal(batch.items[1]?.attachments, undefined);
  assert.throws(() => postingItem(item), /incomplete/);
  const url = "https://github.com/user-attachments/files/123/report.pdf";
  defined(item.attachments?.[0]).url = url;
  const post = postingItem(item);
  assert.equal(post.content, literal);
  assert.equal(post.review?.comments[0]?.body, `[report.pdf](${url}) and [report.pdf](${url})`);
  assert.ok(!("attachments" in post));
});

test("Draft validation rejects empty content, duplicate IDs and invalid targets", () => {
  for (const change of [
    { content: " " },
    { id: "second" },
    { target: { kind: "merge", locator: "app" } },
    { target: { kind: "github-pr", locator: "" } },
    { target: { kind: "jira-comment", locator: "example/app#1" } },
  ])
    assert.throws(() => draft.parse({ items: [{ ...items[0], ...change }, items[1]] }));
});

async function setup(
  t: TestContext,
  pr?: { prompt: string; gated: boolean; action?: "open" | "update"; condition?: "merged" | "ready-to-merge" },
) {
  const { home, adopt, configure, cli, request, read } = fixture(t);
  const { workspace } = adopt();
  const put = (file: string, value: unknown) => writeFileSync(join(workspace, file), JSON.stringify(value));
  const review = pr
    ? [
        {
          kind: "parallel",
          steps: ["my-code-review", "code-review"].map((name) => ({ kind: "step", name, prompt: `/${name}` })),
        },
        { kind: "step", name: "address-review", prompt: "/address-review" },
        { kind: "step", name: "pr", prompt: pr.prompt },
      ]
    : [];
  const publish = pr?.gated === false ? [] : [{ kind: "gate", name: "publish" }];
  const waits = pr?.condition ? [{ kind: "wait", condition: pr.condition }] : [];
  const ship = pr?.condition === "ready-to-merge" ? [{ kind: "gate", name: "Ship", action: "merge" }] : [];
  configure({
    dev: {
      ...dev,
      items: [...dev.items, ...review, ...publish, ...waits, ...ship, { kind: "step", name: "next", prompt: "/next" }],
    },
  });
  if (pr) {
    put("dev-reviews", true);
    put("my-code-review", []);
    put("code-review", []);
    put("decisions", "None");
    put("pr-draft", {
      items: [
        {
          id: "pr",
          target: { kind: "github-pr", locator: "example/app" },
          content: `Action: ${pr.action ?? "open"}\nHead: factory/TASK_ID\nBase: main\nTitle: Fix\n\nBody`,
          why: "Reviewed",
        },
      ],
    });
  } else put("draft", { items });
  writeFileSync(join(workspace, "finish"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  async function settled(): Promise<Run> {
    for (let i = 0; i < 100; i++) {
      const run: Run = await read("show", id);
      if (run.status !== "running" && run.status !== "wait") return run;
      await wait(40);
    }
    throw Error("Run did not settle");
  }
  async function gate(run: Run, action: string, items: object[], status = 201) {
    const res = await daemonRequest(home, "POST", `/gate/${id}`, { generation: run.generation, action, items });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result));
    if (status === 409) assert.equal(result, "Gate no longer pending");
    if (status === 201) assert.equal(result.runId, run.runId);
    return settled();
  }
  return { put, cli, id, home, workspace, gate, settled, request, preview: await settled() };
}

for (const scenario of ["repair", "repeat", "malformed"])
  test(`misplaced posting receipt after a native Question: ${scenario}`, async (t) => {
    const { put, workspace, gate, preview, request, id, settled } = await setup(t);
    put("misplace", true);
    if (scenario === "malformed") put("broken-receipt-question", true);
    if (scenario === "repeat") {
      put("repeat-misplacement", true);
      put("receipt-question", true);
    }
    put("report", { status: "done", produced: [], posted: [first, second], missing: [] });
    const waiting = await gate(preview, "approve", choices);
    const question = defined(waiting.questions?.[0]);
    assert.equal(question.message, "Permission");
    await request("POST", `/answer/${id}/${waiting.runId}/${question.id}`, { reply: "Yes" });
    if (scenario === "repeat") {
      const followup = await settled();
      const receipt = defined(followup.questions?.[0]);
      assert.equal(receipt.items[0]?.prompt, "Which receipt?");
      await request("POST", `/answer/${id}/${waiting.runId}/${receipt.id}`, { receipt: "Use the original" });
    }
    const result = await settled();
    const repaired = scenario === "repair";
    assert.equal(result.status, repaired ? "done" : "failed", result.error);
    assert.equal(result.steps[1]?.batch?.phase, repaired ? "complete" : "reconcile");
    assert.equal(result.questions, undefined);
    assert.equal(
      readFileSync(join(workspace, defined(preview.folder), preview.step, "HANDOFF.md"), "utf8"),
      preview.handoff,
    );
    assert.equal(readFileSync(join(workspace, "published"), "utf8"), "once");
    const post = defined(result.steps[1]);
    if (scenario === "malformed")
      assert.ok(defined(result.error).includes(`${post.folder}/${post.name}/QUESTIONS.json after posting repairs`));
    const path = `${post.folder}/${post.name}/HANDOFF.md`;
    const transcript = readFileSync(join(workspace, post.folder, post.name, "TRANSCRIPT.md"), "utf8");
    assert.match(transcript, /Publication complete\./);
    const prompts = transcript.split("## Prompt\n\n").slice(1);
    assert.equal(prompts.filter((prompt) => prompt.startsWith("Repair ")).length, repaired ? 1 : 2);
    for (const prompt of prompts) {
      assert.ok(prompt.includes(path));
      assert.match(prompt, /complete_step/);
      assert.match(prompt, /read-only/);
    }
    assert.deepEqual(post.batch?.posted, repaired ? [first, second] : []);
  });

test("GitHub PR receipts match issue numbers and Files changed locators", async (t) => {
  const { put, gate, preview } = await setup(t);
  const pull = "https://github.com/example/app/pull/1";
  put("draft", {
    items: [items[0], { ...items[1], target: { kind: "github-pr-review-comment", locator: `${pull}/files` } }],
  });
  const revised = await gate(preview, "send-back", choices);
  const posted = [
    { ...first, url: `${pull}#issuecomment-1` },
    { ...second, url: `${pull}#discussion_r2` },
  ];
  put("report", { status: "done", produced: [], posted, missing: [] });
  const done = await gate(revised, "approve", choices);
  assert.equal(done.status, "done", done.error);
  assert.deepEqual(done.steps[1]?.batch?.posted, posted);
});

test("a receipt for a different issue cannot complete an approved post", async (t) => {
  const { put, gate, preview } = await setup(t);
  put("report", {
    status: "done",
    produced: [],
    posted: [{ ...first, url: first.url.replace("issues/1", "issues/2") }, second],
    missing: [],
  });
  const failed = await gate(preview, "approve", choices);
  assert.equal(failed.batch?.phase, "reconcile");
  assert.match(defined(failed.error), /comment permalink for first/);
});

test("restart consumes an acknowledged posting submission without another posting Session", async (t) => {
  const { put, workspace, preview, request, id, cli, settled } = await setup(t);
  put("hold-accepted", true);
  put("overwrite-prior-handoff", true);
  put("report", { status: "done", produced: [], posted: [first, second], missing: [] });
  await request("POST", `/gate/${id}`, { generation: preview.generation, action: "approve", items: choices });
  await waitFor(() => assert.ok(existsSync(join(workspace, "accepted"))));
  assert.equal(
    readFileSync(join(workspace, defined(preview.folder), preview.step, "HANDOFF.md"), "utf8"),
    preview.handoff,
  );
  await cli("stop");
  unlinkSync(join(workspace, "hold-accepted"));
  unlinkSync(join(workspace, "report"));
  await cli("show", id);
  const result = await settled();
  assert.equal(result.status, "done", result.error);
  assert.deepEqual(result.steps[1]?.batch?.posted, [first, second]);
  assert.equal(result.steps[1]?.attempts.length, 0);
});

test("rewinding after posting preserves receipts and requires a new decision without replay", async (t) => {
  const { put, id, workspace, gate, settled, request, preview } = await setup(t);
  put("report", { status: "done", produced: [], posted: [first, second], missing: [] });
  writeFileSync(join(workspace, "finish"), "blocked");
  const blocked = await gate(preview, "approve", choices);
  assert.equal(blocked.step, "next");
  writeFileSync(join(workspace, "finish"), "");
  await request("POST", `/recover/${id}`, {
    action: "move",
    runId: blocked.runId,
    updatedAt: blocked.updatedAt,
    destination: "implement",
    mode: "fresh",
    note: "revise",
    bypass: false,
  });
  const revised = await settled();
  assert.equal(revised.batch?.phase, "preview");
  assert.deepEqual(revised.retired?.[0]?.batch?.posted, [first, second]);
  assert.ok(defined(revised.steps[0]).prompt.includes(first.url));
  assert.equal(
    revised.steps.some((s) => s.name.endsWith(".post")),
    false,
  );
  await gate(preview, "approve", choices, 409);
  await gate(revised, "approve", choices, 400);
  const done = await gate(
    revised,
    "approve",
    choices.map((c) => ({ ...c, include: false })),
  );
  assert.equal(done.status, "done");
  assert.equal(defined(done.steps[1]).sessionId, undefined);
});

const pull = { id: "pr", url: "https://github.com/example/app/pull/12" };
function github(home: string, id: string, base = "main", overrides: object = {}) {
  const repo = { full_name: "Example/App" };
  const data = {
    number: 12,
    state: "open",
    merged: false,
    head: { repo, ref: `factory/${id}` },
    base: { repo, ref: base },
    ...overrides,
  };
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
case "$*" in
  "api --hostname github.com repos/example/app/pulls/12") ;;
  "api --hostname github.com --include repos/example/app/pulls/12") printf 'HTTP/2 200 OK\\n\\n' ;;
  *) exit 1 ;;
esac
echo '${JSON.stringify(data)}'
`,
  );
}

test("reviewed PR waits for approval and records the verified receipt across Steps and restart", async (t) => {
  const { home, put, cli, id, gate, preview } = await setup(t, { prompt: "/pr", gated: true });
  assert.equal(preview.step, "pr");
  assert.equal(preview.batch?.phase, "preview");
  assert.ok(preview.steps[4]?.prompt.includes("/address-review/HANDOFF.md"));
  assert.ok(preview.contract?.includes(`factory/${id}`));
  assert.equal(preview.prUrl, undefined);
  github(home, id);
  put("report", { status: "done", produced: [], posted: [pull], missing: [] });
  const done = await gate(preview, "approve", [{ id: "pr", include: true }]);
  assert.equal(done.step, "next", done.error);
  assert.equal(done.prUrl, pull.url);
  assert.ok(done.steps[5]?.handoff?.includes(`produced:\n  - ${pull.url}`));
  await cli("stop");
  assert.equal(JSON.parse((await cli("show", id)).stdout).prUrl, pull.url);
});

test("an ungated /pr Draft is validated and its posted PR is recorded", async (t) => {
  const { home, put, id, gate, preview } = await setup(t, { prompt: "/pr Use the template.", gated: false });
  assert.equal(preview.step, "pr");
  assert.equal(preview.batch?.phase, "preview", preview.error);
  assert.match(defined(preview.steps[4]).prompt, new RegExp(`If you draft the PR instead[^]*Head: factory/${id}`));
  github(home, id);
  put("report", { status: "done", produced: [], posted: [pull], missing: [] });
  const done = await gate(preview, "approve", [{ id: "pr", include: true }]);
  assert.equal(done.step, "next", done.error);
  assert.equal(done.prUrl, pull.url);
  assert.match(defined(done.steps[5]).prompt, /Use gh to open only the approved PR/);
});

test("reconciliation rejects mismatched head and base branches before accepting a verified PR", async (t) => {
  const { home, put, id, gate, preview } = await setup(t, { prompt: "/pr", gated: true });
  put("report", { status: "failed", produced: [], posted: [], missing: [], uncertain: ["pr"] });
  const failed = await gate(preview, "approve", [{ id: "pr", include: true }]);
  github(home, "other");
  const receipt = [{ ...pull, include: false }];
  const pending = await gate(failed, "reconcile", receipt, 400);
  assert.equal(pending.prUrl, undefined);
  github(home, id, "release");
  assert.equal((await gate(pending, "reconcile", receipt, 400)).prUrl, undefined);
  github(home, id);
  const done = await gate(pending, "reconcile", receipt);
  assert.equal(done.prUrl, pull.url);
  assert.ok(done.steps[5]?.handoff?.includes(pull.url));
});

const merged = { state: "closed", merged: true };
const receipt = [{ ...pull, include: false }];

for (const condition of ["merged", "ready-to-merge"] as const) {
  test(`reconciling a merged open after posting exits clears ${condition} without another decision`, async (t) => {
    const { home, workspace, cli, id, gate, preview } = await setup(t, { prompt: "/pr", gated: true, condition });
    writeFileSync(join(workspace, "finish"), "exit");
    const failed = await gate(preview, "approve", [{ id: "pr", include: true }]);
    assert.equal(failed.batch?.phase, "reconcile");
    writeFileSync(join(workspace, "finish"), "");
    github(home, id, "main", merged);
    const done = await gate(failed, "reconcile", receipt);
    assert.equal(done.status, "done", done.error);
    assert.equal(done.step, "next");
    assert.equal(done.prUrl, pull.url);
    const posts = done.steps.filter((step) => step.name === "pr.post");
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.sessionId, undefined);
    assert.equal(posts[0]?.batch?.phase, "complete");
    assert.deepEqual(posts[0]?.batch?.posted, [pull]);
    assert.ok(posts[0]?.handoff?.includes(`produced:\n  - ${pull.url}`));
    await cli("stop");
    const restored: Run = JSON.parse((await cli("show", id)).stdout);
    assert.equal(restored.status, "done");
    assert.equal(restored.prUrl, pull.url);
    assert.deepEqual(
      restored.steps.filter((step) => step.name === "pr.post"),
      posts,
    );
  });
}

for (const action of ["open", "update"] as const) {
  test(`unverified ${action} receipts leave interrupted posting recoverable`, async (t) => {
    const { home, workspace, id, gate, preview } = await setup(t, { prompt: "/pr", gated: true, action });
    writeFileSync(join(workspace, "finish"), "exit");
    const failed = await gate(preview, "approve", [{ id: "pr", include: true }]);
    assert.equal(failed.batch?.phase, "reconcile");
    writeFileSync(join(workspace, "finish"), "");
    const other = { full_name: "example/other" };
    const repo = { full_name: "example/app" };
    const invalid =
      action === "update"
        ? [merged]
        : [
            { state: "closed", merged: false },
            { state: "closed", merged: undefined },
            { state: "open", merged: true },
            { ...merged, number: 13 },
            { ...merged, head: { repo: other, ref: `factory/${id}` } },
            { ...merged, base: { repo: other, ref: "main" } },
            { ...merged, head: { repo, ref: "factory/other" } },
            { ...merged, base: { repo, ref: "release" } },
          ];
    for (const response of invalid) {
      github(home, id, "main", response);
      const pending = await gate(failed, "reconcile", receipt, 400);
      assert.equal(pending.prUrl, undefined);
      assert.equal(pending.generation, failed.generation);
      assert.deepEqual(pending.batch, failed.batch);
    }
    github(home, id);
    assert.equal((await gate(failed, "reconcile", receipt)).status, "done");
  });
}

test("bare /pr requires a valid Task branch before preview even without a declared Gate", async (t) => {
  const { cli, configure, adopt, read } = fixture(t);
  const { workspace } = adopt();
  configure({ dev: { ...dev, items: [{ kind: "step", name: "finish", prompt: "/pr" }] } });
  writeFileSync(
    join(workspace, "pr-draft"),
    JSON.stringify({
      items: [
        {
          id: "pr",
          target: { kind: "github-pr", locator: "example/app" },
          why: "Reviewed",
          content: "Action: open\nHead: other\nBase: main\nTitle: Fix\n\nBody",
        },
      ],
    }),
  );
  writeFileSync(join(workspace, "finish"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  for (let i = 0; i < 30; i++) {
    const run = await read("show", id);
    if (run.status !== "running") {
      assert.equal(run.status, "failed");
      assert.match(run.error, new RegExp(`Head: factory/${id}`));
      return;
    }
    await wait(40);
  }
  assert.fail("PR Step did not finish");
});

test("explicitly reported unattended PRs are verified without a posting Gate", async (t) => {
  const { home, cli, configure, adopt, read } = fixture(t);
  const { workspace } = adopt();
  configure({ dev: { ...dev, items: [{ kind: "step", name: "finish", prompt: "/pr Open the PR." }] } });
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  github(home, id);
  writeFileSync(join(workspace, "report"), JSON.stringify({ status: "done", produced: [pull.url], prUrl: pull.url }));
  writeFileSync(join(workspace, "finish"), "");
  for (let i = 0; i < 30; i++) {
    const run = await read("show", id);
    if (run.status !== "running") return assert.equal(run.prUrl, pull.url, run.error);
    await wait(40);
  }
  assert.fail("PR Step did not finish");
});

test("Gate survives restart, versions send-backs, and retries only known missing posts", async (t) => {
  const { put, cli, id, workspace, gate, settled, preview, request } = await setup(t);
  assert.equal(preview.status, "waiting");
  assert.match(defined(preview.steps[0]).prompt, /Draft even explicitly requested PRs/);
  await cli("stop");
  await cli("show", id);
  put("resume", true);
  const revised = await gate(preview, "send-back", [{ ...choices[0], note: "Shorter" }, defined(choices[1])]);
  assert.equal(revised.sessionId, preview.sessionId);
  assert.notEqual(revised.folder, preview.folder);
  assert.equal(
    readFileSync(join(workspace, defined(preview.folder), preview.step, "HANDOFF.md"), "utf8"),
    preview.handoff,
  );
  assert.match(defined(revised.steps[0]).prompt, /Shorter/);
  await gate(preview, "approve", choices, 409);
  put("report", { status: "failed", produced: [first.url], posted: [first], missing: ["second"] });
  await gate(revised, "approve", [defined(choices[0]), { ...choices[1], note: "Add date" }], 400);
  const partial = await gate(revised, "approve", choices);
  assert.notEqual(partial.sessionId, revised.sessionId);
  assert.equal(partial.batch?.phase, "retry");
  for (const destination of ["implement", "next"]) {
    await assert.rejects(
      request("POST", `/recover/${id}`, {
        action: "move",
        runId: partial.runId,
        updatedAt: partial.updatedAt,
        destination,
        mode: "fresh",
        note: "",
        bypass: false,
      }),
      /Finish posting or verification/,
    );
  }
  put("report", { status: "done", produced: [second.url], posted: [second], missing: [] });
  await cli("retry", id);
  const done = await settled();
  assert.equal(done.step, "next");
  const post = defined(done.steps[1]);
  const { args, message } = JSON.parse(
    readFileSync(join(workspace, post.folder, post.name, "HANDOFF.md.received"), "utf8"),
  );
  assert.ok(args.includes("--add-dir"));
  const skill = join(args[args.indexOf("--add-dir") + 1], ".github/skills/factory-post/SKILL.md");
  assert.ok(message.includes(skill));
  assert.ok(message.includes(`${post.folder}/${post.name}/HANDOFF.md`));
  assert.match(readFileSync(skill, "utf8"), /^name: factory-post$/m);
  assert.doesNotMatch(post.prompt, /Body first/);
  assert.doesNotMatch(post.prompt, /Add date/);
  assert.deepEqual(post.batch?.posted, [first, second]);
  assert.ok(post.handoff?.includes(first.url) && post.handoff.includes(second.url));
});

test("Skip posting records the decision and continues without a posting Session", async (t) => {
  const { gate, preview } = await setup(t);
  const done = await gate(
    preview,
    "approve",
    choices.map(({ id }) => ({ id, include: false })),
  );
  assert.equal(done.step, "next");
  assert.equal(done.status, "done");
  const post = defined(done.steps[1]);
  assert.ok(!post.sessionId);
  assert.match(defined(post.handoff), /Human chose Skip posting/);
  assert.deepEqual(post.batch?.posted, []);
});

test("unknown posts require reconciliation, not blind retry, and completion needs no posting Session", async (t) => {
  const { put, cli, id, gate, preview, workspace } = await setup(t);
  const revised = await gate(preview, "send-back", choices);
  assert.notEqual(revised.sessionId, preview.sessionId);
  assert.ok(defined(revised.steps[0]).prompt.includes(defined(preview.handoff)));
  writeFileSync(join(workspace, "finish"), "exit");
  const failed = await gate(revised, "approve", [defined(choices[0]), { id: "second", include: false }]);
  assert.equal(failed.batch?.phase, "reconcile");
  assert.doesNotMatch(defined(failed.steps[1]).prompt, /Body second/);
  await assert.rejects(cli("retry", id), /Gate/);
  await gate(failed, "reconcile", [], 400);
  put("finish", "");
  const done = await gate(failed, "reconcile", [{ ...first, include: false }]);
  assert.equal(done.step, "next");
  assert.equal(done.status, "done");
  assert.ok(!defined(done.steps[1]).sessionId);
  assert.ok(defined(done.steps[1]).handoff?.includes(first.url));
});

test("restarting and retrying a failed revision keep the send-back notes", async (t) => {
  const { cli, id, gate, settled, preview, workspace, request } = await setup(t);
  writeFileSync(join(workspace, "finish"), "exit");
  const failed = await gate(preview, "send-back", [{ ...choices[0], note: "Shorter" }, defined(choices[1])]);
  assert.equal(failed.status, "failed");
  await request("POST", `/recover/${id}`, {
    action: "move",
    runId: failed.runId,
    updatedAt: failed.updatedAt,
    destination: failed.step,
    mode: "fresh",
    note: "Keep the examples",
    bypass: false,
  });
  const restarted = await settled();
  assert.equal(restarted.status, "failed");
  assert.match(defined(restarted.steps[0]).prompt, /Shorter.*Keep the examples/s);
  writeFileSync(join(workspace, "finish"), "");
  await cli("retry", id);
  const revised = await settled();
  assert.equal(revised.batch?.phase, "preview");
  assert.match(defined(revised.steps[0]).prompt, /Shorter/);
});

test("material changes return to approval without allowing Clear", async (t) => {
  const { put, cli, id, gate, preview } = await setup(t);
  put("draft", { items: [{ ...items[1], content: "Changed" }] });
  put("report", { status: "blocked", produced: [first.url], posted: [first], missing: ["second"] });
  const blocked = await gate(preview, "approve", choices);
  assert.equal(blocked.batch?.phase, "revise");
  await assert.rejects(cli("clear", id), /Gate/);
  put("report", { status: "done", produced: [second.url], posted: [second], missing: [] });
  const done = await gate(blocked, "approve", [defined(choices[1])]);
  assert.match(defined(done.steps[1]).prompt, /Changed/);
  assert.deepEqual(defined(done.steps[1]).batch?.posted, [first, second]);
});

test("human confirmation of a missing item preserves known receipts and approved content", async (t) => {
  const { put, gate, preview } = await setup(t);
  put("report", { status: "failed", produced: [first.url], posted: [first], missing: [], uncertain: ["second"] });
  const failed = await gate(preview, "approve", choices);
  assert.equal(failed.batch?.phase, "reconcile");
  await gate(failed, "reconcile", choices, 400);
  put("report", { status: "done", produced: [second.url], posted: [second], missing: [] });
  const done = await gate(failed, "reconcile", [defined(choices[1])]);
  assert.doesNotMatch(defined(done.steps[1]).prompt, /Body first/);
  assert.match(defined(done.steps[1]).prompt, /Body second/);
  assert.deepEqual(defined(done.steps[1]).batch?.posted, [first, second]);
});

test("Send back after partial posting revises only missing IDs and preserves receipts across Retry", async (t) => {
  const { put, gate, preview, cli, id, settled } = await setup(t);
  put("draft", { items: [items[1]] });
  put("report", { status: "blocked", produced: [first.url], posted: [first], missing: ["second"] });
  const blocked = await gate(preview, "approve", choices);
  put("draft", { items });
  const failed = await gate(blocked, "send-back", [{ ...choices[1], note: "Shorter" }]);
  assert.equal(failed.status, "failed");
  assert.match(defined(failed.error), /Revise exactly the missing IDs/);
  put("draft", { items: [{ ...items[1], content: "Short" }] });
  await cli("retry", id);
  const revised = await settled();
  assert.equal(revised.batch?.phase, "revise");
  assert.deepEqual(revised.batch.posted, [first]);
  assert.match(defined(revised.steps[1]).prompt, /Shorter/);
  assert.match(defined(revised.steps[1]).prompt, /DRAFT\.json[^\n]*complete_step/);
  assert.doesNotMatch(defined(revised.steps[1]).prompt, /\/factory-post/);
  put("report", { status: "done", produced: [second.url], posted: [second], missing: [] });
  const done = await gate(revised, "approve", [defined(choices[1])]);
  assert.equal(done.step, "next");
  assert.match(defined(done.steps[1]).prompt, /"content":"Short"/);
  assert.doesNotMatch(defined(done.steps[1]).prompt, /Body first/);
  assert.deepEqual(defined(done.steps[1]).batch?.posted, [first, second]);
});

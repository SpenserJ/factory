import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseConfig, restoreRun, type Run } from "../shared/index.ts";
import { browserContext } from "./browser.ts";
import { dev, fixture } from "./fixture.ts";

const check = {
  kind: "step",
  name: "check",
  returnLimit: 1,
  prompt: "/check",
  routes: { changes: { target: "implement", description: "Fix a reproducible failure." } },
};
const monitor = {
  kind: "step",
  name: "monitor",
  prompt: "/monitor",
  routes: { ...check.routes, retest: { target: "check", description: "Repeat verification." } },
  returnLimit: 1,
};
const pipeline = { ...dev, items: [...dev.items, check, monitor] };
const feedback = JSON.stringify({
  outcome: "changes",
  reason: "test failed",
  revision: "r1",
  evidence: "fix rounding",
});
const retest = JSON.stringify({
  outcome: "retest",
  reason: "missing assertion",
  revision: "r2",
  evidence: "check totals",
});
const reviewers = ["my-code-review", "code-review"].map((name) => ({ kind: "step", name, prompt: `/${name}` }));

test("each routed Step requires its own positive limit and earlier serial destinations", () => {
  const parse = (definition: unknown) => parseConfig({ pipelines: { dev: definition } });
  parse({ ...pipeline, returnLimit: 0 });
  for (const returnLimit of [undefined, 0, -1, 0.5, "2"])
    assert.throws(
      () => parse({ ...pipeline, returnLimit: 5, items: [...dev.items, check, { ...monitor, returnLimit }] }),
      /returnLimit/,
    );
  for (const changes of ["implement", { target: "implement" }, { target: "implement", description: " " }])
    assert.throws(() => parse({ ...pipeline, items: [...dev.items, { ...check, routes: { changes } }] }));
  for (const target of ["unknown", "check", "monitor"])
    assert.throws(
      () =>
        parse({
          ...pipeline,
          items: [...dev.items, { ...check, routes: { changes: { target, description: "Fix" } } }, monitor],
        }),
      /earlier serial/,
    );
  assert.throws(() => parse({ ...pipeline, items: [...dev.items, ...dev.items, check] }), /duplicate Step/);
  const parallel = { kind: "parallel", steps: reviewers };
  const reaction = { kind: "wait", condition: "ci-passing", reactions: [{ event: "ci-failed", step: check }] };
  for (const item of [reaction, { ...parallel, steps: reviewers.map((step) => ({ ...step, routes: check.routes })) }])
    assert.throws(() => parse({ ...pipeline, items: [...dev.items, item] }), /only serial Steps/);
  assert.throws(
    () =>
      parse({
        ...pipeline,
        items: [
          ...dev.items,
          parallel,
          { ...check, routes: { changes: { target: "code-review", description: "Fix" } } },
        ],
      }),
    /earlier serial/,
  );
});

function setup(t: TestContext, definition: object = pipeline) {
  const { cli, read, request, configure, adopt, home } = fixture(t);
  const { workspace } = adopt();
  const put = (file: string, value = "") => writeFileSync(join(workspace, file), value);
  configure({ dev: definition });
  put("finish");
  put("outcome-check", feedback);
  async function queue() {
    const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
    const show = async (): Promise<Run> => read("show", id);
    const until = async (status: Run["status"]) => {
      await t.waitFor(async () => assert.equal((await show()).status, status), { timeout: 10000 });
      return show();
    };
    return { id, show, until };
  }
  return { put, queue, cli, configure, request, workspace, home };
}

test("a later monitor returns through independent reviews and requires another publishing decision", async (t) => {
  const { queue, put, request } = setup(t, {
    ...pipeline,
    items: [
      ...dev.items,
      { kind: "parallel", steps: reviewers },
      { kind: "step", name: "address-review", prompt: "/address-review" },
      { kind: "step", name: "pr", prompt: "/pr" },
      { kind: "gate", name: "publish" },
      check,
    ],
  });
  put("resume");
  put("dev-reviews");
  for (const reviewer of reviewers) put(reviewer.name, "[]");
  put("decisions", "None");
  put(
    "pr-draft",
    JSON.stringify({
      items: [
        {
          id: "pr",
          target: { kind: "github-pr", locator: "example/app" },
          content: "Action: open\nHead: factory/TASK_ID\nBase: main\nTitle: Fix\n\nBody",
          why: "Reviewed",
        },
      ],
    }),
  );
  const { until, id } = await queue();
  const skip = (run: Run) =>
    request("POST", `/gate/${id}`, {
      generation: run.generation,
      action: "approve",
      items: [{ id: "pr", include: false }],
    });
  const first = await until("waiting");
  await skip(first);
  const second = await until("waiting");
  assert.equal(second.batch?.phase, "preview");
  assert.equal(second.routing?.bySource.check?.remaining, 0);
  for (const step of second.steps.slice(1, 3)) {
    assert.equal(step.sessionId, step.attempts[0]!.sessionId);
    assert.doesNotMatch(step.prompt, /fix rounding|implement\/HANDOFF/);
  }
  await skip(second);
  await until("done");
});

test("return replays each Step in its own Session, with fresh opt-out and normal first use", async (t) => {
  const { put, queue, workspace, home } = setup(t, {
    ...pipeline,
    items: [...dev.items, { kind: "step", name: "lint", prompt: "/lint", onRevisit: "fresh" }, check, monitor],
  });
  put("native-resume");
  const evidence = "1. totals.test.ts:42 failed.\n2. totals.ts:18 rounds after summing.";
  put("outcome-check", JSON.stringify({ ...JSON.parse(feedback), reason: "Fix rounding", evidence }));
  const { until } = await queue();
  const run = await until("done");
  const [implement, lint, review, final] = run.steps;
  assert.equal(implement!.sessionId, implement!.attempts[0]!.sessionId);
  assert.equal(review!.sessionId, review!.attempts[0]!.sessionId);
  assert.notEqual(lint!.sessionId, lint!.attempts[0]!.sessionId);
  assert.match(implement!.prompt, /Brief: Fix/);
  assert.equal(run.routing?.returns[0]?.evidence, evidence);
  assert.ok(review!.attempts[0]!.handoff?.includes(evidence));
  assert.match(implement!.prompt, /Fix rounding.*totals.test.ts:42.*totals.ts:18/s);
  assert.doesNotMatch(lint!.prompt, /Fix rounding|totals\.ts:18/);
  assert.equal(final!.attempts.length, 0);
  assert.equal(run.routing!.bySource.check?.remaining, 0);
  assert.equal(run.routing!.bySource.monitor?.remaining, 1);
  const tools = (folder: string, name: string) =>
    JSON.parse(readFileSync(join(workspace, folder, name, "HANDOFF.md.received"), "utf8")).tools;
  assert.equal(tools(implement!.folder, "implement").length, 1);
  for (const folder of [review!.folder, review!.attempts[0]!.folder!]) {
    const tool = tools(folder, "check")[1];
    assert.match(tool.description, /one reason.*several observations.*Markdown list/i);
    assert.deepEqual(tool.inputSchema.properties.outcome.oneOf, [
      { const: "changes", description: "Fix a reproducible failure." },
    ]);
    assert.doesNotMatch(JSON.stringify(tool), /implement/);
  }
  const saved = JSON.parse(readFileSync(join(home, "runs", `${run.runId}.json`), "utf8"));
  saved.progress.steps[2].routes = { changes: "implement" };
  assert.equal(restoreRun(JSON.stringify(saved))?.steps[2]?.routes?.changes?.target, "implement");
});

for (const file of ["DRAFT.json", "FINDINGS.json"])
  test(`a return cannot include ${file}`, async (t) => {
    const { put, queue } = setup(t);
    put("return-file", file);
    const { until } = await queue();
    const failed = await until("failed");
    assert.match(failed.error!, /A return cannot include/);
    assert.equal(failed.routing?.bySource.check?.remaining, 1);
  });

test("an acknowledged return survives interruption before end_turn and charges once", async (t) => {
  const { put, queue, workspace, cli } = setup(t);
  put("resume");
  put("finish", "duplicates");
  put("hold-return");
  const { until } = await queue();
  await t.waitFor(() => assert.ok(existsSync(join(workspace, "accepted"))));
  await cli("stop");
  unlinkSync(join(workspace, "hold-return"));
  const run = await until("done");
  assert.equal(run.routing?.returns.length, 1);
  assert.equal(run.routing?.bySource.check?.remaining, 0);
  assert.equal(run.routing?.returns[0]?.evidence, "fix rounding");
  assert.equal(run.steps[1]?.attempts.length, 1);
});

test("a failed return kickoff has its own output and can retry without spending another return", async (t) => {
  const { queue, workspace, put, cli } = setup(t);
  unlinkSync(join(workspace, "finish"));
  const { until, id, show } = await queue();
  const brief = join(workspace, ".factory/runs", (await show()).runId, "BRIEF.md");
  unlinkSync(brief);
  mkdirSync(brief);
  put("resume");
  put("finish");
  const failed = await until("failed");
  assert.match(failed.error!, /Cannot start implement/);
  const step = failed.steps[0]!;
  const previous = step.attempts[0]!;
  assert.ok(previous.folder);
  assert.notEqual(step.log, previous.log);
  assert.equal(existsSync(join(workspace, previous.folder, step.name, "FAILED.md")), false);
  assert.equal(readFileSync(join(workspace, step.folder, step.name, "FAILED.md"), "utf8"), failed.handoff);
  assert.equal(failed.visit?.continuity, "resume");
  rmdirSync(brief);
  await cli("retry", id);
  const done = await until("done");
  assert.equal(done.routing?.returns.length, 1);
  assert.equal(done.steps[0]!.sessionId, previous.sessionId);
});

for (const fresh of [false, true]) {
  test(`failed resume retains evidence through restart and ${fresh ? "explicit fresh" : "Retry"}`, async (t) => {
    const { queue, cli, put, configure, request } = setup(t);
    const { until, id } = await queue();
    const failed = await until("failed");
    assert.match(failed.error!, /Cannot resume/);
    await cli("stop");
    configure({});
    put("resume");
    await until("failed");
    if (fresh)
      await request("POST", `/recover/${id}`, {
        action: "fresh-after-failed-resume",
        runId: failed.runId,
        updatedAt: failed.updatedAt,
      });
    else await cli("retry", id);
    const done = await until("done");
    const step = done.steps[0]!;
    assert.equal(step.sessionId === step.attempts[0]!.sessionId, !fresh);
    assert.match(step.prompt, /fix rounding/);
    if (fresh) assert.match(step.prompt, /own historical Handoff/);
    assert.equal(done.routing!.returns.length, 1);
  });
}

test("undeclared outcomes exhaust repairs and failed execution never routes", async (t) => {
  const { queue, put, cli } = setup(t);
  put("outcome-check", feedback.replace("changes", "typo"));
  const { until, id } = await queue();
  const blocked = await until("failed");
  assert.match(blocked.error!, /Undeclared outcome/);
  put("finish", "failed");
  put("outcome-check", feedback);
  await cli("retry", id);
  assert.equal((await until("failed")).routing!.bySource.check?.remaining, 1);
});

test("a manual rewind keeps addressed evidence after a later invalid revision", async (t) => {
  const { queue, put, request } = setup(t);
  put("resume");
  put("outcome-monitor", retest.replace('"r2"', "42"));
  const { until, id } = await queue();
  const paused = await until("failed");
  assert.match(paused.error!, /revision/);
  await request("POST", `/recover/${id}`, {
    action: "move",
    runId: paused.runId,
    updatedAt: paused.updatedAt,
    destination: "implement",
    mode: "fresh",
    note: "check again",
    bypass: false,
  });
  const done = await until("done");
  const [destination, source] = done.steps;
  assert.equal(done.routing?.returns.length, 1);
  assert.match(destination!.prompt, /test failed.*r1.*fix rounding/);
  assert.match(destination!.prompt, /check again/);
  assert.notEqual(destination!.sessionId, destination!.attempts.at(-1)!.sessionId);
  assert.doesNotMatch(source!.prompt, /fix rounding/);
  assert.equal(source!.sessionId, source!.attempts.at(-1)!.sessionId);
});

test("a manual rewind preserves the remaining allowance and configured route", async (t) => {
  const { queue, put, request } = setup(t);
  put("resume");
  put("outcome-check", JSON.stringify({ outcome: "changes", reason: "incomplete" }));
  const { until, id } = await queue();
  const paused = await until("failed");
  assert.match(paused.error!, /revision.*evidence/s);
  put("outcome-check", feedback);
  await request("POST", `/recover/${id}`, {
    action: "move",
    runId: paused.runId,
    updatedAt: paused.updatedAt,
    destination: "implement",
    mode: "fresh",
    note: "run again",
    bypass: false,
  });
  const done = await until("done");
  assert.equal(done.routing?.returns.length, 1);
  assert.equal(done.steps[0]?.attempts.length, 2);
});

test("restart restores a shared-limit Run without resetting its pending decision or history", async (t) => {
  const { queue, put, cli, configure, request, home } = setup(t);
  put("resume");
  put("outcome-check.next", feedback);
  const { until, id, show } = await queue();
  const paused = await until("blocked");
  assert.equal(paused.routing?.pending?.source, "check");
  await cli("stop");
  configure({});
  const path = join(home, "runs", `${paused.runId}.json`);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  saved.progress.routing = { limit: 1, remaining: 0, returns: paused.routing.returns, pending: paused.routing.pending };
  writeFileSync(path, JSON.stringify(saved));

  const restored = await show();
  assert.deepEqual(restored.routing, {
    ...paused.routing,
    bySource: { check: { limit: 1, remaining: 0 }, monitor: { limit: 1, remaining: 0 } },
  });
  await request("POST", `/recover/${id}`, {
    action: "extra",
    runId: restored.runId,
    updatedAt: restored.updatedAt,
    note: "finish the fix",
  });
  const done = await until("done");
  assert.equal(done.routing?.returns[1]?.guidance, "finish the fix");
  assert.deepEqual(done.routing?.bySource, restored.routing.bySource);
});

test("sources returning to implement spend independent limits; monitor outcomes share its limit across restart", async (t) => {
  const { queue, put, cli, configure, request } = setup(t, {
    ...pipeline,
    items: [...dev.items, { ...check, returnLimit: 3 }, monitor, { kind: "step", name: "later", prompt: "/later" }],
  });
  put("resume");
  put("outcome-monitor", feedback);
  put("outcome-monitor.next", retest);
  const { until, id } = await queue();
  const paused = await until("blocked");
  assert.equal(paused.routing?.pending?.source, "monitor");
  assert.deepEqual(paused.routing?.bySource, {
    check: { limit: 3, remaining: 2 },
    monitor: { limit: 1, remaining: 0 },
  });
  assert.deepEqual(
    paused.routing.returns.map((r) => r.source),
    ["check", "monitor"],
  );
  await assert.rejects(cli("clear", id), /extra visit/);
  await cli("stop");
  configure({});
  put("outcome-monitor", retest);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(8000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Run 1: blocked").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Optional guidance").fill("use cents");
  const response = page.waitForResponse("**/recover/**");
  await dialog.getByRole("button", { name: "Allow one extra visit" }).click();
  const result = await response;
  assert.ok(result.ok(), await result.text());
  const again = await until("blocked");
  assert.equal(again.routing?.returns.length, 3);
  assert.deepEqual(again.routing?.bySource, paused.routing.bySource);
  assert.match(again.steps[1]!.prompt, /use cents/);
  await assert.rejects(
    request("POST", `/recover/${id}`, {
      action: "extra",
      runId: paused.runId,
      updatedAt: paused.updatedAt,
      note: "",
    }),
    /changed/,
  );
  if (!(await dialog.count())) await page.getByText("Run 1: blocked").click();
  await dialog
    .getByText(/Return limit reached for monitor: 0 automatic/)
    .first()
    .waitFor();
  const history = dialog.getByRole("region", { name: "Visit history" });
  assert.equal(await history.getByText("later", { exact: true }).count(), 0);
  await history.getByText("check", { exact: true }).click();
  await history.getByText("check: 2 of 3 automatic returns left").waitFor();
  await history.getByText(/Return 3 from monitor at r2: missing assertion.*check totals use cents/).waitFor();
  await dialog.getByRole("button", { name: "Cancel Run" }).click();
  await until("cancelled");
});

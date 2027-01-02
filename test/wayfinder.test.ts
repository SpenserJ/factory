import { waitFor } from "./wait-for.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { parseConfig, resolveRequest, type RequestRecord, type Run } from "../shared/index.ts";
import { dev, fixture } from "./fixture.ts";
import { splitBatch } from "../daemon/split.ts";
import { defined } from "../shared/defined.ts";

const repo = "example/app";
const issue = (n: number) => `https://github.com/${repo}/issues/${n}`;
const item = (id: string, kind = "github-issue", locator = repo) => ({
  id,
  target: { kind, locator },
  content: `Draft ${id}`,
  why: "Planning",
});

const slice = (id: string, ...blockedBy: string[]) => ({
  ...item(id),
  target: { kind: "github-issue", locator: repo, labels: ["ready-for-agent"] },
  title: `Implement ${id}`,
  content: `From ${issue(1)}`,
  blockedBy,
});

test("split rejects incomplete or cyclic dependencies and wrong destinations", () => {
  const parse = (...items: object[]) => splitBatch({ items }, issue(1));
  assert.throws(() => parse(slice("a", "b")), /Missing blocker/);
  assert.throws(() => parse(slice("a", "b"), slice("b", "a")), /cycle/);
  assert.throws(() => parse(slice("a", "b"), { ...slice("b"), include: false }), /included blocker/);
  assert.throws(() => parse({ ...slice("a"), content: issue(10) }), /Link/);
  const target = { kind: "jira-issue", locator: "APP", issueType: "Task", fields: {}, readiness: "Backlog" };
  assert.throws(() => parse({ ...slice("b"), target }), /github-issue/);
  assert.throws(
    () => parse({ ...slice("a"), target: { ...slice("a").target, locator: "example/other" } }),
    /map repository/,
  );
});

async function clearedChart(t: TestContext, items: object[]) {
  const { home, cli, request, read, suite } = fixture(t);
  const { root } = suite();
  const pipeline = { ...dev, items: [{ kind: "wait", condition: "issue-unblocked" }, ...dev.items] };
  writeFileSync(join(home, "config.json"), JSON.stringify({ pipelines: { dev: pipeline }, workspacesRoot: root }));
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
printf 'HTTP/2 200 OK\\n\\n'
case "$*" in
  *subIssues*) cat "$FACTORY_HOME/map" ;;
  *blockedBy*number=2*) cat "$FACTORY_HOME/empty" ;;
  *blockedBy*number=3*) cat "$FACTORY_HOME/edges" ;;
  *) exit 1 ;;
esac
`,
  );
  function response(file: string, field: string, nodes: object[], parent: object | null = null) {
    const connection = { nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } };
    writeFileSync(
      join(home, file),
      JSON.stringify({ data: { repository: { issue: { parent, [field]: connection } } } }),
    );
  }
  response("map", "subIssues", []);
  response("empty", "blockedBy", []);
  response("edges", "blockedBy", []);
  const { id, workspace }: Run = JSON.parse((await cli("queue", "chart", repo, "Ship")).stdout);
  const put = (file: string, value: object) => writeFileSync(join(workspace, file), JSON.stringify(value));
  async function until(phase: string) {
    await waitFor(async () => {
      const run = await read("show", id);
      assert.notEqual(run.status, "running");
      assert.equal(run.batch?.phase, phase);
    });
    return (await read("show", id)) as Run;
  }
  function gate(run: Run, items: object[], action = "approve") {
    return request("POST", `/gate/${id}`, { generation: run.generation, action, items });
  }
  put("draft", { items: [item("map")] });
  writeFileSync(join(workspace, "finish"), "");
  const chart = await until("preview");
  put("report", { status: "done", produced: [], posted: [{ id: "map", url: issue(1) }], missing: [] });
  put("draft", { items });
  await gate(chart, [{ id: "map", include: true }]);
  const split = await until("preview");
  assert.equal(split.step, "split");
  assert.ok(defined(split.steps.at(-1)).prompt.includes(`Cleared map: ${issue(1)}`));
  assert.deepEqual(
    defined(split.batch).items.map((i) => i.id),
    ["a", "b"],
  );
  const a = { id: "a", include: true };
  const b = { id: "b", include: true };
  return { home, cli, read, id, workspace, split, a, b, gate, put, until, response };
}

test("reconcile keeps a confirmed dependent while filing only its missing blocker", async (t) => {
  const { split, a, b, gate, put, until, response } = await clearedChart(t, [slice("a"), slice("b", "a")]);
  put("report", { status: "failed", produced: [], posted: [], missing: [], uncertain: ["a", "b"] });
  await gate(split, [a, b]);
  const partial = await until("reconcile");
  put("report", { status: "done", produced: [], posted: [{ id: "a", url: issue(2) }], missing: [] });
  response("edges", "blockedBy", [{ id: "I2", state: "OPEN", repository: { nameWithOwner: repo }, number: 2 }]);
  await gate(partial, [a, { ...b, include: false, url: issue(3) }], "reconcile");
  const done = await until("complete");
  assert.deepEqual(done.batch?.posted, [
    { id: "b", url: issue(3) },
    { id: "a", url: issue(2) },
  ]);
});

test("map children and queue failures delay chart triggers until one successful Retry", async (t) => {
  const { home, cli, read, id, split, a, b, gate, put, until, response } = await clearedChart(t, [
    slice("a"),
    slice("b"),
  ]);
  response("empty", "blockedBy", [], { number: 1, repository: { nameWithOwner: "Example/App" } });
  put("report", {
    status: "done",
    produced: [],
    missing: [],
    posted: [
      { id: "a", url: issue(2) },
      { id: "b", url: issue(3) },
    ],
  });
  await gate(split, [a, b]);
  assert.match(defined((await until("retry")).error), /Split verification failed: .*child of/);
  response("empty", "blockedBy", []);
  const file = join(home, "config.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  const pipeline = config.pipelines.dev;
  config.pipelines.review = { ...dev, params: { issue: { type: "pr" } } };
  config.triggers = { next: { source: { pipeline: "chart" }, repo, target: { pipeline: "review", pr: "issue" } } };
  config.pipelines.dev = dev;
  writeFileSync(file, JSON.stringify(config));
  await cli("retry", id);
  const failed = await until("retry");
  assert.match(defined(failed.error), /Cannot queue split/);
  assert.equal(failed.activations, undefined);
  assert.equal((await read("list")).length, 1);
  config.pipelines.dev = pipeline;
  writeFileSync(file, JSON.stringify(config));
  await cli("retry", id);
  const done = await until("complete");
  assert.equal(done.activations?.length, 1);
  assert.match(defined(done.handoff), /without reposting/);
  const tasks: RequestRecord[] = await read("list");
  assert.deepEqual(
    tasks
      .filter((r) => r.pipeline === "dev" && !r.workspace)
      .map((r) => r.key.issue)
      .sort(),
    [`${repo}#2`, `${repo}#3`],
  );
});

test("a cleared chart reconciles a partial split, verifies native blockers and reserves dev work once", async (t) => {
  const { cli, read, id, workspace, split, a, b, gate, put, until, response } = await clearedChart(t, [
    slice("b", "a"),
    slice("a"),
  ]);
  await assert.rejects(gate(split, [a, { ...b, include: false }]), /Send back/);
  await assert.rejects(gate(split, [a, { ...b, note: "edit" }]), /Send back/);
  put("report", {
    status: "failed",
    produced: [],
    posted: [{ id: "a", url: issue(2) }],
    missing: [],
    uncertain: ["b"],
  });
  await gate(split, [a, b]);
  await until("reconcile");
  await cli("stop");
  const partial = await until("reconcile");
  assert.equal((await read("list")).length, 1);
  await gate(partial, [{ id: "b", include: false, url: issue(3) }], "reconcile");
  assert.match(defined((await until("retry")).error), /Missing native blocker/);
  assert.equal((await read("list")).length, 1);
  response("edges", "blockedBy", [{ id: "I2", state: "CLOSED", repository: { nameWithOwner: repo }, number: 2 }]);
  await cli("queue", "--paused", "dev", issue(2));
  await cli("retry", id);
  const done = await until("complete");
  assert.equal(done.status, "done");
  assert.match(defined(done.handoff), /POSTED.json/);
  assert.deepEqual(
    JSON.parse(readFileSync(join(workspace, defined(done.folder), "split.post", "POSTED.json"), "utf8")),
    {
      a: { ref: `${repo}#2`, url: issue(2) },
      b: { ref: `${repo}#3`, url: issue(3) },
    },
  );
  await cli("stop");
  const tasks: RequestRecord[] = await read("list");
  assert.deepEqual(
    tasks
      .filter((r) => !r.workspace)
      .map((r) => r.key.issue)
      .sort(),
    [`${repo}#2`, `${repo}#3`],
  );
});

test("only a configured dev Pipeline adds a split after the chart's map-clear Wait", () => {
  for (const pipelines of [{}, { dev }]) {
    const config = parseConfig({ pipelines });
    const chart = resolveRequest(config, "chart", [repo, "Plan"]);
    const ticket = resolveRequest(config, "ticket", [`${repo}#1`, `${repo}#2`]);
    assert.ok(chart.steps && ticket.steps);
    assert.deepEqual(
      chart.steps.map(({ name, gate }) => [name, gate]),
      [["chart", "Publish-map-and-queue-tickets"], ...(pipelines.dev ? [["split", "File-and-queue-dev"]] : [])],
    );
    assert.equal(chart.progress.hold?.label, "map-clear");
    assert.equal(chart.progress.hold?.after, 1);
    assert.ok(chart.steps[0]?.prompt.startsWith("/wayfinder Plan\nDraft the map first"));
    if (pipelines.dev) assert.ok(chart.steps[1]?.prompt.startsWith("/to-tickets\n"));
    assert.deepEqual(ticket.repos, [repo]);
    assert.deepEqual(
      ticket.steps.map(({ name, gate }) => [name, gate]),
      [["ticket", "Resolve-and-queue-tickets"]],
    );
    assert.ok(ticket.steps[0]?.prompt.startsWith(`/wayfinder ${repo}#1 ${repo}#2\n`));
  }
});

test("Wayfinder reserves both built-in Pipeline names and requires distinct GitHub issues", () => {
  const config = parseConfig({ pipelines: {} });
  for (const name of ["chart", "ticket"])
    assert.throws(() => parseConfig({ pipelines: { [name]: dev } }), {
      message: `Wayfinder reserves the ${name} Pipeline name`,
    });
  for (const ticket of ["ABC-1", issue(1)])
    assert.throws(() => resolveRequest(config, "ticket", ["example/app#1", ticket]), /distinct GitHub/);
});

test("chart and ticket Gates queue only selected children paused; map checks resume after restart", async (t) => {
  const { read, cli, suite, home, setTime } = fixture(t);
  const { root } = suite();
  const put = (name: string, value: unknown) => writeFileSync(join(home, name), JSON.stringify(value));
  put("config.json", { pipelines: {}, workspacesRoot: root });
  setTime(1800000000000);
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
case "$*" in
  *subIssues*owner=example*repo=app*number=1*) printf 'HTTP/2 200 OK\\n\\n'; cat "$FACTORY_HOME/result" ;;
  *) exit 1 ;;
esac
`,
  );
  const reply = (closed?: number) =>
    put("result", {
      data: {
        repository: {
          issue: {
            subIssues:
              closed === undefined
                ? null
                : {
                    totalCount: 2,
                    pageInfo: { hasNextPage: false },
                    nodes: [1, 2].map((n) => ({ id: `I${n}`, state: n <= closed ? "CLOSED" : "OPEN" })),
                  },
          },
        },
      },
    });
  reply(1);
  const queued: Run = JSON.parse((await cli("queue", "chart", repo, "A destination")).stdout);
  const list = (): Promise<RequestRecord[]> => read("list");
  async function until(id: string, ready: (run: Run) => boolean) {
    for (let i = 0; i < 25; i++) {
      const run: Run = await read("show", id);
      if (ready(run)) return run;
      await sleep(40);
    }
    throw Error((await cli("show", id)).stdout);
  }
  async function draft(run: Run, items: object[]) {
    writeFileSync(join(run.workspace, "draft"), JSON.stringify({ items }));
    writeFileSync(join(run.workspace, "finish"), "");
    return until(run.id, (r) => r.batch?.phase === "preview");
  }
  async function approve(run: Run, skip: string[], status = 201) {
    const { origin } = new URL((await cli("open", "--print")).stdout.trim());
    const items = defined(run.batch).items.map(({ id }) => ({ id, include: !skip.includes(id) }));
    const res = await fetch(`${origin}/gate/${run.id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${readFileSync(join(home, "token"), "utf8")}` },
      body: JSON.stringify({ generation: run.generation, action: "approve", items }),
    });
    assert.equal(res.status, status, await res.text());
  }
  function report(run: Run, urls: Record<string, string>) {
    writeFileSync(
      join(run.workspace, "report"),
      JSON.stringify({
        status: "done",
        produced: [],
        missing: [],
        posted: Object.entries(urls).map(([id, url]) => ({ id, url })),
      }),
    );
  }
  const chart = await draft(queued, [item("map"), item("child-a"), item("child-b")]);
  assert.match(chart.inputs.prompt, /^\/wayfinder A destination/);
  await approve(chart, ["map"], 400);
  assert.equal((await list()).length, 1);
  writeFileSync(
    join(chart.workspace, "report"),
    JSON.stringify({
      status: "failed",
      produced: [issue(1)],
      posted: [{ id: "map", url: issue(1) }],
      missing: ["child-a"],
    }),
  );
  await approve(chart, ["child-b"]);
  await until(chart.id, (r) => r.batch?.phase === "retry");
  assert.equal((await list()).length, 1);
  await cli("stop");
  report(chart, { "child-a": issue(2) });
  await cli("retry", chart.id);
  const waiting = await until(chart.id, (r) => r.poll?.result === "blocked");
  assert.ok(waiting.inputs.prompt.includes(issue(1)));
  assert.ok(!waiting.inputs.prompt.includes("Draft map"));
  assert.equal(waiting.hold?.issue, "example/app#1");
  assert.equal(waiting.status, "wait");
  const tasks = await list();
  assert.equal(tasks.length, 2);
  const child = defined(tasks.find((r) => r.pipeline === "ticket"));
  assert.equal(child.workspace, undefined);
  assert.deepEqual(child.params, { map: "example/app#1", ticket: "example/app#2" });
  await assert.rejects(cli("queue", "ticket", issue(1), issue(2)), /Already paused/);
  const started = JSON.parse((await cli("start", child.id)).stdout);
  const ticket = await draft(started, [
    item("resolution", "github-issue-comment", child.params.ticket),
    item("decision", "github-issue-update", issue(1)),
    item("close", "github-issue-close", child.params.ticket),
    item("child-c", "github-issue", "https://github.com/Example/App"),
  ]);
  assert.match(ticket.inputs.prompt, /^\/wayfinder example\/app#1 example\/app#2/);
  assert.ok(!defined(ticket.steps[0]).prompt.includes(chart.runId));
  assert.deepEqual(
    JSON.parse(readFileSync(join(home, "catalog"), "utf8")).map(
      (w: { entries: { role: string }[] }) => defined(w.entries[0]).role,
    ),
    ["context", "context"],
  );
  await approve(ticket, ["decision"], 400);
  report(ticket, {
    resolution: `${issue(2)}#issuecomment-10`,
    decision: issue(1),
    close: issue(2),
    "child-c": issue(3),
  });
  await approve(ticket, []);
  await until(ticket.id, (r) => r.status === "done");
  await cli("stop");
  reply();
  setTime(1800000060000);
  await until(chart.id, (r) => r.poll?.result === "unknown");
  reply(2);
  setTime(1800000120000);
  const done = await until(chart.id, (r) => r.status === "done");
  assert.equal(done.sessionId, waiting.sessionId);
  assert.deepEqual(
    (await list()).filter((r) => !r.workspace).map((r) => r.params.ticket),
    ["example/app#3"],
  );
});

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { parseConfig, resolveRequest, type RequestRecord, type Run } from "../shared/index.ts";
import { fixture } from "./fixture.ts";

const repo = "example/app";
const issue = (n: number) => `https://github.com/${repo}/issues/${n}`;
const item = (id: string, kind = "github-issue", locator = repo) => ({
  id,
  target: { kind, locator },
  content: `Draft ${id}`,
  why: "Planning",
});

test("Wayfinder reserves both built-in Pipeline names and requires distinct GitHub issues", () => {
  const config = parseConfig({ pipelines: {} });
  for (const name of ["chart", "ticket"])
    assert.throws(() => parseConfig({ pipelines: { [name]: config.pipelines[name] } }), /reserves/);
  for (const ticket of ["ABC-1", issue(1)])
    assert.throws(() => resolveRequest(config, "ticket", ["example/app#1", ticket]), /distinct GitHub/);
});

test("chart and ticket Gates queue only selected children paused; map checks resume after restart", async (t) => {
  const { read, cli, suite, home, env } = fixture(t);
  const { root } = suite();
  const put = (name: string, value: unknown) => writeFileSync(join(home, name), JSON.stringify(value));
  put("config.json", { pipelines: {}, workspacesRoot: root });
  put("now", 1800000000000);
  Object.assign(env, { NODE_OPTIONS: `--import=${new URL("clock.mjs", import.meta.url)}` });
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
    const items = run.batch!.items.map(({ id }) => ({ id, include: !skip.includes(id) }));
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
  const child = tasks.find((r) => r.pipeline === "ticket")!;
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
  assert.ok(!ticket.steps[0]!.prompt.includes(chart.runId));
  assert.deepEqual(
    JSON.parse(readFileSync(join(home, "catalog"), "utf8")).map(
      (w: { entries: { role: string }[] }) => w.entries[0]!.role,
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
  put("now", 1800000060000);
  await until(chart.id, (r) => r.poll?.result === "unknown");
  reply(2);
  put("now", 1800000120000);
  const done = await until(chart.id, (r) => r.status === "done");
  assert.equal(done.sessionId, waiting.sessionId);
  assert.deepEqual(
    (await list()).filter((r) => !r.workspace).map((r) => r.params.ticket),
    ["example/app#3"],
  );
});

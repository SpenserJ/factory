import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { join } from "node:path";
import test from "node:test";
import { dev, fixture } from "./fixture.ts";
import { bindCompletion, completionTools } from "../daemon/completion.ts";
import { defined } from "../shared/defined.ts";

test("a reused Session cannot submit with its superseded binding", async (t) => {
  const accepted: string[] = [];
  async function bind(attempt: string, signal: AbortSignal) {
    const tools = completionTools(
      { name: "check", attempts: [], folder: attempt, log: "", prompt: "", originalPrompt: "", status: "running" },
      async () => {
        accepted.push(attempt);
      },
    );
    const server = await bindCompletion(tools, signal);
    t.after(() => server.close());
    server.attach("same-session");
    const env = Object.fromEntries(server.config.env.map(({ name, value }) => [name, value]));
    return async (args: unknown) => {
      const response = await fetch(defined(env.FACTORY_MCP), {
        method: "POST",
        headers: { authorization: `Bearer ${env.FACTORY_GRANT}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "complete_step", arguments: args },
        }),
      });
      return (await response.json()).result;
    };
  }
  const prior = new AbortController();
  const old = await bind("first", prior.signal);
  prior.abort();
  const current = await bind("second", t.signal);
  const args = { status: "done", produced: [], decisions: "Verified", openItems: "None" };
  assert.ok((await old(args)).isError);
  const invalid = await current({ ...args, openItems: "" });
  assert.ok(invalid.isError);
  assert.match(invalid.content[0].text, /openItems/);
  assert.deepEqual(accepted, []);
  assert.ok(!(await current(args)).isError);
  assert.deepEqual(accepted, ["second"]);
});

test("a routed Draft revision neither advertises nor accepts returns", async (t) => {
  const tools = completionTools(
    {
      name: "draft",
      attempts: [],
      folder: "",
      log: "",
      prompt: "",
      originalPrompt: "",
      status: "running",
      routes: { changes: { target: "implement", description: "Fix the implementation" } },
      batch: { phase: "revising", items: [], posted: [] },
    },
    async () => assert.fail("Unexpected submission"),
  );
  assert.deepEqual(
    tools.tools.map((tool) => tool.name),
    ["complete_step"],
  );
  const result = await tools.call(
    { name: "request_return", arguments: { outcome: "changes", reason: "Bug", revision: "r1", evidence: "Failure" } },
    () => t.signal.throwIfAborted(),
  );
  assert.match(defined(result.content[0]).text, /Tool not available/);
});

test("a reaction-only Wait stays paused without creating a Workspace", async (t) => {
  const { read, cli, configure, suite } = fixture(t);
  const { root } = suite();
  configure({
    dev: {
      ...dev,
      items: [{ kind: "wait", condition: "ci-passing", reactions: [{ event: "ci-failed", step: dev.items[0] }] }],
    },
  });
  const { id } = JSON.parse((await cli("queue", "--paused", "dev", "app#1")).stdout);
  await assert.rejects(cli("start", id), /at least one top-level Step/);
  assert.equal((await read("list"))[0].id, id);
  assert.ok(!existsSync(root));
});

test("queue creates a writable primary with context and records factory ownership", async (t) => {
  const { read, cli, configure, suite } = fixture(t);
  const { root, sha } = suite();
  configure({ dev: { ...dev, repos: ["example/app", "other/docs"] } });
  const run = JSON.parse((await cli("queue", "dev", "app#1")).stdout);
  assert.ok(run.workspace.startsWith(`${root}/`));
  assert.ok(existsSync(join(run.workspace, "other/docs")));
  assert.equal(run.startingSha, sha);
  assert.equal((await read("show", run.id)).workspaceOwnership, "factory");
});

test("Start pins a declared PR and the Session can add context from the Workspace root", async (t) => {
  const { cli, configure, suite } = fixture(t);
  const { root } = suite();
  configure({ dev: { ...dev, params: { issue: { type: "pr" } }, repos: ["Example/app", "{{.issue}}"] } });
  const pr = "https://github.com/other/lib/pull/42";
  const paused = JSON.parse((await cli("queue", "--paused", "dev", pr)).stdout);
  assert.ok(!existsSync(root));
  const run = JSON.parse((await cli("start", paused.id)).stdout);
  assert.equal(readFileSync(join(run.workspace, "other/lib/pin"), "utf8"), pr);
  assert.ok(existsSync(join(run.workspace, "other/extra")));
});

test("a skipped dependency PR leaves Start paused without launching a Session", async (t) => {
  const { read, cli, configure, suite, home } = fixture(t);
  suite();
  const pr = "https://github.com/example/app/pull/42";
  configure({ dev: { ...dev, repos: ["example/app", pr] } });
  const paused = JSON.parse((await cli("queue", "--paused", "dev", "app#3")).stdout);
  await assert.rejects(cli("start", paused.id), /did not include PR/);
  const [request] = await read("list");
  assert.equal(request.id, paused.id);
  assert.match(request.error, /app\/pull\/42/);
  assert.equal(request.sessionId, undefined);
  await cli("stop");
  delete request.pulls;
  writeFileSync(join(home, "paused.json"), JSON.stringify([request]));
  configure({ dev });
  await assert.rejects(cli("start", paused.id), /Remove the paused request and requeue/);
});

test("queue retains a created Workspace across a failed launch and retries setup on Start", async (t) => {
  const { read, cli, configure, suite, home } = fixture(t);
  const { root } = suite();
  configure({ dev: { ...dev, repos: ["example/app", "https://github.com/other/lib/pull/42"] } });
  writeFileSync(join(home, "reject"), "");
  await assert.rejects(cli("queue", "dev", "app#4"), /Session refused/);
  await cli("stop");
  const [request] = await read("list");
  assert.equal(request.workspaceOwnership, "factory");
  assert.ok(request.workspace.startsWith(`${root}/`));
  renameSync(join(home, "reject"), join(home, "skip"));
  await assert.rejects(cli("start", request.id), /did not include PR/);
  renameSync(join(home, "skip"), join(home, "ready"));
  const run = JSON.parse((await cli("start", request.id)).stdout);
  assert.equal(run.workspace, request.workspace);
  assert.equal(run.workspaceOwnership, "factory");
});

test("the declared repo's spelling takes precedence over the Workspace root", async (t) => {
  const { cli, configure, adopt } = fixture(t);
  const { workspace, sha } = adopt();
  renameSync(join(workspace, "example"), join(workspace, "Example"));
  configure({ dev: { ...dev, repos: ["Example/app"] } });
  const run = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  assert.equal(run.startingSha, sha);
});

test("immediate kickoff records the Session, repo HEAD, live output and durable Handoff", {
  timeout: 12000,
}, async (t) => {
  const { read, cli, adopt } = fixture(t, "process");
  const { workspace, sha } = adopt();
  const run = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  assert.match(run.sessionId, /^copilot-\d+$/);
  assert.equal(run.startingSha, sha);
  assert.equal(readFileSync(join(workspace, ".factory/runs", run.id, "BRIEF.md"), "utf8").trim(), "Fix example/app#1");
  const show = () => read("show", run.id);
  for (let i = 0; i < 20 && !(await show()).output; i++) await wait(50);
  assert.equal((await show()).output, "Working now");
  writeFileSync(join(workspace, "finish"), "");
  for (let i = 0; i < 20 && (await show()).status === "running"; i++) await wait(50);
  await cli("stop");
  const completed = await show();
  assert.equal(completed.status, "done");
  assert.match(completed.handoff, /No changes needed/);
  assert.equal(completed.output, "Working now");
});

test("missing MCP discovery fails explicitly; Retry accepts only identical repeats", async (t) => {
  const { read, cli, adopt } = fixture(t, "process");
  const { workspace } = adopt();
  writeFileSync(join(workspace, "skip-mcp"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  await t.waitFor(async () => assert.match((await read("show", id)).error, /Factory MCP setup failed/), {
    timeout: 15000,
  });
  const failed = await read("show", id);
  assert.ok(!existsSync(join(workspace, failed.folder, failed.step, "HANDOFF.md.received")));
  renameSync(join(workspace, "skip-mcp"), join(workspace, "finish"));
  writeFileSync(join(workspace, "finish"), "duplicates");
  await cli("retry", id);
  await t.waitFor(async () => assert.equal((await read("show", id)).status, "done"));
  const done = await read("show", id);
  assert.equal(readFileSync(join(workspace, done.folder, done.step, "HANDOFF.md.repeated"), "utf8"), "complete_step");
});

test("an interrupted launch does not report the previous Step's Session or output", async (t) => {
  const { read, cli, configure, adopt } = fixture(t);
  const { workspace } = adopt();
  configure({ dev: { ...dev, items: [...dev.items, { kind: "step", name: "next", prompt: "/next" }] } });
  writeFileSync(join(workspace, "finish"), "hold-next");
  const { id } = JSON.parse((await cli("queue", "dev", "app#7", "--workspace", workspace)).stdout);
  const starting = join(workspace, "starting-next");
  for (let i = 0; i < 60 && !existsSync(starting); i++) await wait(50);
  assert.ok(existsSync(starting));
  const run = await read("show", id);
  assert.equal(run.step, "next");
  assert.equal(run.output, "");
  assert.ok(!run.sessionId && !run.handoff);
  await cli("stop");
  const stopped = await read("show", id);
  assert.equal(stopped.step, "next");
  assert.equal(stopped.steps[0].status, "done");
  assert.equal(stopped.steps[1].status, "failed");
});

test("fresh Steps receive the Brief, a shared contract and only permitted Workspace inputs", async (t) => {
  const { read, cli, configure, adopt } = fixture(t);
  const { workspace } = adopt();
  const publish = "/pr Push the branch and open a pull request.";
  configure(
    {
      dev: {
        ...dev,
        items: [
          ...dev.items,
          { kind: "step", name: "review", prompt: "/review {{.issue}}", model: "sonnet", skipHandoffs: ["implement"] },
          { kind: "step", name: "finish", prompt: publish },
        ],
      },
    },
    {},
    "mai-code-2-flash",
  );
  writeFileSync(join(workspace, "finish"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#5", "--workspace", workspace)).stdout);
  const show = () => read("show", id);
  let run = await show();
  for (let i = 0; i < 20 && run.status === "running"; i++) {
    await wait(50);
    run = await show();
  }
  assert.equal(run.status, "done", run.error);
  await cli("stop");
  const { steps } = await show();
  assert.deepEqual(
    steps.map((s: { output: string }) => s.output),
    ["Working now", "/review example/app#5", publish],
  );
  assert.equal(new Set(steps.map((s: { sessionId: string }) => s.sessionId)).size, 3);
  const folder = `.factory/runs/${id}`;
  const received = (name: string) =>
    JSON.parse(readFileSync(join(workspace, folder, "steps", name, "HANDOFF.md.received"), "utf8"));
  const review = received("review");
  assert.deepEqual(review.args, ["--model", "sonnet"]);
  assert.ok(!review.message.includes("implement"));
  const finish = received("finish");
  assert.deepEqual(received("implement").args, ["--model", "mai-code-2-flash"]);
  assert.deepEqual(finish.args, ["--model", "mai-code-2-flash"]);
  for (const step of steps) {
    const { message, instructions } = received(step.name);
    assert.match(
      instructions,
      /open a PR from the Task's own feature branch or update only that PR's title, description or demo media/,
    );
    assert.match(instructions, /current Step prompt explicitly requests it and no Gate requires a Draft/);
    assert.match(
      instructions,
      /Permission to open does not authorize updates, and permission to update does not authorize creation/,
    );
    assert.match(instructions, /Before opening or updating a PR, including on Retry, check all PR states/);
    assert.match(instructions, /Reuse a single matching open PR/);
    assert.match(instructions, /closed or merged, lookup fails or the result is ambiguous, stop and ask/);
    assert.match(instructions, /Create only on confirmed absence with explicit permission to open/);
    assert.match(message, /Draft all posts except PR creation or updates explicitly permitted by the contract/);
    assert.ok(
      message.startsWith(
        `Brief: Fix example/app#5\n\nStep prompt:\n${step.originalPrompt}\n\nFollow ${folder}/CONTRACT.md.\nOutput: `,
      ),
    );
    assert.equal(message.includes(publish), step.name === "finish");
    assert.ok(!message.includes(".jsonl") && !instructions.includes(".jsonl"));
    assert.ok(!instructions.includes(folder));
    assert.equal(message, step.prompt);
  }
  for (const step of steps.slice(0, 2)) {
    const dir = `${folder}/steps/${step.name}`;
    assert.ok(finish.message.includes(`${dir}/HANDOFF.md`));
    assert.ok(finish.message.includes(`${dir}/TRANSCRIPT.md`));
    const transcript = readFileSync(join(workspace, dir, "TRANSCRIPT.md"), "utf8");
    assert.ok(transcript.includes(step.prompt) && transcript.includes(step.output));
    assert.ok(!transcript.includes("agent_message_chunk"));
  }
});

for (const [mode, reason] of [
  ["truncated", /decisions/],
  ["empty", /produced/],
  ["handwritten", /handwritten Handoff/],
  ["fenced", /Incomplete Handoff/],
  ["blocked", null],
  ["failed", null],
] as const)
  test(`${mode} output cannot advance the Pipeline`, async (t) => {
    const { read, cli, adopt, configure } = fixture(t);
    configure({ dev: { ...dev, items: [...dev.items, { kind: "step", name: "next", prompt: "/next" }] } });
    const { workspace } = adopt();
    writeFileSync(join(workspace, "finish"), mode);
    const run = JSON.parse((await cli("queue", "dev", "app#4", "--workspace", workspace)).stdout);
    let result = run;
    for (let i = 0; i < 20 && result.status === "running"; i++) {
      await wait(50);
      result = await read("show", run.id);
    }
    assert.equal(result.status, mode === "blocked" ? "blocked" : "failed");
    if (reason) {
      assert.match(result.error, reason);
      assert.equal(result.output, "Working nowRepair 1Repair 2");
      assert.match(result.handoff, /status: failed/);
    } else assert.ok(result.steps[0].handoff.includes(`status: ${mode}`));
    assert.equal(result.steps[1].status, "pending");
    assert.equal(result.steps[1].sessionId, undefined);
  });

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "vitest";
import { waitFor } from "./wait-for.ts";
import { browserContext } from "./browser.ts";
import { readinessFixture } from "./wait-fixture.ts";
import { dev, fixture } from "./fixture.ts";
import { defined, type Run } from "../shared/index.ts";

const video = "https://example.org/demo.mp4";
const asset = "https://github.com/user-attachments/assets/12345678-1234-1234-1234-123456789012";
const clip = "![pr-media/clip.webm]()";

async function setup(t: TestContext, approval?: string, feedback = false) {
  const { adopt, cli, configure, home, read, request, env } = fixture(t);
  const { workspace, sha } = adopt();
  const cwd = join(workspace, "example/app");
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  git("init", "--bare", "-q", join(home, "remote"));
  git("push", "-q", join(home, "remote"), "HEAD:refs/heads/main");
  git("remote", "add", "origin", "https://github.com/example/app.git");
  const executable = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(join(git("rev-parse", "--absolute-git-dir"), "info/exclude"), "/pr-media/\n", { flag: "a" });
  mkdirSync(join(cwd, "pr-media"));
  const file = join(cwd, "pr-media/clip.webm");
  writeFileSync(file, "local video");
  writeFileSync(
    join(home, "git"),
    `#!/usr/bin/env node
const {spawnSync} = require("node:child_process");
const args = process.argv.slice(2).map(arg => arg === "https://github.com/example/app.git" ? process.env.HOME+"/remote" : arg);
if (args[0] === "push") require("node:fs").appendFileSync(process.env.HOME+"/writes","push\\n");
process.exit(spawnSync(${JSON.stringify(executable)}, args, {stdio:"inherit"}).status);
`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(home, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const file = process.env.HOME+"/pr";
const args = process.argv.slice(2);
if (!args.includes("--hostname") || !args.includes("github.com")) process.exit(1);
if (args.includes("repos/example/app")) {
  console.log(JSON.stringify({id:35,full_name:"example/app"}));
  process.exit(0);
}
if (args.includes("https://uploads.github.com/user-attachments/assets?repository_id=35&name=clip.webm&content_type=video%2Fwebm")) {
  if (!args.includes("POST") || !args.includes("--input") || fs.readFileSync(0,"utf8") !== "local video") process.exit(1);
  fs.appendFileSync(process.env.HOME+"/writes","upload\\n");
  if (fs.existsSync(file+"-lost-upload")) process.exit(1);
  console.log(JSON.stringify({url:"${asset}"}));
  process.exit(0);
}
const repo = {full_name:"example/app"};
const ref = fs.readFileSync(process.env.HOME+"/branch","utf8");
const head = process.env.HOME+"/remote/refs/heads/"+ref;
const pr = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : null;
if (args.includes("--include")) {
  if (args.includes("graphql")) {
    process.stdout.write(fs.readFileSync(process.env.HOME+(args.includes("checks=next")?"/second":"/first")));
  } else if (args.includes("repos/example/app/pulls/12")) {
    pr.head.sha = fs.readFileSync(head,"utf8").trim();
    console.log("HTTP/2.0 200 OK\\n\\n"+JSON.stringify({...pr,merged:false}));
  } else process.exit(1);
  process.exit(0);
}
if (args.includes("--paginate") && args[3].includes("/12/")) {
  console.log(args[3].endsWith("issues/12/comments") ? '[[{"id":1},{"id":2},{"id":3}]]' : '[[]]');
  process.exit(0);
}
if (args.includes("POST") && args.includes("repos/example/app/issues/12/comments")) {
  fs.appendFileSync(process.env.HOME+"/writes",args.at(-1)+"\\n");
  fs.writeFileSync(file,JSON.stringify({...pr,title:"Changed externally"}));
  const id = args.at(-1) === "body=Corrected the example." ? 31 : 32;
  console.log(JSON.stringify({id,html_url:"https://github.com/example/app/pull/12#issuecomment-"+id}));
  process.exit(0);
}
if (!args.includes("--paginate") && !args.includes("--method")) process.exit(1);
if (args.includes("--paginate")) {
  const query = new URLSearchParams(args.at(-1).split("?")[1]);
  if (query.get("state") !== "all" || query.get("head") !== "example:"+ref || !args.includes("--slurp")) process.exit(1);
  if (fs.existsSync(file+"-interrupt") && fs.existsSync(head)) {
    fs.unlinkSync(file+"-interrupt");
    process.exit(1);
  }
  if (pr) {
    pr.head.sha = fs.readFileSync(head,"utf8").trim();
    if (fs.existsSync(file+"-lag") && pr.head.sha !== "${sha}") {
      pr.head.sha = "${sha}";
      fs.unlinkSync(file+"-lag");
    }
    if (fs.existsSync(file+"-close") && pr.head.sha !== "${sha}") pr.state = "closed";
  }
  const pages = [pr ? [pr] : []];
  if (fs.existsSync(file+"-duplicate")) pages.push([{...pr,number:13}]);
  console.log(JSON.stringify(pages));
} else {
  const method = args[args.indexOf("--method")+1];
  if (method === "PATCH" && !args.includes("repos/example/app/pulls/12")) process.exit(1);
  if (method === "POST" && !args.includes("repos/example/app/pulls")) process.exit(1);
  const fields = args.filter((arg,i)=>args[i-1]==="-f");
  fs.appendFileSync(process.env.HOME+"/writes",method+" "+fields.map(f=>f.split("=")[0]).join(" ")+"\\n");
  if (fs.existsSync(file+"-reject")) {
    console.error("gh: Validation Failed (HTTP 422)");
    process.exit(1);
  }
  const data = pr ?? {number:12,state:"open",merged_at:null,head:{ref,repo},base:{repo,ref:"main"}};
  for(const field of fields) {
    const key = field.split("=")[0];
    if (["title","body"].includes(key)) data[key] = field.slice(key.length+1);
  }
  fs.writeFileSync(file,JSON.stringify(data));
  if (fs.existsSync(file+"-fail")) process.exit(1);
  console.log(JSON.stringify(data));
}
`,
  );
  configure({
    dev: {
      ...dev,
      items: [
        ...dev.items,
        {
          kind: "parallel",
          steps: ["my-code-review", "code-review"].map((name) => ({ kind: "step", name, prompt: `/${name}` })),
        },
        { kind: "step", name: "address-review", prompt: "/address-review" },
        { kind: "step", name: "open-pr", prompt: "/pr" },
        { kind: "gate", name: "Publish", action: "own-pr", approval },
        feedback
          ? {
              kind: "wait",
              condition: "merged",
              reactions: [
                {
                  event: "review-feedback",
                  returnLimit: 1,
                  triage: {
                    kind: "step",
                    name: "diagnose",
                    prompt: "/diagnose",
                    routes: { description: { target: "open-pr", description: "Edit PR text" } },
                  },
                },
              ],
            }
          : { kind: "step", name: "monitor", prompt: "/review" },
      ],
    },
  });
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const branch = `factory/${id}`;
  git("switch", "-qc", branch);
  writeFileSync(join(home, "branch"), branch);
  const put = (name: string, data: unknown) => writeFileSync(join(workspace, name), JSON.stringify(data));
  put("dev-reviews", true);
  put("my-code-review", []);
  put("code-review", []);
  put("findings", []);
  put("block-review", true);
  put("decisions", "None");
  if (feedback) {
    readinessFixture((name) => join(home, name), "https://github.com/example/app/pull/12")(sha, true, false);
    put("resume", true);
    put("report", {
      plans: [
        {
          id: "comment:3",
          decision: "Accept",
          responsePlan: "Corrected the example.",
          requests: [{ outcome: "description", instructions: "Correct the example" }],
        },
        {
          id: "comment:1",
          decision: "Accept",
          responsePlan: "Updated the description.",
          requests: [{ outcome: "description", instructions: "Correct the description" }],
        },
        { id: "comment:2", decision: "Disagree", responsePlan: "The default is intentional.", requests: [] },
      ],
    });
  }
  function draft(body: string) {
    put("pr-draft", {
      items: [
        {
          id: "pr",
          target: { kind: "github-pr", locator: "example/app" },
          content: `Action: sync\nHead: ${branch}\nBase: main\nTitle: Fix\n\n${body}`,
          why: "Reviewed",
        },
      ],
    });
  }
  draft("Original");
  writeFileSync(join(workspace, "finish"), "");
  async function settled(): Promise<Run> {
    let run: Run | undefined;
    await waitFor(
      async () => {
        run = await read("show", id);
        assert.notEqual(defined(run).status, "running");
      },
      { timeout: 10000 },
    );
    return defined(run);
  }
  async function revisit(destination = "open-pr") {
    const run = await settled();
    await request("POST", `/recover/${id}`, {
      action: "move",
      destination,
      runId: run.runId,
      updatedAt: run.updatedAt,
      mode: "fresh",
      note: "Revisit",
      bypass: false,
    });
    return settled();
  }
  const writes = () =>
    existsSync(join(home, "writes")) ? readFileSync(join(home, "writes"), "utf8").trim().split("\n") : [];
  const pr = () => JSON.parse(readFileSync(join(home, "pr"), "utf8"));
  const preview = await settled();
  assert.equal(preview.batch?.phase, "preview", preview.error);
  assert.deepEqual(writes(), []);
  async function approve(include = true) {
    const run = await settled();
    await request("POST", `/gate/${id}`, {
      generation: run.generation,
      action: "approve",
      items: [{ id: "pr", include }],
    });
    return settled();
  }
  return { cli, sha, home, id, draft, settled, revisit, writes, pr, approve, git, branch, file, request };
}

for (const skip of [false, true])
  test(`fresh reply approval after ${skip ? "skipped" : "first-time authorized"} PR edit`, async (t) => {
    const { cli, home, git, revisit, draft, settled, approve, pr, writes } = await setup(
      t,
      skip ? "every-time" : "first-time",
      true,
    );
    draft("Corrected");
    await approve();
    if (skip) {
      await waitFor(
        async () => {
          const { batch } = await settled();
          assert.ok(batch?.publication && batch.phase === "preview");
        },
        { timeout: 10000 },
      );
      await approve(false);
    }
    await waitFor(async () => assert.ok((await settled()).batch?.replies), { timeout: 10000 });
    const gate = await settled();
    assert.equal(pr().body, skip ? "Original" : "Corrected");
    assert.deepEqual(
      gate.batch?.items.map((i) => i.id),
      skip ? ["comment:2"] : ["comment:3", "comment:1", "comment:2"],
    );
    const page = await (await browserContext(t)).newPage();
    page.setDefaultTimeout(6000);
    await page.goto((await cli("open", "--print")).stdout.trim());
    await page
      .getByText(/Review GitHub replies/)
      .first()
      .waitFor();
    if (skip) {
      await page.getByLabel("Include").first().uncheck();
      await page.getByRole("button", { name: "Skip posting" }).click();
    } else {
      await page.getByLabel("Reply Markdown for comment:1").first().fill("Clarified in the description.");
      await page.getByLabel("Include").nth(2).uncheck();
      await page.getByRole("button", { name: "Approve (2)" }).click();
      await page
        .getByRole("alert")
        .filter({ hasText: /Reply not sent for comment:1.*PR title no longer matches.*fresh approval/ })
        .first()
        .waitFor();
    }
    await waitFor(async () => assert.ok((await settled()).poll), { timeout: 10000 });
    const held = await settled();
    assert.equal(held.routing?.feedback?.[0]?.items[2]?.state, "skipped");
    const expected = [
      "push",
      "POST head base title body",
      ...(skip ? [] : ["PATCH body", "body=Corrected the example."]),
    ];
    assert.deepEqual(writes(), expected);
    if (skip) return;
    assert.equal(held.batch, undefined);
    assert.equal(
      held.routing?.feedback?.[0]?.items[0]?.receipt,
      "https://github.com/example/app/pull/12#issuecomment-31",
    );
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "follow-up");
    const revision = git("rev-parse", "HEAD");
    assert.notEqual(revision, gate.publicationReceipt?.revision);
    const preview = await revisit("my-code-review");
    assert.equal(preview.batch?.publication?.revision, revision, preview.error);
    readinessFixture((name) => join(home, name), "https://github.com/example/app/pull/12")(revision, true, false);
    await approve();
    await waitFor(async () => assert.ok((await settled()).batch?.replies), { timeout: 10000 });
    const fresh = await settled();
    assert.equal(fresh.publicationReceipt?.revision, revision);
    assert.deepEqual(
      fresh.batch?.items.map(({ id, content }) => [id, content]),
      [["comment:1", "Clarified in the description."]],
    );
    assert.deepEqual(writes(), [...expected, "push", "PATCH title"]);
    await page.getByLabel("Reply Markdown for comment:1").first().waitFor();
    assert.equal(await page.getByRole("alert").filter({ hasText: "Reply not sent for comment:1" }).count(), 0);
    await page.getByRole("button", { name: "Approve (1)" }).click();
    await waitFor(async () => assert.ok((await settled()).poll), { timeout: 10000 });
    assert.deepEqual(writes(), [...expected, "push", "PATCH title", "body=Clarified in the description."]);
  });

test("revisit a reviewed PR to skip, then approve, a missing demo without pushing again", async (t) => {
  const { cli, sha, draft, settled, revisit, writes, pr, home } = await setup(t);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(6000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText(sha, { exact: true }).first().waitFor();
  await page.getByText(/Every time: approve only/).waitFor();
  const approve = page.getByRole("button", { name: "Approve (1)" });
  await approve.click();
  await waitFor(() => assert.equal(pr().body, "Original"), { timeout: 6000 });
  const first = await settled();
  assert.equal(first.status, "blocked", first.error);
  draft(`Original\n\n${clip}`);
  assert.equal((await revisit()).runId, first.runId);
  await page.getByText("Live title and description").waitFor();
  await page.getByText(/No push\./).waitFor();
  const preview = page.locator('video[aria-label="pr-media/clip.webm"]').first();
  await preview.waitFor();
  const src = defined(await preview.getAttribute("src"));
  assert.equal(await (await page.request.get(new URL(src, page.url()).href)).text(), "local video");
  await page.getByLabel("Include").first().uncheck();
  await page.getByRole("button", { name: "Skip posting" }).click();
  await waitFor(async () => assert.equal((await settled()).status, "blocked"));
  assert.equal(pr().body, "Original");
  assert.deepEqual(writes(), ["push", "POST head base title body"]);
  assert.equal((await revisit()).batch?.phase, "preview");
  await approve.click();
  await waitFor(() => assert.equal(pr().body, `Original\n\n${asset}`), { timeout: 6000 });
  await settled();
  writeFileSync(join(home, "pr"), JSON.stringify({ ...pr(), body: `Original\r\n\r\n${asset}` }));
  const done = await revisit();
  assert.equal(done.status, "blocked", done.error);
  assert.equal(done.prUrl, first.prUrl);
  assert.deepEqual(writes(), ["push", "POST head base title body", "upload", "PATCH body"]);
});

test("new demo bytes require approval even after first-time consent", async (t) => {
  const { approve, draft, revisit, file, writes, home } = await setup(t, "first-time");
  await approve();
  draft(clip);
  assert.equal((await revisit()).batch?.phase, "preview");
  writeFileSync(file, "different video");
  assert.match((await approve()).error ?? "", /Attachment changed/);
  unlinkSync(file);
  symlinkSync(join(home, "pr"), file);
  assert.match((await revisit()).error ?? "", /symlinks/);
  assert.deepEqual(writes(), ["push", "POST head base title body"]);
});

test("restart after an upload and rejected edit reuses the confirmed asset", async (t) => {
  const { approve, draft, revisit, home, cli, id, settled, writes, pr } = await setup(t);
  await approve();
  draft(clip);
  await revisit();
  writeFileSync(join(home, "pr-reject"), "");
  const failed = await approve();
  assert.equal(failed.batch?.items[0]?.attachments?.[0]?.url, asset, failed.error);
  assert.equal(failed.status, "failed");
  await cli("stop");
  unlinkSync(join(home, "pr-reject"));
  await cli("retry", id);
  const done = await settled();
  assert.equal(pr().body, asset, done.error);
  assert.deepEqual(writes(), ["push", "POST head base title body", "upload", "PATCH body", "PATCH body"]);
});

test("an unknown upload result stops Retry before another upload or PR write", async (t) => {
  const { approve, draft, revisit, home, cli, id, settled, writes } = await setup(t);
  await approve(false);
  draft(clip);
  await revisit();
  writeFileSync(join(home, "pr-lost-upload"), "");
  assert.equal((await approve()).status, "failed");
  await cli("retry", id);
  assert.match((await settled()).error ?? "", /Unconfirmed upload/);
  assert.deepEqual(writes(), ["push", "upload"]);
});

test("first-time permission survives restart only after confirmed publication and stops on identity drift", async (t) => {
  const { cli, approve, draft, revisit, writes, pr, home, git, settled } = await setup(t, "first-time");
  const skipped = await approve(false);
  assert.equal(skipped.publicationReceipt, undefined);
  assert.deepEqual(writes(), []);
  assert.equal((await revisit()).batch?.phase, "preview");
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(6000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText(/First time: after confirmation.*this exact PR in this Run/).waitFor();
  await page.getByRole("button", { name: "Approve (1)" }).click();
  await waitFor(() => assert.equal(pr().body, "Original"), { timeout: 6000 });
  await page.close();
  const published = await settled();
  assert.ok(published.publicationReceipt?.granted, published.error);
  await cli("stop");
  draft(video);
  assert.equal((await revisit()).status, "blocked");
  assert.equal(pr().body, video);
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "fix");
  assert.match((await revisit()).error ?? "", /Local revision changed/);
  writeFileSync(join(home, "pr-lag"), "");
  assert.equal((await revisit("my-code-review")).status, "blocked");
  assert.equal(existsSync(join(home, "pr-lag")), false);
  writeFileSync(join(home, "pr"), JSON.stringify({ ...pr(), number: 99 }));
  assert.match((await revisit()).error ?? "", /identity/);
  assert.deepEqual(writes(), ["push", "POST head base title body", "PATCH body", "push"]);
});

test("a missing base stops publication before push", async (t) => {
  const { git, home, approve, writes } = await setup(t);
  git("--git-dir", join(home, "remote"), "update-ref", "-d", "refs/heads/main");
  assert.match((await approve()).error ?? "", /Missing remote base branch/);
  assert.deepEqual(writes(), []);
});

test("a rejected create allows a corrected Draft without another push", async (t) => {
  const { home, approve, draft, revisit, writes } = await setup(t);
  const rejection = join(home, "pr-reject");
  writeFileSync(rejection, "");
  assert.match((await approve()).error ?? "", /HTTP 422/);
  unlinkSync(rejection);
  draft("Corrected");
  assert.equal((await revisit()).batch?.phase, "preview");
  assert.equal((await approve()).prUrl, "https://github.com/example/app/pull/12");
  assert.deepEqual(writes(), ["push", "POST head base title body", "POST head base title body"]);
});

test("a rejected edit preserves the confirmed push for a fresh Draft", async (t) => {
  const { git, home, approve, draft, revisit, writes, pr } = await setup(t);
  await approve();
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "fix");
  draft("Rejected");
  assert.equal((await revisit("my-code-review")).batch?.phase, "preview");
  const rejection = join(home, "pr-reject");
  writeFileSync(rejection, "");
  assert.match((await approve()).error ?? "", /HTTP 422/);
  unlinkSync(rejection);
  draft(video);
  assert.equal((await revisit()).batch?.phase, "preview");
  assert.equal((await approve()).status, "blocked");
  assert.equal(pr().body, video);
  assert.deepEqual(writes(), ["push", "POST head base title body", "push", "PATCH body", "PATCH body"]);
});

test("closure between push and edit stops publication but permits revisiting the Draft", async (t) => {
  const { git, home, approve, draft, revisit, writes } = await setup(t);
  await approve();
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "fix");
  draft(video);
  assert.equal((await revisit("my-code-review")).batch?.phase, "preview");
  writeFileSync(join(home, "pr-close"), "");
  assert.match((await approve()).error ?? "", /closed or merged/);
  assert.equal((await revisit()).batch?.phase, "unpublished");
  assert.deepEqual(writes(), ["push", "POST head base title body", "push"]);
});

test("a changed remote after approval preview prevents all daemon writes", async (t) => {
  const { home, branch, git, approve, writes } = await setup(t);
  git("push", "-q", join(home, "remote"), `HEAD:refs/heads/${branch}`);
  const run = await approve();
  assert.match(run.error ?? "", /Remote changed/);
  assert.deepEqual(writes(), ["push"]);
});

test("restart between push and creation reconciles the remote before continuing", async (t) => {
  const { home, cli, id, approve, settled, writes } = await setup(t);
  writeFileSync(join(home, "pr-interrupt"), "");
  const interrupted = await approve();
  assert.equal(interrupted.status, "failed");
  assert.deepEqual(writes(), ["push"]);
  await cli("stop");
  await cli("retry", id);
  const done = await settled();
  assert.equal(done.prUrl, "https://github.com/example/app/pull/12", done.error);
  assert.deepEqual(writes(), ["push", "POST head base title body"]);
});

test("closure after preview exposes unpublished edits and stops Retry", async (t) => {
  const { home, cli, id, approve, settled, writes, draft, revisit, pr } = await setup(t);
  await approve();
  draft(video);
  await revisit();
  writeFileSync(join(home, "pr"), JSON.stringify({ ...pr(), state: "closed", merged_at: "2026-01-01" }));
  const failed = await approve();
  assert.match(failed.error ?? "", /closed or merged/);
  assert.ok(failed.batch?.items[0]?.content.includes(video));
  await cli("retry", id);
  assert.match((await settled()).error ?? "", /closed or merged/);
  assert.deepEqual(writes(), ["push", "POST head base title body"]);
});

test("ambiguity on a later page and changed metadata both invalidate a pending edit", async (t) => {
  const { home, approve, writes, draft, revisit, pr } = await setup(t);
  await approve();
  draft(video);
  await revisit();
  writeFileSync(join(home, "pr"), JSON.stringify({ ...pr(), body: "Collaborator edit" }));
  const stale = await approve();
  assert.match(stale.error ?? "", /changed after preview/);
  assert.equal(pr().body, "Collaborator edit");
  writeFileSync(join(home, "pr-duplicate"), "");
  const ambiguous = await revisit();
  assert.match(ambiguous.error ?? "", /Ambiguous/);
  assert.equal(ambiguous.batch?.phase, "unpublished");
  assert.deepEqual(writes(), ["push", "POST head base title body"]);
});

test("Retry after a lost create response confirms the existing PR without replaying either write", async (t) => {
  const { home, cli, id, approve, settled, writes } = await setup(t);
  writeFileSync(join(home, "pr-fail"), "");
  const interrupted = await approve();
  assert.equal(interrupted.status, "failed");
  assert.equal(interrupted.batch?.publication?.pushed, true);
  assert.equal(interrupted.publicationReceipt, undefined);
  await cli("stop");
  await cli("retry", id);
  const done = await settled();
  assert.equal(done.prUrl, "https://github.com/example/app/pull/12", done.error);
  assert.deepEqual(writes(), ["push", "POST head base title body"]);
});

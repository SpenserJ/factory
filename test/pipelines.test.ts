import assert from "node:assert/strict";
import test from "node:test";
import { parseConfig, resolveRequest } from "../shared/pipelines.ts";
import { dev, fixture } from "./fixture.ts";

test("only the keyed review PR can supply the primary repository", () => {
  const review = {
    params: { change: { type: "pr" }, dep: { type: "pr" } },
    key: ["change"],
    brief: "Review {{.change}}",
    items: [{ kind: "step", name: "inspect", prompt: "Review" }],
  };
  const resolve = (repos: string[]) =>
    resolveRequest(parseConfig({ pipelines: { review: { ...review, repos } } }), "review", [
      "https://github.com/Other/Lib/pull/42/",
      "https://github.com/example/app/pull/1",
    ]);
  const request = resolve(["{{.change}}", "{{.dep}}"]);
  assert.deepEqual(request.repos, ["other/lib", "https://github.com/example/app/pull/1"]);
  assert.equal(request.reviewTarget, "other/lib#42");
  assert.equal(request.brief, "Review https://github.com/Other/Lib/pull/42/");
  assert.throws(() => resolve(["{{.dep}}"]), /primary repository cannot be a PR/);
});

test("a review key cannot contain multiple PRs or an optional target", async (t) => {
  const { cli, configure } = fixture(t);
  const params = { issue: { type: "pr" }, dependency: { type: "pr" } };
  const queue = () =>
    cli("queue", "--paused", "review", "https://github.com/example/app/pull/1", "https://github.com/other/lib/pull/2");
  configure({ review: { ...dev, params } });
  await assert.rejects(queue(), /multiple PRs in key/);
  configure({ review: { ...dev, params: { ...params, issue: { type: "pr", required: false } }, key: ["issue"] } });
  await assert.rejects(queue(), /review target issue must be required/);
  configure({ review: { ...dev, params, key: ["issue"] } });
  await queue();
});

test("nested snippets inherit params and templated repos must resolve to repositories", async (t) => {
  const { cli, configure } = fixture(t);
  configure(
    { dev: { ...dev, brief: '{{template "goal" .}}', repos: ["{{.note}}"] } },
    { goal: '{{template "context" .}}', context: "Fix {{.issue}}" },
  );
  const queue = (repo: string) => cli("queue", "--paused", "dev", "app#4", repo);
  await assert.rejects(queue("invalid repo"), /invalid repo/i);
  await queue("example/app");
});

test("repository and document aliases share a key without collapsing query values", async (t) => {
  const { cli, configure } = fixture(t);
  configure({ review: { ...dev, params: { repo: { type: "repo" }, doc: { type: "url" } }, brief: "Review" } });
  const queue = (repo: string, doc: string) => cli("queue", "--paused", "review", repo, doc);
  await queue("git@github.com:Example/App.git", "https://docs.google.com/document/d/abc/edit");
  await assert.rejects(
    queue("https://github.com/example/app", "https://docs.google.com/document/d/abc/preview"),
    /already paused/i,
  );
  await queue("app", "https://example.org/?path=a/");
  await queue("app", "https://example.org/?path=a");
});

test("rejects broken snippets, invalid repo definitions and cyclic vars before reservation", async (t) => {
  const { cli, configure } = fixture(t);
  const queue = () => cli("queue", "--paused", "dev", "app#2");
  configure({ dev: { ...dev, repos: ["not a repo"] } });
  await assert.rejects(queue(), /invalid repo/i);
  configure({ dev: { ...dev, vars: { a: "{{.b}}", b: "{{.a}}" } } });
  await assert.rejects(queue(), /cycle/i);
  configure({ dev }, { bad: '{{template "missing" .}}' });
  await assert.rejects(queue(), /missing/i);
});

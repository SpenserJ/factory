import assert from "node:assert/strict";
import { test } from "vitest";
import { parseConfig, resolveRequest } from "../shared/pipelines.ts";
import { dev } from "./fixture.ts";

test("ongoing approval requires a dedicated own-pr Gate after dev reviews", () => {
  const parse = (gate: object) =>
    parseConfig({ pipelines: { dev: { ...dev, items: [...dev.items, { kind: "gate", name: "Publish", ...gate }] } } });
  assert.throws(() => parse({ approval: "first-time" }), /approval requires an own-pr Gate/);
  assert.throws(() => parse({ action: "own-pr" }), /parallel dev reviews/);
});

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

test("a review key cannot contain multiple PRs or an optional target", () => {
  const params = { issue: { type: "pr" }, dependency: { type: "pr" } };
  const parse = (review: object) => parseConfig({ pipelines: { review } });
  assert.throws(() => parse({ ...dev, params }), /multiple PRs in key/);
  const review = { ...dev, params, key: ["issue"] };
  assert.throws(
    () => parse({ ...review, params: { ...params, issue: { type: "pr", required: false } } }),
    /review target issue must be required/,
  );
  const request = resolveRequest(parse(review), "review", [
    "https://github.com/example/app/pull/1",
    "https://github.com/other/lib/pull/2",
  ]);
  assert.deepEqual(request.key, { issue: "example/app#1" });
});

test("nested snippets inherit params and templated repos must resolve to repositories", () => {
  const config = parseConfig({
    defaultOwner: "example",
    pipelines: { dev: { ...dev, brief: '{{template "goal" .}}', repos: ["{{.note}}"] } },
    snippets: { goal: '{{template "context" .}}', context: "Fix {{.issue}}" },
  });
  const resolve = (repo: string) => resolveRequest(config, "dev", ["app#4", repo]);
  assert.throws(() => resolve("invalid repo"), /invalid repo/i);
  assert.equal(resolve("example/app").brief, "Fix example/app#4");
});

test("repository and document aliases share a key without collapsing query values", () => {
  const config = parseConfig({
    defaultOwner: "example",
    pipelines: { review: { ...dev, params: { repo: { type: "repo" }, doc: { type: "url" } }, brief: "Review" } },
  });
  const key = (repo: string, doc: string) => resolveRequest(config, "review", [repo, doc]).key;
  assert.deepEqual(
    key("git@github.com:Example/App.git", "https://docs.google.com/document/d/abc/edit"),
    key("https://github.com/example/app", "https://docs.google.com/document/d/abc/preview"),
  );
  assert.notDeepEqual(key("app", "https://example.org/?path=a/"), key("app", "https://example.org/?path=a"));
});

test("rejects broken snippets, invalid repo definitions and cyclic vars before reservation", () => {
  const parse = (changes: object, snippets = {}) =>
    parseConfig({ pipelines: { dev: { ...dev, ...changes } }, snippets });
  assert.throws(() => parse({ repos: ["not a repo"] }), /invalid repo/i);
  assert.throws(() => parse({ vars: { a: "{{.b}}", b: "{{.a}}" } }), /cycle/i);
  assert.throws(() => parse({}, { bad: '{{template "missing" .}}' }), /missing/i);
});

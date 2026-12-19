import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { dev, fixture } from "../fixture.ts";
import { record } from "./record.ts";

function response(home: string, ...states: string[]) {
  const blockedBy = {
    totalCount: states.length,
    pageInfo: { hasNextPage: false },
    nodes: states.map((state, i) => ({
      state,
      id: String(i),
      number: i + 1,
      repository: { nameWithOwner: "example/lib" },
    })),
  };
  writeFileSync(
    join(home, "response"),
    "HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify({ data: { repository: { issue: { blockedBy } } } }),
  );
}

async function nextReview(t: TestContext, name: string, blocked: boolean) {
  const { read, home, cli, configure, adopt, suite } = fixture(t);
  suite();
  const { workspace } = adopt();
  const hold = { kind: "wait", condition: "issue-unblocked", intervalSeconds: 1 };
  configure(
    {
      dev: blocked ? { ...dev, items: [...dev.items, hold] } : dev,
      review: {
        params: { change: { type: "pr" } },
        key: ["change"],
        repos: ["example/app", "{{.change}}"],
        brief: "Review {{.change}}",
        items: [{ kind: "step", name: "inspect", prompt: "/review" }],
      },
    },
    {},
    undefined,
    {
      nextReview: { source: { pipeline: "dev" }, repo: "other/lib", target: { pipeline: "review", pr: "change" } },
    },
  );
  const pull = {
    number: 7,
    created_at: "2026-01-01T00:00:00Z",
    state: "open",
    draft: false,
    user: { login: "teammate" },
    base: { repo: { full_name: "other/lib" } },
    head: { repo: { full_name: "other/lib" } },
  };
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
case "$*" in "api --hostname github.com --include "*) printf 'HTTP/2.0 200 OK\\r\\n\\r\\n' ;; esac
case "$*" in
  config*) echo https ;;
  "api graphql "*) cat "$FACTORY_HOME/response" ;;
  *" user") echo '{"login":"viewer"}' ;;
  */reviews*) echo '[]' ;;
  */pulls/7) echo '${JSON.stringify(pull)}' ;;
  */pulls\\?*) echo '[${JSON.stringify(pull)}]' ;;
  *) exit 1 ;;
esac
`,
  );
  response(home, "OPEN");
  const { id } = JSON.parse((await cli("queue", "dev", "app#42", "--workspace", workspace)).stdout);
  const { page, click, shot } = await record(t, name);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Run 1: running").waitFor();
  const activations = async () => (await read("triggers")).activations;
  await shot("running");
  writeFileSync(join(workspace, "finish"), "");
  if (blocked) {
    await click(page.getByText("Run 1: wait", { exact: true }));
    await page.getByText("example/app#42: Waiting for issue blockers to clear.").waitFor();
    await page.getByText("Still blocked.").waitFor();
    assert.deepEqual(await activations(), []);
    await shot("blocked");
    await click(page.getByText("Back to queue"));
    response(home, "CLOSED");
  }
  await page.getByText("Run 1: done").waitFor();
  const review = page.getByRole("article").filter({ hasText: "other/lib#7" });
  await click(review.getByText("Run 1: running"));
  await page.getByRole("button", { name: "inspect: running" }).waitFor();
  const [activation] = await activations();
  assert.equal(activation.sourceRun, id);
  assert.equal(activation.result, "accepted");
  await shot("review");
}

test("a successful Run queues a Peer review", (t) => nextReview(t, "next-review", false));
test("a final Wait delays Peer review until the blocker clears", (t) => nextReview(t, "after-wait", true));

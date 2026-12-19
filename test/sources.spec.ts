import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { withDaemon } from "./daemon.ts";

test("only the keyed PR is the Review target, even when another PR is supplied first", () =>
  withDaemon(async ({ request, home }) => {
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        pipelines: {
          peer: {
            params: { other: { type: "pr" }, target: { type: "pr" } },
            key: ["target"],
            repos: ["{{.target}}"],
            brief: "Inspect changes",
            items: [{ kind: "step", name: "inspect", prompt: "Review" }],
          },
        },
      }),
    );
    const { id } = await request(
      "POST",
      "/paused",
      {
        pipeline: "peer",
        args: ["https://github.com/example/app/pull/1", "https://github.com/example/app/pull/2"],
      },
      201,
    );
    expect((await request("GET", `/sources/${id}`)).sources).toEqual([
      { role: "Review target", key: "example/app#2" },
      { role: "Related PR", key: "example/app#1" },
    ]);
    writeFileSync(join(home, "config.json"), JSON.stringify({ pipelines: {} }));
    expect(await request("GET", `/sources/${id}`)).toMatchObject({
      briefError: "Unknown Pipeline: peer",
      sources: [
        { role: "Review target", key: "example/app#2" },
        { role: "Related PR", key: "example/app#1" },
      ],
    });
  }));

test("a planning Run distinguishes its child from the map and reports access without echoing error bodies", () =>
  withDaemon(async ({ request, home, adopt }) => {
    const { id } = await request(
      "POST",
      "/queue",
      {
        pipeline: "ticket",
        args: ["app#1", "app#2"],
        workspace: adopt().workspace,
      },
      201,
    );
    expect((await request("GET", `/sources/${id}`)).sources).toEqual([
      { role: "Decision", key: "example/app#2" },
      { role: "Map", key: "example/app#1" },
    ]);
    for (const [status, access, message = "private"] of [
      ["403", "denied"],
      ["404", "missing"],
      ["503", "stale"],
      ["403\\r\\nRetry-After: 60", "stale"],
      ["403", "stale", "You have exceeded a secondary rate limit."],
    ]) {
      writeFileSync(
        join(home, "gh"),
        `#!/bin/sh
printf 'HTTP/2 ${status}\\r\\n\\r\\n{"message":"${message}"}'
exit 1
`,
      );
      expect(await request("GET", `/sources/${id}/issue/example/app/2`)).toEqual({
        access,
        checkedAt: expect.any(Number),
      });
    }
  }));

test("a burst of source reads waits for a free gh slot", () =>
  withDaemon(async ({ request, home }) => {
    const { id } = await request("POST", "/paused", { pipeline: "dev", args: ["app#7"] }, 201);
    writeFileSync(
      join(home, "gh"),
      `#!/bin/sh
for slot in 1 2 3 4; do
  dir="$(dirname "$0")/slot-$slot"
  if mkdir "$dir" 2>/dev/null; then
    sleep 0.2
    rmdir "$dir"
    printf 'HTTP/2 200 OK\\r\\n\\r\\n{"title":"Exports"}'
    exit 0
  fi
done
exit 1
`,
    );
    const results = await Promise.all(
      Array.from({ length: 8 }, () => request("GET", `/sources/${id}/issue/example/app/7`)),
    );
    for (const result of results) expect(result.access).toBe("available");
  }));

test("paused work exposes a Brief and only looks up its own GitHub work item", () =>
  withDaemon(async ({ request, home }) => {
    const { id } = await request("POST", "/paused", { pipeline: "dev", args: ["app#7"] }, 201);
    writeFileSync(
      join(home, "gh"),
      `#!/bin/sh
test "$*" = "api --hostname github.com --include repos/example/app/issues/7" || exit 1
printf 'HTTP/2 200 OK\\r\\n\\r\\n'
echo '{"title":"Restore exports","body":"Keep headers","html_url":"https://github.com/example/app/issues/7"}'
`,
    );
    expect(await request("GET", `/sources/${id}`)).toMatchObject({
      brief: "Fix example/app#7",
      sources: [{ role: "Issue", key: "example/app#7" }],
    });
    expect(await request("GET", `/sources/${id}/issue/example/app/7`)).toMatchObject({
      title: "Restore exports",
      description: "Keep headers",
      url: "https://github.com/example/app/issues/7",
      access: "available",
      checkedAt: expect.any(Number),
    });
    await request("GET", `/sources/${id}/issue/other/app/7`, undefined, 404);
    const jira = await request("POST", "/paused", { pipeline: "dev", args: ["APP-7"] }, 201);
    expect(await request("GET", `/sources/${jira.id}`)).toEqual({ brief: "Fix APP-7", sources: [] });
  }));

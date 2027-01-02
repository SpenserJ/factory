import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "vitest";
import { fixture } from "../fixture.ts";
import { record } from "./record.ts";

async function preview(t: TestContext, name: string) {
  const { read, cli, adopt, home } = fixture(t);
  const { workspace } = adopt();
  const files = join(workspace, "example/app/pr-media");
  mkdirSync(files);
  writeFileSync(join(files, "results.csv"), "scenario,result\npreview,passed\n");
  const { page, click, shot } = await record(t, name);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByRole("heading", { name: /Software Factory/ }).waitFor();
  await page.screenshot({ path: join(files, "dashboard.png"), clip: { x: 0, y: 0, width: 560, height: 210 } });
  const target = { kind: "github-issue-comment", locator: "example/docs#42" };
  const items = [
    {
      id: "preview",
      target,
      content: "The dashboard before adding tasks:\n\n![pr-media/dashboard.png]()\n\n![pr-media/results.csv]()",
      why: "Show the empty dashboard and share the results.",
    },
  ];
  writeFileSync(join(workspace, "draft"), JSON.stringify({ items }));
  const url = "https://github.com/example/docs/issues/42#issuecomment-123";
  writeFileSync(
    join(workspace, "report"),
    JSON.stringify({
      status: "done",
      produced: [url],
      posted: [{ id: "preview", url }],
      missing: [],
    }),
  );
  writeFileSync(
    join(home, "gh"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("repos/example/docs")) {
  console.log(JSON.stringify({id:42,full_name:"example/docs"}));
} else {
  const url = new URL(args.find(arg => arg.startsWith("https://uploads.github.com/")));
  if (url.searchParams.get("repository_id") !== "42") process.exit(1);
  const name = url.searchParams.get("name");
  if (!require("node:fs").readFileSync(0).length) process.exit(1);
  require("node:fs").appendFileSync(process.env.HOME+"/uploads",name+"\\n");
  console.log(JSON.stringify({url:"https://github.com/user-attachments/assets/"+name.split(".")[0]}));
}
`,
    { mode: 0o700 },
  );
  writeFileSync(join(workspace, "finish"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const image = page.getByRole("img", { name: "pr-media/dashboard.png" });
  await image.waitFor();
  await image.evaluate((img) => (img as HTMLImageElement).decode());
  await image.scrollIntoViewIfNeeded();
  const link = page.getByRole("link", { name: "Download pr-media/results.csv" });
  await link.waitFor();
  assert.equal(await link.getAttribute("download"), "results.csv");
  const uploads = join(home, "uploads");
  assert.ok(!existsSync(uploads));
  await shot("preview", false);
  return { page, click, shot, uploads, show: () => read("show", id) };
}

test("approve an issue comment with an image and document", async (t) => {
  const { page, click, shot, uploads, show } = await preview(t, "attach");
  const approve = page.getByRole("button", { name: "Approve (1)" });
  await approve.scrollIntoViewIfNeeded();
  await shot("selected", false);
  await click(approve);
  await page.getByText("Run 1: done").waitFor();
  const run = await show();
  assert.equal(readFileSync(uploads, "utf8"), "dashboard.png\nresults.csv\n");
  assert.ok(run.inputs.prompt.includes("![dashboard.png](https://github.com/user-attachments/assets/dashboard)"));
  assert.ok(run.inputs.prompt.includes("[results.csv](https://github.com/user-attachments/assets/results)"));
  assert.doesNotMatch(run.inputs.prompt, /pr-media|!\[results.csv\]/);
  await shot("published", false);
});

test("skip an issue comment without uploading its files", async (t) => {
  const { page, click, shot, uploads } = await preview(t, "skip-attachments");
  await click(page.getByLabel("Include").first());
  const skip = page.getByRole("button", { name: "Skip posting" });
  await skip.waitFor();
  await shot("excluded", false);
  await click(skip);
  await page.getByText("Run 1: done").waitFor();
  assert.ok(!existsSync(uploads));
  await shot("skipped", false);
});

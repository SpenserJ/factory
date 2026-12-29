import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserContext } from "./browser.ts";
import { dev, fixture } from "./fixture.ts";

test("Task flow shows each Step's inputs, status and separate output", async (t) => {
  const { cli, configure, adopt } = fixture(t);
  const { workspace } = adopt();
  configure({
    dev: {
      ...dev,
      items: [...dev.items, { kind: "step", name: "review", prompt: "/review {{.issue}}", model: "sonnet" }],
    },
  });
  await cli("queue", "dev", "app#6", "--workspace", workspace);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Run 1: running").click();
  const selected = page.getByRole("button", { name: "implement: running" });
  await selected.click();
  const input = page.locator(".pane").getByRole("button", { name: "Input" });
  await input.focus();
  writeFileSync(join(workspace, "finish"), "");
  await page.getByRole("dialog").getByText("Run 1: done").waitFor();
  assert.ok(await input.evaluate((el) => el === document.activeElement));
  assert.equal(await page.getByRole("button", { name: "implement: done" }).getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "review: done" }).click();
  const review = page.locator(".pane");
  await review.getByText("Input", { exact: true }).click();
  for (const value of ["Fix example/app#6", "sonnet", "implement/HANDOFF.md", "implement/TRANSCRIPT.md"])
    await review.getByText(value).first().waitFor();
  await review.getByText("/review example/app#6", { exact: true }).waitFor();
  assert.equal(await review.getByText("Working now").count(), 0);
});

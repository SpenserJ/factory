import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserContext } from "./browser.ts";
import { fixture } from "./fixture.ts";

test("a delayed Stop Step cannot interrupt a fresh retry", async (t) => {
  const { cli, adopt } = fixture(t);
  const { workspace } = adopt();
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.route("**/stop-step/**", async (route) => {
    await cli("stop-step", id);
    await cli("retry", id);
    await route.continue();
  });
  await page.getByText("Run 1: running").click();
  await Promise.all([page.waitForResponse("**/stop-step/**"), page.getByRole("button", { name: "Stop Step" }).click()]);
  if (!(await page.getByRole("dialog").count())) await page.getByText("Run 1: running").click();
  await page
    .getByRole("alert")
    .filter({ hasText: /attempt changed/i })
    .waitFor();
  assert.equal(JSON.parse((await cli("show", id)).stdout).status, "running");
});

test("Stop Step, Retry and Clear keep earlier attempts separate from fresh output", async (t) => {
  const { cli, adopt } = fixture(t);
  const { workspace } = adopt();
  await cli("queue", "dev", "app#1", "--workspace", workspace);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Run 1: running").click();
  await page.getByRole("button", { name: "Session output" }).click();
  await page.getByText("Working now").waitFor();
  await page.getByRole("button", { name: "Stop Step" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: /stopped/i })
    .waitFor();
  writeFileSync(join(workspace, "finish"), "blocked");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByText("implement is blocked").waitFor();
  await page.getByText("Open Task").click();
  writeFileSync(join(workspace, "finish"), "");
  await page.getByRole("button", { name: "Clear" }).click();
  await page.getByText("Run 1: done").click();
  await page.getByRole("button", { name: "Session output" }).click();
  await page.getByText("Read blocked Handoff", { exact: true }).waitFor();
  await page.getByText("Attempt 1: failed").waitFor();
  await page.getByText("Attempt 2: blocked").waitFor();
});

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserContext } from "./browser.ts";
import { dev, fixture } from "./fixture.ts";

test("a background Task asking a Question keeps the inspector and selected tab mounted", async (t) => {
  const { cli, adopt } = fixture(t);
  const { workspace } = adopt();
  await cli("queue", "dev", "app#1", "--workspace", workspace);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Run 1: running").click();
  const dialog = page.getByRole("dialog");
  const input = dialog.getByRole("button", { name: "Input", exact: true });
  await input.click();
  writeFileSync(join(workspace, "finish"), "native");
  const question = dialog.getByRole("button", { name: "Question", exact: true });
  await question.waitFor();
  assert.ok(await input.evaluate((el) => el === document.activeElement));
  assert.equal(await input.getAttribute("aria-pressed"), "true");
  await question.click();
  await dialog.getByLabel("Environment").fill("Friday");
  await page.keyboard.press("Escape");
  assert.equal(await page.getByLabel("Environment").inputValue(), "Friday");
});

test("send one reply to the native Question and resume the Session in place", async (t) => {
  const { cli, adopt } = fixture(t);
  const { workspace } = adopt();
  writeFileSync(join(workspace, "finish"), "native");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Plan release").waitFor();
  await page.getByText("Choose a safe target").waitFor();
  await page.getByText("Use recommendation").click();
  await page.getByRole("textbox", { name: "Environment" }).fill("Wait until Friday");
  await page.getByLabel("unit").check();
  await page.getByRole("textbox", { name: "Tests" }).fill("Run twice");
  await page.getByLabel("web").check();
  await page.getByLabel("Notes").fill("Go ahead");
  await page.getByText("Preview reply").click();
  await page.getByText("Send reply").click();
  await page.getByText("Run 1: done").waitFor();
  const transcript = readFileSync(join(workspace, ".factory/runs", id, "steps/implement/TRANSCRIPT.md"), "utf8");
  assert.match(
    transcript,
    /Fix example\/app#1.*Working now.*Plan release.*stage\nWait until Friday.*unit, web, Run twice.*Go ahead/s,
  );
});

test("a repaired Questions file continues the Session with one labeled message", async (t) => {
  const { cli, adopt, configure } = fixture(t);
  configure({ dev: { ...dev, items: [...dev.items, { kind: "step", name: "review", prompt: "/review" }] } });
  const { workspace } = adopt();
  writeFileSync(join(workspace, "finish"), "file");
  const { id } = JSON.parse((await cli("queue", "dev", "app#5", "--workspace", workspace)).stdout);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText(/Local only/).waitFor();
  await page.getByText("Open Task").click();
  await page.getByRole("button", { name: "review: pending" }).waitFor();
  writeFileSync(join(workspace, "finish"), "");
  await page.getByText("Use recommendation").click();
  await page.getByLabel("Reason").fill("No server");
  await page.getByText("Preview reply").click();
  await page.getByText("Send reply").click();
  await page.getByText("Run 1: done").click();
  await page.getByRole("button", { name: "implement: done" }).waitFor();
  await page.getByRole("button", { name: "review: done" }).waitFor();
  const transcript = readFileSync(join(workspace, ".factory/runs", id, "steps/implement/TRANSCRIPT.md"), "utf8");
  assert.match(transcript, /Working now.*Repair .*QUESTIONS.json.*Database.*SQLite.*No server/s);
  assert.equal(transcript.split("No server").length, 2);
});

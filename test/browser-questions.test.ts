import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserContext } from "./browser.ts";
import { dev, fixture } from "./fixture.ts";

test("preview one reply for all items and answer the native Question in place", async (t) => {
  const { cli, adopt } = fixture(t);
  const { workspace } = adopt();
  writeFileSync(join(workspace, "finish"), "native");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Plan release").waitFor();
  await page.getByText("Choose a safe target").waitFor();
  const target = page.getByRole("textbox", { name: "Environment" });
  await target.pressSequentially("stage later");
  assert.equal(await target.inputValue(), "stage later");
  await page.getByLabel("Production").check();
  assert.equal(await target.inputValue(), "stage later");
  await page.getByText("Use recommendation").click();
  assert.equal(await target.inputValue(), "stage later");
  await target.fill("Wait until Friday");
  assert.ok(await page.getByLabel("Staging").isChecked());
  await page.getByLabel("unit").check();
  await page.getByRole("textbox", { name: "Tests" }).fill("Run twice");
  await page.getByLabel("web").check();
  await page.getByLabel("Notes").fill("Go ahead");
  await page.getByText("Preview reply").click();
  await page
    .getByText(
      /target: Environment\s+stage\s+Wait until Friday\s+checks: Tests\s+unit, web, Run twice\s+note: Notes\s+Go ahead/,
    )
    .waitFor();
  await page.getByText("Edit", { exact: true }).click();
  await page.getByRole("button", { name: "Clear selection" }).click();
  await page.getByLabel("unit").uncheck();
  await page.getByLabel("web").uncheck();
  await page.getByText("Preview reply").click();
  await page.getByText(/target: Environment\s+Wait until Friday\s+checks: Tests\s+Run twice\s+note: Notes/).waitFor();
  await page.getByText("Edit", { exact: true }).click();
  await page.getByLabel("Staging").check();
  await page.getByLabel("unit").check();
  await page.getByLabel("web").check();
  await page.getByText("Preview reply").click();
  await page.getByText("Send reply").click();
  await page.getByText("implement: done").waitFor();
  const transcript = readFileSync(join(workspace, ".factory/runs", id, "steps/implement/TRANSCRIPT.md"), "utf8");
  assert.match(transcript, /Fix example\/app#1.*Working now.*Plan release.*Wait until Friday.*Go ahead/s);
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
  await page.getByText("review: pending").waitFor();
  writeFileSync(join(workspace, "finish"), "");
  await page.getByText("Use recommendation").click();
  await page.getByLabel("Reason").fill("No server");
  await page.getByText("Preview reply").click();
  await page.getByText("Send reply").click();
  await page.getByText("implement: done").waitFor();
  await page.getByText("review: done").waitFor();
  const transcript = readFileSync(join(workspace, ".factory/runs", id, "steps/implement/TRANSCRIPT.md"), "utf8");
  assert.match(transcript, /Working now.*Repair .*QUESTIONS.json.*Database.*SQLite.*No server/s);
  assert.equal(transcript.split("No server").length, 2);
});

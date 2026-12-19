import assert from "node:assert/strict";
import test from "node:test";
import { preview } from "../fixture.ts";
import { pausedTask } from "./record.ts";

test("stopping the development preview leaves the other Session running", async (t) => {
  const dev = preview(t);
  const login = (await dev.cli("open", "--print")).stdout.trim();
  const { page, click, shot, show } = await pausedTask(t, "isolation");
  const dashboard = page.url();
  assert.notEqual(new URL(login).origin, new URL(dashboard).origin);
  await click(page.getByRole("button", { name: "Start" }));
  async function inspect() {
    await click(page.getByRole("button", { name: "Full path" }));
    await click(page.getByText("implement: running"));
    await click(page.getByRole("button", { name: "Session output" }));
  }
  await inspect();
  await page.getByText("Working now").waitFor();
  const before = await show();
  assert.ok(before.sessionId);
  await shot("running");
  await page.goto(login);
  await page.getByText("Software Factory / dev").waitFor();
  await page.getByText("dev · example/app#1", { exact: true }).waitFor();
  await shot("preview");
  await dev.cli("stop");
  await page.goto(dashboard);
  await page.getByText("Software Factory / test").waitFor();
  await inspect();
  await page.getByText("Working now").waitFor();
  const after = await show();
  assert.equal(after.status, "running");
  assert.equal(after.sessionId, before.sessionId);
  await click(page.getByText("Inputs"), { x: 25, y: 10 });
  await page.getByText("Contract", { exact: true }).waitFor();
  await shot("preserved");
});

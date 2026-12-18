import assert from "node:assert/strict";
import { existsSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserContext } from "./browser.ts";
import { fixture } from "./fixture.ts";

for (const scenario of ["redirected", "dirty"]) {
  test(`recover from archive refusal: ${scenario}`, async (t) => {
    const { read, cli, home, suite } = fixture(t);
    suite();
    const { id, workspace } = JSON.parse((await cli("queue", "dev", "app#1")).stdout);
    const page = await (await browserContext(t)).newPage();
    page.setDefaultTimeout(5000);
    await page.goto((await cli("open", "--print")).stdout.trim());
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await page.getByText("Working now").waitFor();
    writeFileSync(join(workspace, "finish"), "");
    if (scenario === "dirty") {
      await button("Archive").waitFor();
      await cli("queue", "dev", "app#1");
      await page.getByText("Run 2: done").waitFor();
    }
    await button("Archive").click();
    assert.ok(!existsSync(join(home, "removal")));
    if (scenario === "redirected") {
      renameSync(workspace, join(home, "outside"));
      symlinkSync(join(home, "outside"), workspace);
      await button("Confirm archive").click();
      await page
        .getByRole("alert")
        .filter({ hasText: /expected factory Workspace/ })
        .waitFor();
      assert.equal(await button("Delete anyway").count(), 0);
      await button("Keep Workspace").click();
    } else {
      writeFileSync(join(workspace, "dirty"), "");
      await button("Confirm archive").click();
      const reason = page.getByRole("alert").filter({ hasText: /Uncommitted edits/ });
      await reason.waitFor();
      assert.equal(await page.getByText(/have not been checked/).count(), 0);
      await page.reload();
      await reason.waitFor();
      await button("Cancel").click();
      await button("Archive").click();
      writeFileSync(join(workspace, "stray"), "");
      await button("Confirm archive").click();
      await page.getByText(/unpushed commits have not been checked/).waitFor();
      await button("Delete anyway").click();
    }
    await page.getByText("No paused Tasks").waitFor();
    assert.equal(existsSync(workspace), scenario === "redirected");
    await cli("stop");
    assert.deepEqual(await read("list"), []);
    assert.equal((await read("show", id)).archived, true);
    const fresh = JSON.parse((await cli("queue", "--paused", "dev", "app#1")).stdout);
    assert.notEqual(fresh.id, id);
    assert.equal(fresh.number, 1);
  });
}

test("browser Start reports setup errors, then streams the Step through its Handoff", async (t) => {
  const { cli, adopt, suite, home } = fixture(t);
  suite();
  writeFileSync(join(home, "fail-create"), "");
  const { workspace } = adopt();
  await cli("queue", "--paused", "dev", "app#3", "--workspace", workspace);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  const path = page.getByLabel("Workspace path");
  await path.fill("");
  await page.getByRole("button", { name: "Start" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: /clone refused/ })
    .waitFor();
  await path.fill(join(workspace, "missing"));
  await page.getByRole("button", { name: "Start" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: /ENOENT/ })
    .waitFor();
  await page.reload();
  await page
    .getByRole("alert")
    .filter({ hasText: /ENOENT/ })
    .waitFor();
  await path.fill(workspace);
  await page.getByRole("button", { name: "Start" }).click();
  await page.getByText("Working now").waitFor();
  await page.route("**/runs/*", (route) => route.abort());
  writeFileSync(join(workspace, "continue"), "");
  await page.getByText("Working now, still running").waitFor();
  writeFileSync(join(workspace, "finish"), "");
  await page.getByText(/No changes needed/).waitFor();
});

test("one-time open shows live queue and removal releases the key", async (t) => {
  const { cli } = fixture(t);
  const url = (await cli("open", "--print")).stdout.trim();
  const { origin } = new URL(url);
  assert.equal((await fetch(`${origin}/paused`)).status, 401);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto(url);
  await page.getByText("No paused Tasks").waitFor();
  assert.equal((await fetch(url)).status, 401);
  await cli("queue", "--paused", "dev", "app#2");
  await page.getByText("example/app#2").waitFor();
  await page.getByRole("button", { name: "Remove" }).click();
  await page.getByText("No paused Tasks").waitFor();
  await cli("queue", "--paused", "dev", "app#2");
});

import assert from "node:assert/strict"
import { existsSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { chromium } from "playwright"
import { fixture } from "./fixture.ts"

for (const scenario of ["clean", "adopted", "redirected", "keep", "delete", "content"]) {
  test(`archive a done Task: ${scenario}`, async t => {
    const { cli, home, suite, adopt } = fixture(t)
    suite()
    const args = scenario === "adopted" ? ["--workspace", adopt().workspace] : []
    const { id, workspace } = JSON.parse((await cli("queue", "dev", "app#1", ...args)).stdout)
    const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL })
    t.after(() => browser.close())
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.goto((await cli("open", "--print")).stdout.trim())
    const button = (name: string) => page.getByRole("button", { name, exact: true })
    const post = (choice: string) => page.request.post(`${new URL(page.url()).origin}/archive/${id}/${id}/${choice}`)
    await page.getByText("Working now").waitFor()
    assert.equal((await post("confirm")).status(), 409)
    writeFileSync(join(workspace, "finish"), "")
    if (scenario === "clean") {
      await button("Archive").waitFor()
      await cli("queue", "--paused", "dev", "app#1")
      assert.equal((await post("confirm")).status(), 409)
      await cli("start", id)
      await page.getByText("Run 2: done").waitFor()
      assert.equal((await post("confirm")).status(), 409)
      assert.ok(existsSync(workspace))
    }
    await button("Archive").click()
    const removal = join(home, "removal")
    assert.ok(!existsSync(removal))
    if (scenario === "redirected") {
      renameSync(workspace, join(home, "outside"))
      symlinkSync(join(home, "outside"), workspace)
    }
    const dirty = scenario === "keep" || scenario === "delete"
    if (dirty) writeFileSync(join(workspace, "dirty"), "")
    if (scenario === "content") writeFileSync(join(workspace, "stray"), "")
    assert.equal((await post("delete")).status(), 409)
    await button("Confirm archive").click()
    if (scenario === "redirected") {
      await page.getByRole("alert").filter({ hasText: /expected factory Workspace/ }).waitFor()
      assert.equal(await button("Delete anyway").count(), 0)
      await button("Keep Workspace").click()
    }
    if (scenario === "content") {
      await page.getByText(/unpushed commits have not been checked/).waitFor()
      await button("Delete anyway").click()
    }
    if (dirty) {
      const reason = page.getByRole("alert").filter({ hasText: /Uncommitted edits/ })
      await reason.waitFor()
      assert.equal(await page.getByText(/have not been checked/).count(), 0)
      assert.doesNotMatch(readFileSync(removal, "utf8"), /--force/)
      const stale = JSON.parse((await cli("show", id)).stdout).archiveRefusal.id
      await page.reload()
      await reason.waitFor()
      await button("Cancel").click()
      await button("Archive").click()
      await button("Confirm archive").click()
      await reason.waitFor()
      assert.equal((await post(`delete/${stale}`)).status(), 409)
      assert.ok(existsSync(workspace))
      await button(scenario === "keep" ? "Keep Workspace" : "Delete anyway").click()
    }
    await page.getByText("No paused Tasks").waitFor()
    assert.equal(existsSync(workspace), !["clean", "delete", "content"].includes(scenario))
    assert.equal(existsSync(removal), dirty || ["clean", "content"].includes(scenario))
    await cli("stop")
    assert.deepEqual(JSON.parse((await cli("list")).stdout), [])
    assert.equal(JSON.parse((await cli("show", id)).stdout).archived, true)
    const fresh = JSON.parse((await cli("queue", "--paused", "dev", "app#1")).stdout)
    assert.notEqual(fresh.id, id)
    assert.equal(fresh.number, 1)
  })
}

test("browser Start reports setup errors, then streams the Step through its Handoff", async t => {
  const { cli, adopt, suite, home } = fixture(t)
  suite()
  writeFileSync(join(home, "fail-create"), "")
  const { workspace } = adopt()
  await cli("queue", "--paused", "dev", "app#3", "--workspace", workspace)
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto((await cli("open", "--print")).stdout.trim())
  const path = page.getByLabel("Workspace path")
  await path.fill("")
  await page.getByRole("button", { name: "Start" }).click()
  await page.getByRole("alert").filter({ hasText: /clone refused/ }).waitFor()
  await path.fill(join(workspace, "missing"))
  await page.getByRole("button", { name: "Start" }).click()
  await page.getByRole("alert").filter({ hasText: /ENOENT/ }).waitFor()
  await page.reload()
  await page.getByRole("alert").filter({ hasText: /ENOENT/ }).waitFor()
  await path.fill(workspace)
  await page.getByRole("button", { name: "Start" }).click()
  await page.getByText("Working now").waitFor()
  await page.route("**/runs/*", route => route.abort())
  writeFileSync(join(workspace, "continue"), "")
  await page.getByText("Working now, still running").waitFor()
  writeFileSync(join(workspace, "finish"), "")
  await page.getByText(/No changes needed/).waitFor()
})

test("one-time open shows live queue and removal releases the key", async t => {
  const { cli } = fixture(t)
  const url = (await cli("open", "--print")).stdout.trim()
  const { origin } = new URL(url)
  assert.equal((await fetch(`${origin}/paused`)).status, 401)
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(url)
  await page.getByText("No paused Tasks").waitFor()
  assert.equal((await fetch(url)).status, 401)
  await cli("queue", "--paused", "dev", "app#2")
  await page.getByText("example/app#2").waitFor()
  await page.getByRole("button", { name: "Remove" }).click()
  await page.getByText("No paused Tasks").waitFor()
  await cli("queue", "--paused", "dev", "app#2")
})

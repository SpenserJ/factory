import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

test("readability checks PR destinations from the merge base and fixes local changes", () => {
  const cwd = mkdtempSync(join(tmpdir(), "readability-"))
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd })
    const write = (path: string, text: string) => writeFileSync(join(cwd, path), text)
    function check(status: number, ...args: string[]) {
      const result = spawnSync(process.execPath, [join(import.meta.dirname, "../scripts/readability.ts"), ...args], {
        cwd,
        encoding: "utf8",
      })
      const output = result.stdout + result.stderr
      assert.equal(result.status, status, output)
      return output
    }
    function commit(message: string) {
      git("add", ".")
      git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", message)
    }

    git("init", "-q", "-b", "target")
    copyFileSync(new URL("../biome.json", import.meta.url), join(cwd, "biome.json"))
    const messy = "export const value=1;"
    write("legacy.ts", messy)
    write("old.txt", messy)
    write("deleted.js", messy)
    commit("base")
    git("branch", "feature")
    write("legacy.ts", "export const value=2;")
    commit("target advances")
    git("switch", "-q", "feature")
    write("README.md", "Documentation")
    commit("docs only")
    assert.match(check(0, "--ci", "target"), /No changed/)
    assert.match(check(1, "--ci", "missing"), /missing/)

    git("mv", "old.txt", "new name.tsx")
    git("rm", "-q", "deleted.js")
    mkdirSync(join(cwd, "generated"))
    write("generated/output.js", messy)
    write("client.generated.ts", messy)
    write("added.jsx", 'import { unused } from "./legacy"\nexport const view = <div />\n')
    commit("rename and add")
    const output = check(1, "--ci", "target")
    assert.match(output, /new name\.tsx format/)
    assert.match(output, /noUnusedImports/)
    assert.doesNotMatch(output, /generated/)
    assert.equal(readFileSync(join(cwd, "new name.tsx"), "utf8"), messy)
    write("untracked.mjs", messy)
    assert.match(check(1, "--write", "target"), /noUnusedImports/)
    assert.equal(readFileSync(join(cwd, "untracked.mjs"), "utf8"), "export const value = 1\n")
    assert.equal(readFileSync(join(cwd, "generated/output.js"), "utf8"), messy)
    assert.equal(readFileSync(join(cwd, "client.generated.ts"), "utf8"), messy)
    write("added.jsx", "export const view = <div />\n")
    check(0, "--write", "target")
    check(0, "target")
    commit("fixed")
    check(0, "--ci", "target")
  } finally {
    rmSync(cwd, { recursive: true })
  }
})

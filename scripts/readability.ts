import { execFileSync, spawnSync } from "node:child_process"
import { join } from "node:path"
import { parseArgs } from "node:util"

const { values, positionals } = parseArgs({
  options: { write: { type: "boolean" }, ci: { type: "boolean" } },
  allowPositionals: true,
})
if (positionals.length > 1 || (values.ci && (values.write || !positionals.length))) {
  throw Error("Expected [--write] [base] or --ci <base>")
}

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8" }).split("\0")
}

const paths = git(
  "diff",
  "--merge-base",
  "--name-only",
  "-z",
  "-M",
  "--diff-filter=ACMR",
  positionals[0] ?? "origin/HEAD",
  ...(values.ci ? ["HEAD"] : []),
  "--"
)
if (!values.ci) paths.push(...git("ls-files", "--others", "--exclude-standard", "-z"))

const files = paths
  .filter(path => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(path))
  .filter(path => !/(^|\/)(dist|node_modules|\.factory-dev|pr-media|generated)\/|\.generated\.[^/]+$/.test(path))
  .map(path => `./${path}`)

if (files.length) {
  const biome = join(import.meta.dirname, "../node_modules/.bin/biome")
  const result = spawnSync(biome, ["check", ...(values.write ? ["--write"] : []), ...files], { stdio: "inherit" })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} else {
  console.log("No changed JavaScript or TypeScript files.")
}

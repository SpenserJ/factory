import { execFile, execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const dev = {
  params: { issue: { type: "work-item" }, note: { type: "string", required: false } },
  repos: ["example/app"],
  brief: "Fix {{.issue}}",
  items: [{ kind: "step", name: "implement", prompt: "/implement" }],
};

export function stubGitHub(home: string) {
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
case "$*" in
  config*) echo https ;;
  "api --hostname github.com repos/"*)
    repo=$(echo "$4" | cut -d/ -f2,3)
    printf '{"number":%s,"base":{"repo":{"full_name":"%s"}},"head":{"repo":{"full_name":"%s"}}}\\n' "$(basename "$4")" "$repo" "$repo" ;;
  "api --paginate --slurp "*) echo "[[\\"$4\\"]]" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
}

export function offline(home: string): NodeJS.ProcessEnv {
  const guard = fileURLToPath(new URL("./bin", import.meta.url));
  return {
    HOME: home,
    GH_CONFIG_DIR: join(home, ".gh"),
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: `${home}:${guard}:${process.env.PATH}`,
    ...(process.env.NODE_COMPILE_CACHE && { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE }),
    ...(process.env.TZ && { TZ: process.env.TZ }),
  };
}

export function simulated(home: string) {
  const env: NodeJS.ProcessEnv = { ...offline(home), FACTORY_HOME: home, FACTORY_UI: "test" };
  const script = fileURLToPath(new URL("../cli/main.ts", import.meta.url));
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [script, ...args], { env, timeout: 8000 });
  function configure(pipelines: object, snippets = {}, defaultModel?: string, triggers = {}) {
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        defaultOwner: "example",
        defaultModel,
        pipelines,
        snippets,
        triggers,
        workspacesRoot: join(home, "factory workspaces"),
      }),
    );
  }
  function adopt(workspace = realpathSync(mkdtempSync(join(home, "workspace-")))) {
    const executable = join(home, "copilot");
    copyFileSync(new URL("copilot.mjs", import.meta.url), executable);
    chmodSync(executable, 0o700);
    const cwd = join(workspace, "example/app");
    const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    if (!existsSync(cwd)) {
      mkdirSync(cwd, { recursive: true });
      git("init", "-q");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "commit",
        "--no-gpg-sign",
        "--allow-empty",
        "-m",
        "initial",
      );
    }
    return { workspace, sha: git("rev-parse", "HEAD") };
  }
  function suite() {
    const { workspace, sha } = adopt(join(home, "seed"));
    stubGitHub(home);
    const executable = join(home, "workspaces");
    copyFileSync(new URL("workspaces.mjs", import.meta.url), executable);
    chmodSync(executable, 0o700);
    Object.assign(env, { SEED: workspace });
    return { root: join(home, "factory workspaces"), sha };
  }
  return { home, cli, configure, env, adopt, suite };
}

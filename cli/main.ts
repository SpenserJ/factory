#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { createInterface } from "node:readline/promises";
import { Command, InvalidArgumentError, Option } from "commander";
import { resolveRequest } from "@factory/shared";

async function api(method: string, path: string, body?: unknown) {
  const { origin, tokenPath } = await import("@factory/shared/local");
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const token = readFileSync(tokenPath, "utf8");
      const response = await fetch(origin + path, {
        method,
        body: JSON.stringify(body),
        redirect: "error",
        headers: { Authorization: `Bearer ${token}` },
      });
      const result = await response.json();
      if (!response.ok) throw Error(String(result));
      return result;
    } catch (error: any) {
      if (error.code !== "ENOENT" && error.cause?.code !== "ECONNREFUSED") throw error;
      if (path === "/stop") return;
      if (!attempt) {
        const daemon = fileURLToPath(new URL("../daemon/main.ts", import.meta.url));
        const child = spawn(process.execPath, [daemon], {
          detached: true,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        child.on("message", (warning) => console.warn(warning));
        child.unref();
        child.channel?.unref();
      }
      await wait(50);
    }
  }
  throw Error("Daemon unavailable. Run factory serve for details.");
}

async function queue(pipeline: string, args: string[], paused: boolean, workspace?: string) {
  const { loadConfig } = await import("@factory/shared/local");
  const config = loadConfig();
  if (process.stdin.isTTY && Object.hasOwn(config.pipelines, pipeline)) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      for (const [i, [name, param]] of Object.entries(config.pipelines[pipeline]!.params).entries())
        if (param.required && !param.default && !args[i]?.trim()) args[i] = await rl.question(`${name}: `);
    } finally {
      rl.close();
    }
  }
  resolveRequest(config, pipeline, args);
  return api("POST", paused ? "/paused" : "/queue", { pipeline, args, workspace });
}

async function print(request: Promise<unknown>) {
  const result = await request;
  if (result !== undefined) console.log(JSON.stringify(result));
}

function workspaceOption() {
  return new Option("--workspace <path>", "Adopt an existing Workspace instead of creating one").argParser((path) => {
    if (!path.trim() || path.startsWith("-")) throw new InvalidArgumentError("Missing Workspace path");
    return resolve(path);
  });
}

const cli = new Command("factory").enablePositionalOptions().showHelpAfterError().helpCommand(false);

cli
  .command("serve")
  .description("Run the daemon in the foreground")
  .action(async () => {
    await import("../daemon/main.ts");
  });
cli
  .command("open")
  .description("Open the dashboard")
  .option("--print", "Print the login URL instead of opening a browser")
  .action(async (options) => {
    const url = String(await api("POST", "/open"));
    if (options.print) console.log(url);
    else execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [url]);
  });
cli
  .command("stop")
  .description("Stop the daemon")
  .action(() => print(api("POST", "/stop")));
cli
  .command("list")
  .description("List paused requests and Runs")
  .action(() => print(api("GET", "/tasks")));
const triggers = cli
  .command("triggers")
  .description("List Triggers and Activations")
  .action(() => print(api("GET", "/triggers")));
for (const [action, description] of Object.entries({
  cancel: "Cancel a pending or failed Activation",
  retry: "Retry failed selections or failed items in an Activation",
  confirm: "Confirm uncertain assignment by item ID",
  reject: "Reject uncertain ownership by item ID without changing GitHub",
  release: "Release a verified unstarted Claim by item ID",
})) {
  triggers
    .command(`${action} <id>`)
    .description(description)
    .action((id) => print(api("POST", `/triggers/${encodeURIComponent(id)}/${action}`)));
}
cli
  .command("start")
  .description("Start a paused request")
  .argument("<id>", "Paused request ID")
  .addOption(workspaceOption())
  .action((id, { workspace }) => print(api("POST", `/start/${encodeURIComponent(id)}`, { workspace })));
cli
  .command("queue")
  .description("Queue a Task")
  .argument("<pipeline>", "Pipeline name", (value) => {
    if (!value.trim()) throw new InvalidArgumentError("Missing Pipeline name");
    return value;
  })
  .argument("[params...]", "Pipeline parameters in order")
  .option("--paused", "Save the request without starting it")
  .addOption(workspaceOption())
  .addHelpText(
    "after",
    "\nPut -- before option-like parameters to pass them literally, e.g. factory queue dev app#1 -- --paused.",
  )
  .action((pipeline, params, options) => print(queue(pipeline, params, options.paused, options.workspace)));

for (const [command, description, method, path] of [
  ["show", "Show a Run", "GET", "runs"],
  ["remove", "Remove a paused request", "DELETE", "paused"],
  ["cancel", "Cancel the active Run of a Task", "POST", "cancel"],
  ["stop-step", "Stop the current Step", "POST", "stop-step"],
  ["retry", "Retry a failed Step", "POST", "retry"],
  ["clear", "Resume a blocked Step", "POST", "clear"],
] as const) {
  cli
    .command(command)
    .description(description)
    .argument("<id>", command === "remove" ? "Paused request ID" : "Task ID")
    .action((id) => print(api(method, `/${path}/${encodeURIComponent(id)}`)));
}

cli.parseAsync().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

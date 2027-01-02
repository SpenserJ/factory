import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { Command, InvalidArgumentError, Option } from "commander";
import { recoveryPath, recoveryTarget } from "@factory/shared";

type Options = {
  validate?: (pipeline: string, args: string[]) => Promise<void>;
  output?: { writeOut: (text: string) => void; writeErr: (text: string) => void };
};

export function commands(
  api: (method: string, path: string, body?: object) => Promise<unknown>,
  { validate, output }: Options,
) {
  const write = (text: string) => (output ? output.writeOut(`${text}\n`) : console.log(text));
  async function print(request: Promise<unknown>) {
    const result = await request;
    if (result !== undefined) write(JSON.stringify(result));
  }

  function workspaceOption() {
    return new Option("--workspace <path>", "Adopt an existing Workspace instead of creating one").argParser((path) => {
      if (!path.trim() || path.startsWith("-")) throw new InvalidArgumentError("Missing Workspace path");
      return resolve(path);
    });
  }

  const cli = new Command("factory").enablePositionalOptions().showHelpAfterError().helpCommand(false);
  if (output) cli.exitOverride().configureOutput(output);

  cli
    .command("serve")
    .description("Run the daemon in the foreground")
    .action(async () => {
      await import("../daemon/main.ts");
    });
  cli
    .command("open")
    .description("Open the dashboard")
    .option("--print", "Print the dashboard URL instead of opening a browser")
    .option("--lan", "Print the dashboard URL for another device on the LAN")
    .action(async (options) => {
      const url = String(await api("POST", options.lan ? "/open/lan" : "/open"));
      if (options.print || options.lan) write(url);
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
    .action(async (pipeline, args, options) => {
      await validate?.(pipeline, args);
      await print(api("POST", options.paused ? "/paused" : "/queue", { pipeline, args, workspace: options.workspace }));
    });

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
      .action(async (id: string) => {
        if (method !== "POST") return print(api(method, `/${path}/${encodeURIComponent(id)}`));
        const target = recoveryTarget.parse(await api("GET", `/runs/${encodeURIComponent(id)}`));
        await print(api(method, recoveryPath(command, id, target)));
      });
  }

  return cli;
}

#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { createInterface } from "node:readline/promises";
import { defined, resolveRequest } from "@factory/shared";
import { commands } from "./commands.ts";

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
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const missing = "code" in error && error.code === "ENOENT";
      const cause = error.cause;
      const refused = cause instanceof Error && "code" in cause && cause.code === "ECONNREFUSED";
      if (!missing && !refused) throw error;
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

async function validate(pipeline: string, args: string[]) {
  const { loadConfig } = await import("@factory/shared/local");
  const config = loadConfig();
  if (process.stdin.isTTY && Object.hasOwn(config.pipelines, pipeline)) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      for (const [i, [name, param]] of Object.entries(defined(config.pipelines[pipeline]).params).entries())
        if (param.required && !param.default && !args[i]?.trim()) args[i] = await rl.question(`${name}: `);
    } finally {
      rl.close();
    }
  }
  resolveRequest(config, pipeline, args);
}

commands(api, { validate })
  .parseAsync()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });

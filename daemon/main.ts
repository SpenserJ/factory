import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  defined,
  decision,
  input,
  pendingGate,
  reactionEvent,
  recoveryAction,
  resolveRequest,
  reviewDecision,
  sourcePath,
  start,
  type Run,
} from "@factory/shared";
import { checkPulls } from "./workspace.ts";
import { attachmentBytes } from "./attachments.ts";
import { home, host, loadConfig, origin, port, tokenPath } from "@factory/shared/local";
import { cancelled, show } from "./run.ts";
import { createGates } from "./gates.ts";
import { createTasks, failedMove } from "./tasks.ts";
import { replace } from "./replace.ts";
import { createTriggers } from "./triggers.ts";
import { readSource, ReviewHeadChanged, reviewHunks, taskContext } from "./sources.ts";

const token = randomBytes(32).toString("hex");
const active = new Map<
  string,
  { runId: string; answer(id: string, body: unknown): boolean; stop(cancel?: boolean): Promise<Run> }
>();
const shutdown = new AbortController();
const lanPath = join(home, "lan-ip");
const lanIp = existsSync(lanPath) ? readFileSync(lanPath, "utf8").trim() : undefined;
if (lanIp !== undefined && (!isIPv4(lanIp) || lanIp.startsWith("127.") || lanIp === "0.0.0.0"))
  throw Error(`Expected a LAN IPv4 address in ${lanPath}`);
const lanHost = lanIp && `${lanIp}:${port}`;
const subnet = lanIp?.slice(0, lanIp.lastIndexOf(".") + 1);
const listeners = new Set<ServerResponse>();
const alertListeners = new Set<ServerResponse>();
const ui = process.env.FACTORY_UI;
const web =
  ui === "dev"
    ? pathToFileURL(`${home}/dist/`)
    : new URL(ui === "test" ? "../dist/test/" : "../web/dist/", import.meta.url);

function notify(data = "changed") {
  for (const stream of listeners) stream.write(`data: ${data}\n\n`);
}

function finish(run: Run) {
  if (shutdown.signal.aborted) return;
  const saved = tasks.saveRun(run, "snapshot", triggers.observe);
  if (saved.activations) triggers.schedule();
}

const tasks = createTasks(
  notify,
  shutdown.signal,
  finish,
  (id, session) => {
    const finished = session
      .execute()
      .finally(() => active.delete(id))
      .then(async (run) => {
        // An automatic return saves the new cursor and charge together before launch.
        if (run.status === "running" && run.routing && !shutdown.signal.aborted) {
          try {
            return await tasks.kickoff(run, run.workspace, undefined, true);
          } catch (error) {
            run = failedMove(run, error);
          }
        }
        finish(run);
        return run;
      });
    void finished.catch(console.error);
    active.set(id, {
      runId: session.run.runId,
      answer: session.answer,
      stop: async (cancel) => {
        await session.stop(cancel);
        return finished;
      },
    });
  },
  (kind, count) => {
    // Deliver only live transitions, to one permission-enabled page.
    const stream = alertListeners.values().next().value;
    stream?.write(`event: alert\ndata: ${JSON.stringify({ kind, count })}\n\n`);
  },
);

const gates = createGates(tasks, active);
const triggers = createTriggers(tasks, shutdown.signal);

function stop() {
  for (const session of active.values()) void session.stop().catch(console.error);
  shutdown.abort();
  unlinkSync(tokenPath);
  server.close();
  server.closeAllConnections();
}

const server = createServer(async (req, res) => {
  function send(status: number, value: unknown) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(value));
  }
  const { headers, method, url = "" } = req;
  const { localAddress, remoteAddress } = req.socket;
  const local = localAddress === "127.0.0.1" && remoteAddress === "127.0.0.1" && headers.host === host;
  const lan = subnet && localAddress === lanIp && remoteAddress?.startsWith(subnet) && headers.host === lanHost;
  if ((!local && !lan) || (headers.origin !== undefined && headers.origin !== `http://${headers.host}`))
    return send(403, "Forbidden");
  const cli = local && headers.authorization === `Bearer ${token}`;
  try {
    if (cli && method === "POST" && (url === "/open" || url === "/open/lan")) {
      const remote = url === "/open/lan";
      if (remote && !lanHost) return send(409, `Set ${lanPath} and restart the daemon to enable LAN access`);
      return send(200, `http://${remote ? lanHost : host}/`);
    }
    if (cli && method === "POST" && url === "/stop") {
      res.once("finish", stop);
      return send(200, "Stopped");
    }
    if (method === "GET" && (url === "/events" || url === "/events?alerts=1")) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      listeners.add(res);
      if (url === "/events?alerts=1") alertListeners.add(res);
      res.on("close", () => {
        listeners.delete(res);
        alertListeners.delete(res);
      });
      res.write("data: connected\n\n");
      return;
    }
    if (method === "GET" && (url === "/" || /^\/assets\/[\w-]+\.(js|css)$/.test(url))) {
      const asset = new URL(url === "/" ? "index.html" : url.slice(1), web);
      if (!existsSync(asset)) return send(404, "Build the interface with pnpm build");
      const mime = url === "/" ? "text/html" : url.endsWith(".css") ? "text/css" : "text/javascript";
      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
      });
      return res.end(readFileSync(asset));
    }
    if (method === "GET" && url === "/paused") return send(200, tasks.paused());
    if (method === "GET" && url === "/tasks") return send(200, tasks.list());
    const preview = url.match(/^\/attachment\/([^/]+)\/([^/]+)\/(\d+)\/(\d+)\/(\d+)$/);
    if (method === "GET" && preview) {
      const run = tasks.run(defined(preview[1]));
      const attachment = run?.batch?.items[Number(preview[4])]?.attachments?.[Number(preview[5])];
      if (
        !run ||
        run.runId !== preview[2] ||
        run.generation !== Number(preview[3]) ||
        !pendingGate(run.batch) ||
        !attachment
      )
        return send(409, "Attachment preview expired");
      const bytes = await attachmentBytes(run, attachment);
      res.writeHead(200, {
        "Content-Type": attachment.type,
        ...(!/^(image|video)\//.test(attachment.type) ? { "Content-Disposition": "attachment" } : {}),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      return res.end(bytes);
    }
    const hunks = url?.match(/^\/review-hunks\/([^/]+)\/([^/]+)\/(\d+)$/);
    if (method === "GET" && hunks) {
      const run = tasks.run(defined(hunks[1]));
      if (!run || run.runId !== hunks[2] || run.generation !== Number(hunks[3])) return send(409, "Review changed");
      try {
        return send(200, await reviewHunks(run));
      } catch (error) {
        return send(409, error instanceof ReviewHeadChanged ? error.message : "Review diff unavailable");
      }
    }
    const source = url?.match(/^\/sources\/([^/]+)(?:\/(.+))?$/);
    if (method === "GET" && source) {
      const id = defined(source[1]);
      const task = tasks.request(id) ?? tasks.run(id);
      if (!task || ("archived" in task && task.archived)) return send(404, "Task not found");
      const context = taskContext(task);
      if (!source[2]) return send(200, context);
      const ref = context.sources.find((item) => sourcePath(item) === source[2]);
      return ref ? send(200, await readSource(ref)) : send(404, "Source not found");
    }
    if (method === "GET" && url === "/triggers") return send(200, triggers.list());
    const activation = url?.match(/^\/triggers\/([^/]+)\/(cancel|retry|confirm|reject|release)$/);
    if (method === "POST" && activation) {
      const result = await triggers.change(defined(activation[1]), defined(activation[2]));
      return typeof result === "string" ? send(409, result) : send(200, result);
    }
    if (method === "GET" && url?.startsWith("/runs/")) {
      const run = tasks.run(url.slice(6));
      if (run) return send(200, { ...show(run), history: tasks.history(run.id) });
    }
    const archive = url?.match(/^\/archive\/([^/]+)\/([^/]+)\/(confirm|delete|keep|cancel)(?:\/([^/]+))?$/);
    if (method === "POST" && archive) {
      const [, id, expectedRunId, action, refusal] = archive;
      const run = tasks.run(defined(id));
      if (!run) return send(404, "Run not found");
      if (expectedRunId !== run.runId) return send(409, "Run changed. Refresh and try again.");
      const conflict = await tasks.archive(run, defined(action), refusal);
      return conflict ? send(409, conflict) : send(200, tasks.run(run.id));
    }
    const merge = url?.match(/^\/merge\/([^/]+)\/([^/]+)\/(\d+)$/);
    if (method === "POST" && merge) {
      const result = await gates.merge(defined(merge[1]), defined(merge[2]), Number(merge[3]));
      if (typeof result === "string") return send(409, result);
      if (result.status === "failed") return send(500, result.error ?? "Run failed after Merge approval");
      return send(200, result);
    }
    const recovery = url?.match(/^\/(cancel|stop-step|retry|clear)\/([^/]+)(?:\/(\d+))?$/);
    if (method === "POST" && recovery) {
      const [, command, id, expected] = recovery;
      const run = tasks.run(defined(id));
      if (!run) return send(404, "Run not found");
      if (expected !== undefined && Number(expected) !== (run.generation ?? run.attempts?.length ?? 0))
        return send(409, "Step attempt changed. Refresh and try again.");
      if (tasks.isStarting(run)) return send(409, "Run in progress");
      if (tasks.request(run.id)) return send(409, "Task already queued");
      if (command === "cancel" && (pendingGate(run.batch) || ["blocked", "gate", "wait"].includes(run.status))) {
        const result = cancelled(run);
        tasks.saveRun(result);
        return send(200, result);
      }
      if (command === "stop-step" || command === "cancel") {
        const session = active.get(run.id);
        if (!session) return send(409, "Step is not running");
        return send(200, await session.stop(command === "cancel"));
      }
      const clear = command === "clear";
      if (run.routing?.pending) return send(409, "Cancel the Run or allow one extra visit");
      if (pendingGate(run.batch)) return send(409, "Resolve the posting Gate first");
      if (run.status !== (clear ? "blocked" : "failed"))
        return send(409, clear ? "Clear requires a blocked Step" : "Retry requires a failed Step");
      return send(201, await tasks.kickoff(run));
    }
    if (
      method === "POST" &&
      url &&
      (url.startsWith("/gate/") ||
        url.startsWith("/recover/") ||
        url.startsWith("/findings/") ||
        url.startsWith("/answer/") ||
        url.startsWith("/start/") ||
        (cli && (url === "/paused" || url === "/queue" || url.startsWith("/reactions/"))))
    ) {
      req.setEncoding("utf8");
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) return send(413, "Request too large");
      }
      if (url.startsWith("/recover/")) {
        const run = tasks.run(url.slice(9));
        if (!run) return send(404, "Run not found");
        const action = recoveryAction.parse(JSON.parse(body));
        try {
          return send(200, await tasks.recover(run, action, active.get(run.id)));
        } catch (error) {
          return send(409, String(error));
        }
      }
      if (url.startsWith("/reactions/")) {
        const run = tasks.run(url.slice(11));
        if (!run || !tasks.receive(run, reactionEvent.parse(JSON.parse(body))))
          return send(409, "No matching merge Wait");
        return send(202, "Accepted");
      }
      if (url.startsWith("/findings/")) {
        const choice = reviewDecision.parse(JSON.parse(body));
        const result = await gates.findings(url.slice(10), choice);
        return typeof result === "string" ? send(409, result) : send(201, result);
      }
      if (url.startsWith("/gate/")) {
        const choice = decision.parse(JSON.parse(body));
        const result = await gates.posting(url.slice(6), choice);
        return typeof result === "string" ? send(409, result) : send(201, result);
      }
      if (url.startsWith("/answer/")) {
        const [, taskId, runId, questionId] = url.match(/^\/answer\/([^/]+)\/(?:([^/]+)\/)?([^/]+)$/) ?? [];
        const target = taskId && active.get(taskId);
        if (!target || !questionId || (runId && target.runId !== runId) || !target.answer(questionId, JSON.parse(body)))
          return send(409, "Question no longer pending");
        return send(200, "Answered");
      }
      if (url.startsWith("/start/")) {
        const record = tasks.request(url.slice(7));
        if (!record) return send(404, "Paused request not found");
        if (tasks.isStarting(record)) return send(409, "Run in progress");
        return send(201, await tasks.kickoff(record, start.parse(JSON.parse(body)).workspace));
      }
      const { pipeline, args, workspace } = input.parse(JSON.parse(body));
      const { params, key, reviewTarget, pulls, wayfinder } = resolveRequest(loadConfig(), pipeline, args);
      if (url === "/paused") await checkPulls(pulls, shutdown.signal);
      const result = tasks.queue(
        { pipeline, params, key, workspace, reviewTarget, wayfinder, pulls: [...pulls] },
        url === "/paused",
      );
      if (typeof result === "string") return send(409, result);
      return send(201, result instanceof Promise ? await result : result);
    }
    if (method === "DELETE" && url?.startsWith("/paused/")) {
      const result = tasks.remove(url.slice(8));
      if (result === "starting") return send(409, "Run in progress");
      if (result === "removed") return send(200, "Removed");
    }
    send(404, "Not found");
  } catch (error) {
    send(400, error instanceof Error ? error.message : "Invalid request");
  }
});

server.listen(port, lanIp ? "0.0.0.0" : "127.0.0.1", () => {
  tasks.restore();
  triggers.restore();
  if (process.connected) process.disconnect();
  replace(tokenPath, token);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log(`Listening on ${origin}`);
  if (lanHost) console.log(`LAN dashboard on http://${lanHost}`);
});

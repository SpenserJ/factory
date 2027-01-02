import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const file = (name) => join(process.env.FACTORY_HOME, name);

export async function github(args, { signal }) {
  const hold = async (name) => {
    while (existsSync(file(name))) await wait(10, undefined, { signal });
  };
  if (args[0] === "config") {
    if (existsSync(file("interrupt"))) writeFileSync(file("fetching"), "");
    await hold("interrupt");
    return { stdout: "https\n" };
  }
  appendFileSync(file("reads"), `${args.join(" ")}\n`);
  const header = "HTTP/2.0 200 OK\r\n\r\n";
  const send = (value) => ({ stdout: (args.includes("--include") ? header : "") + JSON.stringify(value) });
  const paginate = (pages) => ({ stdout: pages.map((page) => header + JSON.stringify(page)).join("\n") });
  function fail(message, stdout = "") {
    throw Object.assign(Error(message), { stdout, stderr: message, code: 1 });
  }
  if (args[1] === "graphql") {
    const blockedBy = existsSync(file("unknown"))
      ? null
      : { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] };
    return send({ data: { repository: { issue: { blockedBy } } } });
  }
  const { pages, reviews, current } = JSON.parse(readFileSync(file("responses"), "utf8"));
  const path = args.at(-1).split("?")[0];
  const [, , , , number, resource] = path.split("/");
  const selected = () => pages.flat().find((item) => String(item.number) === number);
  if (path === "repos/example/app/issues" || path.startsWith("repos/example/app/issues/")) {
    if (!number) {
      assert.ok(args.includes("--paginate"));
      return paginate(pages);
    }
    const assignment = file(`assigned-${number}`);
    const item = { ...selected(), ...current[number] };
    if (existsSync(assignment)) item.assignees = JSON.parse(readFileSync(assignment, "utf8"));
    if (resource !== "assignees") {
      if (item.unavailable && existsSync(assignment)) fail("unavailable", "HTTP/2.0 503\r\n\r\n{}");
      return send(item);
    }
    assert.ok(args.includes("assignees[]=me"));
    const add = args.includes("POST");
    assert.ok(add || args.includes("DELETE"));
    if (add && item.rejectStatus)
      fail(`gh: rejected (HTTP ${item.rejectStatus})`, `HTTP/2.0 ${item.rejectStatus}\r\n\r\n{}`);
    if (item.throttled) fail("throttled", "HTTP/2.0 429\r\nRetry-After: 300\r\n\r\n{}");
    if (add && item.race) item.assignees.push({ login: "other" });
    item.assignees = add ? [...item.assignees, { login: "Me" }] : item.assignees.filter((u) => u.login !== "Me");
    writeFileSync(assignment, JSON.stringify(item.assignees));
    if (item.interrupt) await wait(30000, undefined, { signal });
    if (item.interrupt || (add && item.offline)) fail("offline");
    return { stdout: `HTTP/2.0 ${add ? 201 : 200}\r\n\r\n${JSON.stringify(item)}` };
  }
  assert.ok(args[0] === "api" && !args.includes("-X"));
  if (args.includes("--include") && existsSync(file("failure"))) fail("failed", readFileSync(file("failure"), "utf8"));
  const response = resource === "reviews" ? reviews[number] : current[number];
  if (response?.error) fail(response.error);
  if (response?.status) {
    const status = response.status;
    const retry = status === 503 ? "Retry-After: 300\r\n" : "";
    fail(`gh: unavailable (HTTP ${status})`, args.includes("--include") ? `HTTP/2.0 ${status}\r\n${retry}\r\n{}` : "");
  }
  if (args.includes("--paginate")) {
    if (!number) await hold("hold-list");
    const data = number ? (reviews[number] ?? [[]]) : pages;
    return paginate(Array.isArray(data) ? data : [data]);
  }
  if (path === "user") {
    await hold("hold-scan");
    return send({ login: "Me" });
  }
  assert.ok(path.startsWith("repos/other/lib/pulls"));
  return send(current[number] ?? selected());
}

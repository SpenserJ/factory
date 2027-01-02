import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { defined, demoUrl, type Demo, type Kickoff } from "@factory/shared";

const execute = promisify(execFile);
const marker = /\{\{demo:([^{}\n]+)\}\}/g;
const formats = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webm", "video/webm"],
  [".mp4", "video/mp4"],
]);

async function media(task: Pick<Kickoff, "checkout">, path: string) {
  const type = formats.get(extname(path));
  if (!type || !/^pr-media\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(path))
    throw Error(`Invalid demo path or format: ${path}`);
  const file = join(await realpath(defined(task.checkout)), path);
  if ((await realpath(file)) !== file) throw Error(`Demo cannot use symlinks: ${path}`);
  const info = await stat(file);
  const limit = type.startsWith("video/") ? 100 : 10;
  if (!info.isFile() || !info.size || info.size > limit * 1024 * 1024)
    throw Error(`Expected a nonempty demo file up to ${limit} MiB: ${path}`);
  const bytes = await readFile(file);
  return { bytes, type, digest: createHash("sha256").update(bytes).digest("hex") };
}

export async function demoBytes(task: Pick<Kickoff, "checkout">, demo: Demo) {
  const { bytes, digest, type } = await media(task, demo.path);
  if (digest !== demo.digest || type !== demo.type) throw Error(`Demo changed since preview: ${demo.path}`);
  return bytes;
}

export async function planDemos(task: Kickoff, body: string, previous: Demo[] = []) {
  if (body.replace(marker, "").includes("{{demo")) throw Error("Malformed demo placeholder");
  const paths = new Set(Array.from(body.matchAll(marker), (match) => defined(match[1])));
  const demos: Demo[] = [];
  for (const path of paths) {
    const { digest, type } = await media(task, path);
    const url = previous.find((item) => item.digest === digest && item.type === type)?.url;
    demos.push({ path, digest, type, url });
  }
  return demos;
}

export function resolveDemos(body: string, demos: Demo[]) {
  return body.replace(marker, (tag, path) => defined(demos.find((demo) => demo.path === path)).url ?? tag);
}

const api = ["api", "--hostname", "github.com"];

export async function demoRepository(task: Kickoff, signal: AbortSignal) {
  const repo = defined(task.primaryRepo);
  const { stdout } = await execute("gh", [...api, `repos/${repo}`], { signal, timeout: 60000 });
  const target = z.object({ id: z.int().positive(), full_name: z.string().toLowerCase() }).parse(JSON.parse(stdout));
  if (target.full_name !== repo) throw Error("Demo repository changed");
  return target.id;
}

export async function uploadDemo(task: Kickoff, repository: number, demo: Demo, signal: AbortSignal, save: () => void) {
  if (demo.uploading) throw Error(`Unconfirmed upload of ${demo.path}. Check GitHub and revisit the Draft.`);
  const bytes = await demoBytes(task, demo);
  const query = new URLSearchParams({
    repository_id: String(repository),
    name: basename(demo.path),
    content_type: demo.type,
  });
  demo.uploading = true;
  save();
  // Use the same endpoint as gh --attach, but save each URL before writing the PR body.
  const args = [
    ...api,
    "--method",
    "POST",
    `https://uploads.github.com/user-attachments/assets?${query}`,
    "-H",
    "Content-Type: application/octet-stream",
    "-H",
    `Content-Length: ${bytes.length}`,
    "--input",
    "-",
  ];
  const response = await new Promise<string>((resolve, reject) => {
    const child = execFile("gh", args, { signal, timeout: 120000 }, (error, output, stderr) => {
      if (error && /^gh: .+ \(HTTP 4\d\d\)$/m.test(stderr)) {
        demo.uploading = false;
        save();
      }
      if (error) reject(error);
      else resolve(output);
    });
    defined(child.stdin).on("error", reject).end(bytes);
  });
  demo.url = z.object({ url: demoUrl }).parse(JSON.parse(response)).url;
  demo.uploading = false;
  save();
}

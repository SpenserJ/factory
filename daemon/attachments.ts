import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import { fromMarkdown } from "mdast-util-from-markdown";
import { visit } from "unist-util-visit";
import { z } from "zod";
import { defined, attachmentUrl, remaining, type Attachment, type Batch, type Kickoff } from "@factory/shared";

const execute = promisify(execFile);
function markers(body: string) {
  const result: { path: string; start: number; end: number }[] = [];
  if (!body.includes("![pr-media/")) return result;
  visit(fromMarkdown(body), "image", ({ alt, url, position }) => {
    if (url || !alt?.startsWith("pr-media/")) return;
    const start = defined(position?.start.offset);
    const end = defined(position?.end.offset);
    if (body.slice(start, end) === `![${alt}]()`) result.push({ path: alt, start, end });
  });
  return result;
}

const formats = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webm", "video/webm"],
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".pdf", "application/pdf"],
  [".txt", "text/plain"],
  [".log", "text/plain"],
  [".csv", "text/csv"],
  [".md", "text/markdown"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  [".zip", "application/zip"],
]);

type Root = Pick<Kickoff, "attachmentRoot" | "checkout">;

async function media(task: Root, path: string) {
  const type = formats.get(extname(path).toLowerCase());
  if (!type || !/^pr-media\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(path))
    throw Error(`Invalid attachment path or format: ${path}`);
  const file = join(await realpath(defined(task.attachmentRoot ?? task.checkout)), path);
  if ((await realpath(file)) !== file) throw Error(`Attachment cannot use symlinks: ${path}`);
  const info = await stat(file);
  const limit = type.startsWith("video/") ? 100 : type.startsWith("image/") ? 10 : 25;
  if (!info.isFile() || !info.size || info.size > limit * 1024 * 1024)
    throw Error(`Expected a nonempty attachment file up to ${limit} MiB: ${path}`);
  const bytes = await readFile(file);
  return { bytes, type, digest: createHash("sha256").update(bytes).digest("hex") };
}

export async function attachmentBytes(task: Root, attachment: Attachment) {
  const { bytes, digest, type } = await media(task, attachment.path);
  if (digest !== attachment.digest || type !== attachment.type)
    throw Error(`Attachment changed since preview: ${attachment.path}`);
  return bytes;
}

export async function planAttachments(task: Root, bodies: string[], previous: Attachment[] = []) {
  const paths = new Set(bodies.flatMap(markers).map(({ path }) => path));
  const attachments: Attachment[] = [];
  for (const path of paths) {
    const { digest, type } = await media(task, path);
    const url = previous.find((item) => item.digest === digest && item.type === type)?.url;
    attachments.push({ path, digest, type, url });
  }
  return attachments;
}

export function resolveAttachments(body: string, attachments: Attachment[]) {
  for (const { path, start, end } of markers(body).reverse()) {
    const { type, url } = defined(attachments.find((attachment) => attachment.path === path));
    if (!url) continue;
    const link = type.startsWith("video/") ? url : `${type.startsWith("image/") ? "!" : ""}[${basename(path)}](${url})`;
    body = body.slice(0, start) + link + body.slice(end);
  }
  return body;
}

type Item = Batch["items"][number];

export async function previewAttachments(task: Root, batch: Batch) {
  for (const item of batch.items) {
    if (!item.target.kind.startsWith("github-")) continue;
    const bodies = [item.content, ...(item.review?.comments.map((comment) => comment.body) ?? [])];
    const files = await planAttachments(task, bodies);
    if (files.length) item.attachments = files;
  }
}

export function postingItem(item: Item) {
  const { attachments, ...post } = item;
  if (!attachments) return post;
  if (attachments.some((file) => !file.url)) throw Error("Attachment upload incomplete");
  const resolve = (body: string) => resolveAttachments(body, attachments);
  return {
    ...post,
    content: resolve(post.content),
    review: post.review && {
      ...post.review,
      comments: post.review.comments.map((comment) => ({ ...comment, body: resolve(comment.body) })),
    },
  };
}

export async function uploadApproved(task: Kickoff, batch: Batch, signal: AbortSignal, save: () => void) {
  for (const item of remaining(batch)) {
    const pending = item.attachments?.filter((file) => !file.url);
    if (!pending?.length) continue;
    const repo = defined(/^(?:https:\/\/github\.com\/)?([\w-]+\/[\w.-]+)/.exec(item.target.locator)?.[1]);
    const repository = await attachmentRepository(repo.toLowerCase(), signal);
    for (const file of pending) await uploadAttachment(task, repository, file, signal, save);
  }
}

const api = ["api", "--hostname", "github.com"];

export async function attachmentRepository(repo: string, signal: AbortSignal) {
  const { stdout } = await execute("gh", [...api, `repos/${repo}`], { signal, timeout: 60000 });
  const target = z.object({ id: z.int().positive(), full_name: z.string().toLowerCase() }).parse(JSON.parse(stdout));
  if (target.full_name !== repo) throw Error("Attachment repository changed");
  return target.id;
}

export async function uploadAttachment(
  task: Kickoff,
  repository: number,
  attachment: Attachment,
  signal: AbortSignal,
  save: () => void,
) {
  if (attachment.uploading)
    throw Error(`Unconfirmed upload of ${attachment.path}. Check GitHub and revisit the Draft.`);
  const bytes = await attachmentBytes(task, attachment);
  const query = new URLSearchParams({
    repository_id: String(repository),
    name: basename(attachment.path),
    content_type: attachment.type,
  });
  attachment.uploading = true;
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
        attachment.uploading = false;
        save();
      }
      if (error) reject(error);
      else resolve(output);
    });
    defined(child.stdin).on("error", reject).end(bytes);
  });
  attachment.url = z.object({ url: attachmentUrl }).parse(JSON.parse(response)).url;
  attachment.uploading = false;
  save();
}

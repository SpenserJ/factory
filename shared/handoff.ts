const placeholder = /^(?:[-*+]\s+)?(?:none(?: at this time)?|nothing|n\/a)\.?$/i;

export function handoffSummary(text?: string, source: "body" | "openItems" = "body") {
  if (!text) return;
  const handoff = parseHandoff(text);
  return (handoff[source] ?? handoff.body)
    .split(/\r?\n/)
    .find((line) => line.trim() && !line.startsWith("#") && !placeholder.test(line.trim()))
    ?.slice(0, 140);
}

export function parseHandoff(text: string) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  const body = header ? text.slice(header[0].length) : text;
  const sections = new Set<string>();
  const decisions: string[] = [];
  const decisionLines: string[] = [];
  const items: string[] = [];
  let title = "";
  let fence = "";
  for (const line of body.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
    } else if (marker) fence = marker;
    else if (/^#{1,2}\s/.test(line)) {
      title = /^##\s+(.+)/.exec(line)?.[1]?.trim() ?? "";
      continue;
    } else if (title && line.trim()) {
      sections.add(title);
      if (title === "Decisions and why") decisions.push(line);
    }
    // Preserve fenced examples for display, but never treat them as contract evidence.
    if (title === "Decisions and why") decisionLines.push(line);
    if (title === "Open items") items.push(line);
  }
  const details = items.join("\n").trim();
  return {
    frontmatter: header?.[1],
    body,
    decisions,
    decisionMarkdown: decisionLines.join("\n"),
    complete: ["Produced", "Decisions and why", "Open items"].every((name) => sections.has(name)),
    openItems: details && !placeholder.test(details) ? details : undefined,
  };
}

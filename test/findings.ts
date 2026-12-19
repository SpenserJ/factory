export const pr = "https://github.com/other/lib/pull/42";
export const first = {
  id: "F1",
  severity: "High",
  rank: 1,
  category: "Compatibility",
  title: "Removed field",
  location: { path: "api.yaml", startLine: 8, line: 10, side: "LEFT" },
  body: "Breaks existing clients",
  recommendation: { action: "keep", reason: "Published API" },
  draftComment: "Restore the field.",
};
export const second = {
  ...first,
  id: "F2",
  rank: 2,
  title: "Naming",
  location: { surface: "Overview" },
  draftComment: "Rename this.",
  recommendation: { action: "drop", reason: "Style only" },
};

export function reviewPipeline(prompt: string, following: object[] = []) {
  return {
    review: {
      params: { pr: { type: "pr" } },
      repos: ["example/app", "{{.pr}}"],
      brief: "Review {{.pr}}",
      items: [
        { kind: "step", name: "inspect", prompt },
        { kind: "gate", name: "triage", action: "findings" },
        ...following,
      ],
    },
  };
}

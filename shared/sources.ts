export type Source = {
  role: "Issue" | "Review target" | "Related PR" | "Produced PR" | "Decision" | "Map";
  key: string;
  url?: string;
};

export type TaskContext = { brief?: string; briefError?: string; sources: Source[] };

export type SourceText = {
  access: "available" | "stale" | "denied" | "missing";
  checkedAt: number;
  url?: string;
  title?: string;
  description?: string;
};

export function sourcePath({ role, key }: Source) {
  const kind = role === "Issue" || role === "Decision" || role === "Map" ? "issue" : "pull";
  return `${kind}/${key.replace("#", "/")}`;
}

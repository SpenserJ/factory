const children = `Propose each new planning ticket as a github-issue in the map repository with a unique child- ID (e.g. child-1). Include its title, wayfinder:type label, full body and native sub-issue placement under the map. Explain why each is needed. Approved children will be queued paused.`;

const split = [
  {
    kind: "step",
    name: "split",
    prompt: `/to-tickets
Read the cleared GitHub map and linked resolutions directly, honoring revised decisions. Skip /to-spec. Ask Questions for missing decisions or ambiguity. Use only the map's GitHub repository. Never publish or queue. In complete_step, explain the split in decisions and include the DRAFT.json path in produced.
Draft one dependency-ordered batch of end-to-end implementation slices, never map children. Link the map URL and relevant decisions in each full body. Use {"items":[{"id":"A","title":"Title","content":"Markdown","why":"Rationale","include":true,"blockedBy":[],"target":{"kind":"github-issue","locator":"{{.repo}}","labels":["ready-for-agent"]} }]}. blockedBy lists Draft IDs. Send structural changes through a revised Draft.`,
  },
  { kind: "gate", name: "File-and-queue-dev" },
];

export function wayfinderPipelines(hasDev: boolean) {
  return {
    chart: {
      params: { repo: { type: "repo" }, idea: { type: "string" } },
      repos: ["{{.repo}}"],
      brief: "Chart {{.idea}} in {{.repo}}.",
      items: [
        {
          kind: "step",
          name: "chart",
          prompt: `/wayfinder {{.idea}}
Draft the map first (id map, github-issue at {{.repo}}, title, wayfinder:map label and full body). ${children}`,
        },
        { kind: "gate", name: "Publish-map-and-queue-tickets" },
        { kind: "wait", condition: "map-clear" },
        ...(hasDev ? split : []),
      ],
    },
    ticket: {
      params: { map: { type: "work-item" }, ticket: { type: "work-item" } },
      repos: [],
      brief: "Resolve planning ticket {{.ticket}} on {{.map}}.",
      items: [
        {
          kind: "step",
          name: "ticket",
          prompt: `/wayfinder {{.map}} {{.ticket}}
Read the live GitHub map, linked decisions and ticket. Verify native parentage and open status; block on mismatch. Ask Questions as needed. Draft these IDs: resolution (github-issue-comment at {{.ticket}}), decision (github-issue-update at {{.map}}, append a Decisions-so-far gist linking the resolution), close (github-issue-close at {{.ticket}}). ${children}`,
        },
        { kind: "gate", name: "Resolve-and-queue-tickets" },
      ],
    },
  };
}

import { expect, test } from "vitest";
import { cronMatch } from "../shared/cron.ts";
import { parseConfig } from "../shared/pipelines.ts";
import { implementation, pipelines, rule } from "./trigger-fixture.ts";

test("cron resolves gaps to the jump and repeated times to the first occurrence only", () => {
  const zone = "America/New_York";
  const spring = "15,45 2 * * SUN";
  const fall = "15,45 1 * NOV *";
  const next = (cron: string, time: string) => cronMatch(cron, zone, Date.parse(time), "next");
  const jump = Date.parse("2027-03-14T07:00Z");
  expect(next(spring, "2027-03-14T06:59Z")).toBe(jump);
  expect(cronMatch(spring, zone, jump, "latest")).toBe(jump);
  expect(next(spring, "2027-03-14T07:00Z")).toBe(Date.parse("2027-03-21T06:15Z"));
  expect(next(fall, "2027-11-07T05:00Z")).toBe(Date.parse("2027-11-07T05:15Z"));
  expect(next(fall, "2027-11-07T05:15Z")).toBe(Date.parse("2027-11-07T05:45Z"));
  expect(next(fall, "2027-11-07T05:45Z")).toBe(Date.parse("2027-11-08T06:15Z"));
  expect(cronMatch(fall, zone, Date.parse("2027-11-07T06:45Z"), "latest")).toBe(Date.parse("2027-11-07T05:45Z"));
});

test("one invalid rule rejects the whole configuration before queueing", () => {
  const everyMinute = { cron: "* * * * *", timeZone: "UTC" };
  for (const invalid of [
    ...[0, -1, 1.5, "2", "everything"].map((take) => ({ take })),
    ...[2, "all"].map((take) => ({ selection: "wait-for-one", take })),
    { source: { pipeline: "missing" } },
    ...["* * * *", "0 * * * * *", "60 * * * *", "*/0 * * * *", "0 0 31 FEB *", "* * * * 8"].map((cron) => ({
      source: { cron },
    })),
    { source: { ...everyMinute, pipeline: "dev" } },
    { source: { ...everyMinute, timeZone: "Unknown/Place" } },
    { source: { ...everyMinute, timeZone: "+03:00" } },
    { source: { pipeline: "dev", inputs: { unknown: "x" } } },
    { target: { ...rule.target, pr: "style" } },
    { ...implementation, target: { pipeline: "dev", issue: "note" } },
    { ...implementation, target: { ...implementation.target, inputs: { issue: "app#1" } } },
    { label: "ready" },
    { target: { ...rule.target, inputs: {} } },
    { target: { ...rule.target, inputs: { scope: "all", change: "https://github.com/other/lib/pull/1" } } },
    { repo: "not a repository" },
    { selection: "wait-for-one", intervalSeconds: 0 },
    { selection: "wait-for-one", intervalSeconds: 1.5 },
    { selection: "wait-for-one", intervalSeconds: -1 },
  ]) {
    const triggers = { next: rule, invalid: { ...rule, ...invalid } };
    expect(() => parseConfig({ defaultOwner: "example", pipelines, triggers }), JSON.stringify(invalid)).toThrow(
      /unknown|selected PR|selected issue|label requires|Missing parameter|invalid/i,
    );
  }
});

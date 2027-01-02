import { Temporal } from "@js-temporal/polyfill";
import { defined } from "./defined.ts";

function field(text: string, min: number, max: number, names: string[] = []) {
  const values = new Set<number>();
  function value(token: string) {
    const index = names.indexOf(token.toUpperCase());
    const n = index >= 0 ? index + min : /^\d+$/.test(token) ? Number(token) : NaN;
    if (!(n >= min && n <= max)) throw Error(`Invalid cron field: ${text}`);
    return n;
  }
  for (const part of text.split(",")) {
    const match = /^(\*|\w+)(?:-(\w+))?(?:\/(\d+))?$/.exec(part);
    if (!match) throw Error(`Invalid cron field: ${text}`);
    const [, first, last, stride] = match;
    const start = first === "*" ? min : value(defined(first));
    const end = last ? value(last) : first === "*" || stride ? max : start;
    const step = Number(stride ?? 1);
    if ((first === "*" && last) || end < start || !Number.isSafeInteger(step) || !step)
      throw Error(`Invalid cron range: ${text}`);
    for (let i = start; i <= end; i += step) values.add(i);
  }
  return [...values].sort((a, b) => a - b);
}

function parse(expression: string) {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw Error("Expected five cron fields");
  const minutes = field(defined(parts[0]), 0, 59);
  const hours = field(defined(parts[1]), 0, 23);
  const days = field(defined(parts[2]), 1, 31);
  const months = field(defined(parts[3]), 1, 12, "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" "));
  const weekdays = field(defined(parts[4]), 0, 7, "SUN MON TUE WED THU FRI SAT".split(" ")).map((n) => n % 7);
  const either = !defined(parts[2]).startsWith("*") && !defined(parts[4]).startsWith("*");
  if (!either && months.every((month) => days.every((day) => day > new Date(Date.UTC(2000, month, 0)).getUTCDate())))
    throw Error("Impossible cron date");
  return {
    minutes: hours.flatMap((hour) => minutes.map((minute) => hour * 60 + minute)),
    matches(date: Temporal.PlainDate) {
      const day = days.includes(date.day);
      const weekday = weekdays.includes(date.dayOfWeek % 7);
      return months.includes(date.month) && (either ? day || weekday : day && weekday);
    },
  };
}

export function validateCron(expression: string, timeZone?: string) {
  parse(expression);
  if (timeZone !== undefined) {
    if (/^[+-]/.test(timeZone)) throw Error("Expected a named time zone");
    new Intl.DateTimeFormat("en", { timeZone });
  }
}

function occurrence(date: Temporal.PlainDate, minutes: number, zone: string) {
  const local = date.toPlainDateTime({ hour: Math.floor(minutes / 60), minute: minutes % 60 });
  const first = local.toZonedDateTime(zone, { disambiguation: "earlier" });
  // In a gap, "earlier" lands before the jump. Fire at the jump, not an hour after the requested time.
  return first.toPlainDateTime().equals(local)
    ? first.epochMilliseconds
    : defined(first.getTimeZoneTransition("next")).epochMilliseconds;
}

export function cronMatch(expression: string, zone: string, now: number, direction: "next" | "latest") {
  const { matches, minutes } = parse(expression);
  let date = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate();
  const forward = direction === "next";
  for (; ; date = date.add({ days: forward ? 1 : -1 })) {
    if (!matches(date)) continue;
    // Instants are nondecreasing even when several skipped minutes map to one transition.
    let low = 0;
    let high = minutes.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (occurrence(date, defined(minutes[mid]), zone) <= now) low = mid + 1;
      else high = mid;
    }
    const minute = minutes[forward ? low : low - 1];
    if (minute !== undefined) return occurrence(date, minute, zone);
  }
}

import { describe, expect, test } from "bun:test";
import {
  buildCreateEntryBody,
  clockTime,
  entryElapsed,
  entryElapsedMs,
  formatHours,
  localDateString,
  parseHours,
  spentDateClockToDate,
  weekDates,
} from "./format";

describe("parseHours", () => {
  test("decimal, clock, and unit forms", () => {
    expect(parseHours("1.5")).toBe(1.5);
    expect(parseHours("1:30")).toBe(1.5);
    expect(parseHours("0:45")).toBe(0.75);
    expect(parseHours("45m")).toBe(0.75);
    expect(parseHours("1h")).toBe(1);
    expect(parseHours("1h30m")).toBe(1.5);
    expect(parseHours("2h15")).toBe(2.25);
    expect(parseHours(".5")).toBe(0.5);
    expect(parseHours(" 2 ")).toBe(2);
  });

  test("rejects garbage", () => {
    expect(parseHours("abc")).toBeNull();
    expect(parseHours("1:")).toBeNull();
    expect(parseHours("")).toBeNull();
  });
});

describe("formatHours", () => {
  test("decimal to H:MM", () => {
    expect(formatHours(1.5)).toBe("1:30");
    expect(formatHours(0.75)).toBe("0:45");
    expect(formatHours(0)).toBe("0:00");
    expect(formatHours(8)).toBe("8:00");
    expect(formatHours(4 / 3)).toBe("1:20");
  });
});

describe("clockTime / spentDateClockToDate", () => {
  test("formats 24h local to Harvest am/pm", () => {
    expect(clockTime(new Date(2026, 8, 15, 9, 41))).toBe("9:41am");
    expect(clockTime(new Date(2026, 8, 15, 14, 5))).toBe("2:05pm");
    expect(clockTime(new Date(2026, 8, 15, 0, 3))).toBe("12:03am");
    expect(clockTime(new Date(2026, 8, 15, 12, 0))).toBe("12:00pm");
  });

  test("round-trips clock to Date", () => {
    const d = spentDateClockToDate("2026-09-15", "2:05pm");
    expect(d.getFullYear()).toBe(2026);
    expect(d.getHours()).toBe(14);
    expect(d.getMinutes()).toBe(5);
  });
});

describe("weekDates", () => {
  test("ISO week Monday..Sunday", () => {
    const days = weekDates(new Date(2026, 8, 15)); // Tuesday
    expect(days).toHaveLength(7);
    expect(days[0]).toBe("2026-09-14"); // Monday
    expect(days[6]).toBe("2026-09-20"); // Sunday
  });

  test("Sunday maps back to its own week's Monday", () => {
    const days = weekDates(new Date(2026, 8, 20)); // Sunday
    expect(days[0]).toBe("2026-09-14");
  });
});

describe("localDateString", () => {
  test("local, not UTC", () => {
    expect(localDateString(new Date(2026, 8, 15))).toBe("2026-09-15");
  });
});

describe("entryElapsed", () => {
  const now = new Date(2026, 8, 15, 12, 0).getTime();

  test("duration mode: from timer_started_at", () => {
    const entry = {
      spent_date: "2026-09-15",
      timer_started_at: new Date(2026, 8, 15, 10, 0).toISOString(),
      started_time: null,
    };
    expect(entryElapsed(entry, now)).toBe("2:00");
  });

  test("timestamp mode: from spent_date + started_time (local)", () => {
    const entry = { spent_date: "2026-09-15", timer_started_at: null, started_time: "8:00am" };
    const elapsed = entryElapsed(entry, now);
    expect(elapsed).toMatch(/^\d+:\d{2}$/);
  });

  test("stopped entry: null", () => {
    const entry = { spent_date: "2026-09-15", timer_started_at: null, started_time: null };
    expect(entryElapsed(entry, now)).toBeNull();
    expect(entryElapsedMs(entry, now)).toBeNull();
  });

  test("elapsed milliseconds for both timer modes", () => {
    const duration = {
      spent_date: "2026-09-15",
      timer_started_at: new Date(2026, 8, 15, 10, 0).toISOString(),
      started_time: null,
    };
    expect(entryElapsedMs(duration, now)).toBe(2 * 3600_000);
    expect(entryElapsedMs({ ...duration, timer_started_at: "not a date" }, now)).toBeNull();
    const timestamp = { spent_date: "2026-09-15", timer_started_at: null, started_time: "8:00am" };
    expect(entryElapsedMs(timestamp, now)).toBe(4 * 3600_000);
  });
});

describe("buildCreateEntryBody", () => {
  const now = new Date(2026, 8, 15, 14, 0);
  const base = { projectId: 1, taskId: 2, spentDate: "2026-09-15", now };

  test("duration mode start: no hours field → running", () => {
    const body = buildCreateEntryBody({ ...base, timestampTimers: false });
    expect(body).toEqual({ project_id: 1, task_id: 2, spent_date: "2026-09-15" });
  });

  test("duration mode log: hours field", () => {
    const body = buildCreateEntryBody({ ...base, timestampTimers: false, hours: 1.5, notes: "hi" });
    expect(body.hours).toBe(1.5);
    expect(body.notes).toBe("hi");
  });

  test("timestamp mode start: started_time set", () => {
    const body = buildCreateEntryBody({ ...base, timestampTimers: true });
    expect(body.started_time).toBe("2:00pm");
    expect(body.hours).toBeUndefined();
  });

  test("timestamp mode log: derives start/end from duration", () => {
    const body = buildCreateEntryBody({ ...base, timestampTimers: true, hours: 1.5 });
    expect(body.started_time).toBe("12:30pm");
    expect(body.ended_time).toBe("2:00pm");
  });
});

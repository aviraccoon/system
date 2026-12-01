import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costForMix, loadSessionWorkload, WORKLOAD_WINDOW_MS, workloadShares } from "./session-workload";

const roots: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-workload-"));
  roots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function usageLine(usage: Record<string, unknown>, model = "host/model"): string {
  return JSON.stringify({ timestamp: new Date().toISOString(), message: { role: "assistant", model, usage } });
}

describe("loadSessionWorkload", () => {
  test("aggregates token volumes across projects and models", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "proj-a"));
    mkdirSync(join(dir, "proj-b"));
    writeFileSync(
      join(dir, "proj-a", "s1.jsonl"),
      [
        usageLine({ input: 100, output: 10, cacheRead: 900, totalTokens: 1010, cost: { total: 0.5 } }),
        JSON.stringify({ message: { role: "user", content: "no usage here" } }),
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "proj-b", "s2.jsonl"),
      usageLine({ input: 50, output: 5, cacheRead: 450, totalTokens: 505, cost: { total: 0.25 } }, "other/model"),
    );

    const workload = loadSessionWorkload({ sessionsDir: dir });
    expect(workload).not.toBeNull();
    expect(workload?.reqs).toBe(2);
    expect(workload?.input).toBe(150);
    expect(workload?.cacheRead).toBe(1350);
    expect(workload?.output).toBe(15);
    expect(workload?.recordedCost).toBeCloseTo(0.75, 5);
    expect([...(workload?.byModel.keys() ?? [])].sort()).toEqual(["host/model", "other/model"]);
    expect(workload?.byModel.get("other/model")).toEqual({ reqs: 1, cost: 0.25 });
  });

  test("coverMs spans the first and last counted message", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "proj"));
    const line = (timestamp: number) =>
      JSON.stringify({
        timestamp: new Date(timestamp).toISOString(),
        message: { role: "assistant", model: "host/model", usage: { input: 10, output: 1, totalTokens: 11 } },
      });
    const end = Date.now();
    writeFileSync(join(dir, "proj", "s.jsonl"), [line(end - 7_200_000), line(end)].join("\n"));
    expect(loadSessionWorkload({ sessionsDir: dir })?.coverMs).toBe(7_200_000);
  });

  test("skips files older than the window", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "proj"));
    const path = join(dir, "proj", "old.jsonl");
    writeFileSync(path, usageLine({ input: 10, output: 1, totalTokens: 11 }));
    const old = (Date.now() - WORKLOAD_WINDOW_MS - 86_400_000) / 1000;
    utimesSync(path, old, old);
    expect(loadSessionWorkload({ sessionsDir: dir })).toBeNull();
  });

  test("a missing sessions directory is not an error", () => {
    expect(loadSessionWorkload({ sessionsDir: join(tempDir(), "nope") })).toBeNull();
  });
});

describe("workloadShares", () => {
  test("no workload has no shares", () => {
    expect(workloadShares(null)).toBeUndefined();
  });

  test("an empty aggregate has no shares", () => {
    expect(
      workloadShares({
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        reqs: 0,
        recordedCost: 0,
        coverMs: 0,
        byModel: new Map(),
      }),
    ).toBeUndefined();
  });

  test("the three shares add to one", () => {
    const shares = workloadShares({
      input: 10,
      cacheRead: 80,
      cacheWrite: 5,
      output: 10,
      reqs: 1,
      recordedCost: 0,
      coverMs: 0,
      byModel: new Map(),
    });
    expect(shares?.uncached).toBeCloseTo(0.1, 5);
    expect(shares?.cached).toBeCloseTo(0.8, 5);
    expect(shares?.output).toBeCloseTo(0.1, 5);
    expect((shares?.uncached ?? 0) + (shares?.cached ?? 0) + (shares?.output ?? 0)).toBeCloseTo(1, 5);
  });
});

describe("costForMix", () => {
  const shares = { uncached: 0.1, cached: 0.8, output: 0.1 };

  test("prices each axis at its own rate", () => {
    expect(costForMix({ inputPerM: 1, cacheReadPerM: 0.1, outputPerM: 5 }, shares)).toBeCloseTo(0.68, 5);
  });

  test("a route with no cache tier is charged its input rate for cached tokens", () => {
    expect(costForMix({ inputPerM: 1, outputPerM: 5 }, shares)).toBeCloseTo(1.4, 5);
  });
});

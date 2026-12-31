import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { buildIstanbul, parseFallowFunctions, parseLcov, runCoverage } from "./coverage";

describe("parseLcov", () => {
  test("collects DA hits per SF file and ignores other records", () => {
    const files = parseLcov(
      ["TN:", "SF:src/a.ts", "FNF:2", "DA:1,3", "DA:4,0", "end_of_record", "SF:src/b.ts", "DA:9,2"].join("\n"),
    );
    expect(files).toEqual(
      new Map([
        [
          "src/a.ts",
          new Map([
            [1, 3],
            [4, 0],
          ]),
        ],
        ["src/b.ts", new Map([[9, 2]])],
      ]),
    );
  });

  test("ignores DA lines before any SF record", () => {
    expect(parseLcov("DA:1,1\nSF:src/a.ts\nDA:2,0")).toEqual(new Map([["src/a.ts", new Map([[2, 0]])]]));
  });
});

describe("parseFallowFunctions", () => {
  test("maps listing findings to function spans", () => {
    const listing = JSON.stringify({
      findings: [
        { details: { path: "src/a.ts", name: "foo", line: 2, col: 4, line_count: 5 } },
        { details: { path: "src/b.ts", name: "<arrow>", line: 9, col: 0, line_count: 1 } },
      ],
    });
    expect(parseFallowFunctions(listing)).toEqual([
      { path: "src/a.ts", name: "foo", line: 2, col: 4, lineCount: 5 },
      { path: "src/b.ts", name: "<arrow>", line: 9, col: 0, lineCount: 1 },
    ]);
  });
});

describe("buildIstanbul", () => {
  const location = (startLine: number, startColumn: number, endLine: number, endColumn: number) => ({
    start: { line: startLine, column: startColumn },
    end: { line: endLine, column: endColumn },
  });

  test("builds line-based function spans and hit markers for lcov files only", () => {
    const files = parseLcov("SF:src/a.ts\nDA:2,1\nDA:3,0\nDA:5,0\nSF:src/b.ts\nDA:1,5");
    const functions = [
      { path: "src/a.ts", name: "foo", line: 2, col: 4, lineCount: 3 },
      { path: "src/a.ts", name: "zero", line: 5, col: 0, lineCount: 1 },
      { path: "src/a.ts", name: "noLines", line: 8, col: 0, lineCount: 2 },
      { path: "src/a.ts", name: "before", line: 1, col: 0, lineCount: 1 },
      { path: "src/missing.ts", name: "skip", line: 1, col: 0, lineCount: 2 },
    ];
    const coverage = buildIstanbul(files, functions);
    expect(Object.keys(coverage)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(coverage["src/a.ts"]).toEqual({
      path: "src/a.ts",
      statementMap: {
        2: location(2, 0, 2, 1),
        3: location(3, 0, 3, 1),
        5: location(5, 0, 5, 1),
      },
      s: { 2: 1, 3: 0, 5: 0 },
      fnMap: {
        0: {
          name: "foo",
          decl: location(2, 4, 2, 5),
          loc: location(2, 0, 5, 0),
          line: 2,
        },
        1: {
          name: "zero",
          decl: location(5, 0, 5, 1),
          loc: location(5, 0, 6, 0),
          line: 5,
        },
        2: {
          name: "noLines",
          decl: location(8, 0, 8, 1),
          loc: location(8, 0, 10, 0),
          line: 8,
        },
        3: {
          name: "before",
          decl: location(1, 0, 1, 1),
          loc: location(1, 0, 2, 0),
          line: 1,
        },
      },
      f: { 0: 1, 1: 0, 2: 0, 3: 0 },
      branchMap: {},
      b: {},
    });
    const foo = coverage["src/a.ts"].fnMap["0"];
    expect([2, 3].every((line) => line >= foo.loc.start.line && line < foo.loc.end.line)).toBe(true);
    expect(coverage["src/b.ts"]).toEqual({
      path: "src/b.ts",
      statementMap: { 1: location(1, 0, 1, 1) },
      s: { 1: 5 },
      fnMap: {},
      f: {},
      branchMap: {},
      b: {},
    });
  });
});

describe("runCoverage", () => {
  const root = "/tmp/repo";
  const lcov = "SF:src/a.ts\nDA:2,1";
  const listing = JSON.stringify({
    findings: [{ details: { path: "src/a.ts", name: "foo", line: 2, col: 0, line_count: 1 } }],
  });

  test("reads coverage/lcov.info, runs the Fallow listing command, and writes coverage-final.json", () => {
    const reads: string[] = [];
    const writes: Array<{ path: string; text: string }> = [];
    const execs: Array<{ command: string; args: string[]; options: unknown }> = [];
    runCoverage(root, {
      read: (path) => {
        reads.push(path);
        return lcov;
      },
      write: (path, text) => {
        writes.push({ path, text });
      },
      exec: (command, args, options) => {
        execs.push({ command, args, options });
        return listing;
      },
    });
    expect(reads).toEqual([join(root, "coverage", "lcov.info")]);
    expect(execs).toEqual([
      {
        command: "fallow",
        args: [
          "health",
          "--max-cyclomatic",
          "0",
          "--only-rules",
          "high-cyclomatic-complexity",
          "--format",
          "json",
          "--lean",
          "--report-only",
        ],
        options: { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      },
    ]);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toBe(join(root, "coverage", "coverage-final.json"));
    expect(JSON.parse(writes[0]?.text ?? "")).toEqual(buildIstanbul(parseLcov(lcov), parseFallowFunctions(listing)));
  });

  test("rejects lcov with no SF records before running Fallow or writing", () => {
    expect(() =>
      runCoverage(root, {
        read: () => "TN:\n",
        write: () => {
          throw new Error("write should not run");
        },
        exec: () => {
          throw new Error("fallow should not run");
        },
      }),
    ).toThrow("lcov has no SF records");
  });

  test("rejects a Fallow listing with no functions without writing", () => {
    let wrote = false;
    expect(() =>
      runCoverage(root, {
        read: () => lcov,
        write: () => {
          wrote = true;
        },
        exec: () => JSON.stringify({ findings: [] }),
      }),
    ).toThrow("fallow listing returned no functions");
    expect(wrote).toBe(false);
  });
});

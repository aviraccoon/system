/**
 * Convert Bun's lcov line hits into the Istanbul map Fallow reads.
 *
 * Lcov has no function records, so function spans come from Fallow's own health
 * listing. Each DA line becomes one statement; f is 1 when a statement in the
 * function span has hits. No side effects on import.
 */

import { join } from "node:path";

export type LineHits = Map<number, number>;

export interface FallowFunction {
  path: string;
  name: string;
  line: number;
  col: number;
  lineCount: number;
}

export interface IstanbulLocation {
  start: { line: number; column: number };
  end: { line: number; column: number };
}

export interface IstanbulFunction {
  name: string;
  decl: IstanbulLocation;
  loc: IstanbulLocation;
  line: number;
}

export interface IstanbulFile {
  path: string;
  statementMap: Record<string, IstanbulLocation>;
  s: Record<string, number>;
  fnMap: Record<string, IstanbulFunction>;
  f: Record<string, number>;
  branchMap: Record<string, never>;
  b: Record<string, never>;
}

export interface CoverageIO {
  read(path: string): string;
  write(path: string, text: string): void;
  exec(command: string, args: string[], options: { cwd: string; encoding: "utf8"; maxBuffer: number }): string;
}

const FALLOW_ARGS = [
  "health",
  "--max-cyclomatic",
  "0",
  "--only-rules",
  "high-cyclomatic-complexity",
  "--format",
  "json",
  "--lean",
  "--report-only",
];
const MAX_BUFFER = 64 * 1024 * 1024;

export function parseLcov(text: string): Map<string, LineHits> {
  const files = new Map<string, LineHits>();
  let current: LineHits | null = null;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("SF:")) {
      current = new Map();
      files.set(raw.slice(3), current);
    } else if (raw.startsWith("DA:") && current) {
      const [line, hits] = raw.slice(3).split(",");
      current.set(Number(line), Number(hits));
    }
  }
  return files;
}

export function parseFallowFunctions(text: string): FallowFunction[] {
  const parsed = JSON.parse(text) as {
    findings: Array<{
      details: { path: string; name: string; line: number; col: number; line_count: number };
    }>;
  };
  return parsed.findings.map(({ details }) => ({
    path: details.path,
    name: details.name,
    line: details.line,
    col: details.col,
    lineCount: details.line_count,
  }));
}

function hasHit(lines: LineHits, start: number, end: number): boolean {
  for (const [line, hits] of lines) {
    if (line >= start && line <= end && hits > 0) return true;
  }
  return false;
}

export function buildIstanbul(files: Map<string, LineHits>, functions: FallowFunction[]): Record<string, IstanbulFile> {
  const out: Record<string, IstanbulFile> = {};
  for (const [path, lines] of files) {
    const statementMap: Record<string, IstanbulLocation> = {};
    const s: Record<string, number> = {};
    for (const [line, hits] of lines) {
      statementMap[String(line)] = { start: { line, column: 0 }, end: { line, column: 1 } };
      s[String(line)] = hits;
    }
    out[path] = { path, statementMap, s, fnMap: {}, f: {}, branchMap: {}, b: {} };
  }
  for (const fn of functions) {
    const lines = files.get(fn.path);
    if (!lines) continue;
    const file = out[fn.path];
    const id = String(Object.keys(file.fnMap).length);
    const endLine = fn.line + fn.lineCount - 1;
    file.fnMap[id] = {
      name: fn.name,
      decl: { start: { line: fn.line, column: fn.col }, end: { line: fn.line, column: fn.col + 1 } },
      loc: { start: { line: fn.line, column: 0 }, end: { line: endLine + 1, column: 0 } },
      line: fn.line,
    };
    file.f[id] = hasHit(lines, fn.line, endLine) ? 1 : 0;
  }
  return out;
}

export function runCoverage(root: string, io: CoverageIO): void {
  const files = parseLcov(io.read(join(root, "coverage", "lcov.info")));
  if (files.size === 0) throw new Error("fallow-coverage: lcov has no SF records");
  const listing = io.exec("fallow", FALLOW_ARGS, { cwd: root, encoding: "utf8", maxBuffer: MAX_BUFFER });
  const functions = parseFallowFunctions(listing);
  if (functions.length === 0) throw new Error("fallow-coverage: fallow listing returned no functions");
  io.write(join(root, "coverage", "coverage-final.json"), JSON.stringify(buildIstanbul(files, functions)));
}

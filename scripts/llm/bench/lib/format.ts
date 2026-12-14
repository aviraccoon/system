/**
 * Output formatting for a run: a table that diffs cleanly, and the numeric helpers
 * that keep an absent figure distinguishable from a zero.
 */

/** A fixed-width table, so two runs diff cleanly. */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)),
  );
  const line = (cells: string[]) =>
    `  ${cells.map((cell, column) => (cell ?? "").padEnd(widths[column])).join("  ")}`.trimEnd();
  return [line(headers), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join("\n");
}

/** A number with a fixed width, or a dash when the server did not report it. */
export function num(value: number | undefined, digits = 1): string {
  return value === undefined || !Number.isFinite(value) ? "-" : value.toFixed(digits);
}

/** Milliseconds as seconds, or a dash. A missing figure is not a zero. */
export function seconds(ms: number | undefined): string {
  return ms === undefined || !Number.isFinite(ms) ? "-" : (ms / 1000).toFixed(2);
}

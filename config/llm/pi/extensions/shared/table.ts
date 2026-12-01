/**
 * Fixed-width columns for the one-line rows the route list prints, in a dialog or
 * on stderr.
 *
 * A column's width belongs to the row's definition, not to each value: a short or
 * empty cell is padded, so an absent value cannot shift the columns after it. A
 * cell wider than its column is cut only when the column asks for it (`truncate`,
 * for text a person reads as a name), and the cut is marked with an ellipsis; a
 * numeric column never asks, because a narrowed rate would print a wrong price.
 */

export interface Column {
  /** Padded to this many characters. Omit for a free-width column. */
  width?: number;
  /** Cut an over-width cell to `width - 1` plus `…`. Text columns only. */
  truncate?: boolean;
}

const GAP = "  ";

export function formatRow(cells: readonly string[], columns: readonly Column[]): string {
  const parts = cells.map((cell, index) => {
    const column = columns[index];
    if (column?.width === undefined) return cell;
    if (cell.length > column.width) {
      return column.truncate ? `${cell.slice(0, column.width - 1).trimEnd()}…`.padEnd(column.width) : cell;
    }
    return cell.padEnd(column.width);
  });
  return parts.join(GAP).trimEnd();
}

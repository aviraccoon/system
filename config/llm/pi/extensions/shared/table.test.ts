import { describe, expect, test } from "bun:test";
import { formatRow } from "./table";

describe("formatRow", () => {
  test("a short or empty cell does not shift the columns after it", () => {
    const columns = [{ width: 6 }, { width: 4 }, { width: 4 }];
    const full = formatRow(["$0.005", "sub?", "abc"], columns);
    const short = formatRow(["-", "", "abc"], columns);
    expect(short.indexOf("abc")).toBe(full.indexOf("abc"));
  });

  test("a cut text cell is marked and still fills its column", () => {
    expect(formatRow(["amazon-bedrock"], [{ width: 12, truncate: true }])).toBe("amazon-bedr…");
    const spaced = formatRow(["fp8 int4", "x"], [{ width: 5, truncate: true }, {}]);
    const plain = formatRow(["fp8", "x"], [{ width: 5 }, {}]);
    expect(spaced).toContain("fp8…");
    expect(spaced.indexOf("x")).toBe(plain.indexOf("x"));
  });

  test("an over-width cell is kept whole when the column does not truncate", () => {
    expect(formatRow(["$15.000/$75.000/$1.500"], [{ width: 20 }])).toBe("$15.000/$75.000/$1.500");
  });

  test("a widthless column is left as it is", () => {
    expect(formatRow(["a", "a-long-id"], [{ width: 3 }, {}])).toBe("a    a-long-id");
  });

  test("a cell with no column entry is left as it is", () => {
    expect(formatRow(["a", "free"], [{ width: 3 }])).toBe("a    free");
  });
});

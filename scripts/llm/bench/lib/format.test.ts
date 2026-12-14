import { describe, expect, test } from "bun:test";
import { num, seconds, table } from "./format";

describe("num", () => {
  test("formats to the requested precision", () => {
    expect(num(1.234)).toBe("1.2");
    expect(num(1.234, 2)).toBe("1.23");
  });

  test("dashes an absent figure rather than printing a zero", () => {
    expect(num(undefined)).toBe("-");
    expect(num(Number.NaN)).toBe("-");
  });
});

describe("seconds", () => {
  test("converts milliseconds", () => {
    expect(seconds(1500)).toBe("1.50");
  });

  test("dashes an absent figure", () => {
    expect(seconds(undefined)).toBe("-");
  });
});

describe("table", () => {
  test("pads every cell to its column width", () => {
    const rendered = table(["a", "bb"], [["1", "2"]]);
    const lines = rendered.split("\n");
    expect(lines[0]).toContain("bb");
    expect(lines[1]).toMatch(/^\s*-+\s+-+$/);
    expect(lines[2]).toContain("1 ");
  });

  test("a missing cell does not shift the row", () => {
    const rendered = table(["a", "b"], [["1"]]);
    expect(rendered.split("\n")[2]).toContain("1");
  });
});

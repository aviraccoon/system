import { describe, expect, test } from "bun:test";
import { bodyFlag, listFlag, noteFlag, numberFlag, parseModelArg } from "./flags";

describe("numberFlag", () => {
  test("parses a numeric string", () => {
    expect(numberFlag("42", 7)).toBe(42);
  });

  test("falls back when unset or not a number", () => {
    expect(numberFlag(undefined, 7)).toBe(7);
    expect(numberFlag("abc", 7)).toBe(7);
    expect(numberFlag(true, 7)).toBe(7);
  });
});

describe("listFlag", () => {
  test("parses a comma-separated list", () => {
    expect(listFlag("1,2,3", [])).toEqual([1, 2, 3]);
  });

  test("drops entries that are not whole positive numbers", () => {
    // A fractional length or turn count would make a record disagree with itself.
    expect(listFlag("1,abc,-2,3", [])).toEqual([1, 3]);
    expect(listFlag("1.5,2", [])).toEqual([2]);
  });

  test("falls back when nothing usable remains", () => {
    expect(listFlag("abc", [9])).toEqual([9]);
    expect(listFlag(undefined, [9])).toEqual([9]);
  });
});

describe("noteFlag", () => {
  test("keeps a non-blank note", () => {
    expect(noteFlag("kv=f16")).toBe("kv=f16");
  });

  test("treats blank and absent as no note", () => {
    expect(noteFlag("   ")).toBeUndefined();
    expect(noteFlag(undefined)).toBeUndefined();
    expect(noteFlag(true)).toBeUndefined();
  });
});

describe("bodyFlag", () => {
  test("passes an object through", () => {
    expect(bodyFlag('{"top_k": 20}')).toEqual({ top_k: 20 });
  });

  test("treats absent and blank as no body", () => {
    expect(bodyFlag(undefined)).toBeUndefined();
    expect(bodyFlag("  ")).toBeUndefined();
    expect(bodyFlag(true)).toBeUndefined();
  });

  test("refuses malformed JSON rather than sending nothing", () => {
    // A silently dropped body would run a different configuration than the one asked for.
    expect(() => bodyFlag('{"top_k": 20')).toThrow(/not valid JSON/);
  });

  test("refuses a value that is not an object of fields", () => {
    expect(() => bodyFlag("[1, 2]")).toThrow(/object of request fields/);
    expect(() => bodyFlag('"text"')).toThrow(/object of request fields/);
    expect(() => bodyFlag("null")).toThrow(/object of request fields/);
  });
});

describe("parseModelArg", () => {
  // The model id reaches the server verbatim: dropping part of it would address a
  // different model.
  test("is the positional argument, unchanged", () => {
    const spec = { name: "t", summary: "", usage: "t <model>", args: "<model>", arity: { min: 1, max: 1 }, flags: [] };
    const original = process.argv;
    process.argv = ["bun", "test", "repo/model:Q4"];
    try {
      expect(parseModelArg(spec).model).toBe("repo/model:Q4");
    } finally {
      process.argv = original;
    }
  });
});

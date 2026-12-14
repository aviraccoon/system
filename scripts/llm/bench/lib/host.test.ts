import { describe, expect, test } from "bun:test";
import { parseMeminfo, parseSwapusage, parseVmStat } from "./host";

const GiB = 1024 ** 3;

describe("parseVmStat", () => {
  // Real output shape, with the numbers that make the point: free alone is tiny.
  const STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     9146.
Pages active:                                 193337.
Pages inactive:                               189680.
Pages speculative:                              3201.
Pages throttled:                                   0.
Pages wired down:                            2394944.
Pages purgeable:                               15842.
`;

  test("counts reclaimable pages, not only free ones", () => {
    const bytes = parseVmStat(STAT);
    expect(bytes).toBeDefined();
    const pages = 9146 + 189680 + 3201 + 15842;
    expect(bytes).toBe(pages * 16384);
  });

  test("free pages alone would be a small fraction of the reading", () => {
    // The defect this guards: reporting only free pages understates headroom.
    const total = parseVmStat(STAT) ?? 0;
    const freeOnly = 9146 * 16384;
    expect(total).toBeGreaterThan(freeOnly * 10);
  });

  test("uses the page size the output declares", () => {
    const other = parseVmStat(STAT.replace("16384 bytes", "4096 bytes"));
    const expected = (9146 + 189680 + 3201 + 15842) * 4096;
    expect(other).toBe(expected);
  });

  test("gives nothing when a required line is missing", () => {
    expect(parseVmStat(STAT.replace("Pages purgeable:                               15842.\n", ""))).toBeUndefined();
  });

  test("gives nothing when the page size is missing", () => {
    expect(parseVmStat("Pages free: 1\nPages inactive: 1\nPages speculative: 1\nPages purgeable: 1\n")).toBeUndefined();
  });
});

describe("parseSwapusage", () => {
  test("reads used swap in megabytes", () => {
    const text = "total = 6144.00M  used = 5181.44M  free = 962.56M  (encrypted)";
    expect(parseSwapusage(text)).toBeCloseTo(5181.44 * 1024 ** 2, -3);
  });

  test("reads used swap in gigabytes", () => {
    expect(parseSwapusage("total = 8.00G  used = 2.00G  free = 6.00G")).toBe(2 * GiB);
  });

  test("reads free swap as nothing rather than as used", () => {
    // Only `used` counts: macOS grows its swap file, so free swap is not pressure.
    expect(parseSwapusage("total = 8.00G  used = 0.00G  free = 8.00G")).toBe(0);
  });

  test("gives nothing for output it does not understand", () => {
    expect(parseSwapusage("no swap configured")).toBeUndefined();
  });
});

describe("parseMeminfo", () => {
  const MEMINFO = `MemTotal:       32000000 kB
MemFree:         1800000 kB
MemAvailable:   24000000 kB
SwapTotal:       8000000 kB
SwapFree:        6000000 kB
`;

  test("reads MemAvailable rather than MemFree", () => {
    const parsed = parseMeminfo(MEMINFO);
    expect(parsed.available).toBe(24000000 * 1024);
  });

  test("computes swap used from total less free", () => {
    expect(parseMeminfo(MEMINFO).swapUsed).toBe(2000000 * 1024);
  });

  test("omits swap when only one side is present", () => {
    const parsed = parseMeminfo("MemAvailable: 1000 kB\n");
    expect(parsed.available).toBe(1000 * 1024);
    expect(parsed.swapUsed).toBeUndefined();
  });

  test("does not match a label inside another label", () => {
    const parsed = parseMeminfo("MemTotal: 5 kB\n");
    expect(parsed.available).toBeUndefined();
  });
});

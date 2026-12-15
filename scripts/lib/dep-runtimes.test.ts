import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  checkPackageTypeDeps,
  depUpdateSpecs,
  discoverPackageRoots,
  findOnPath,
  majorOf,
  type NodeRuntime,
  parseLockVersions,
  parsePackageRoots,
  readPackageTypeState,
  resolveNodeRuntime,
  resolvePiNode,
} from "./dep-runtimes";

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-runtimes-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeExec(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { mode: 0o755 });
}

describe("majorOf", () => {
  test("parses node version strings", () => {
    expect(majorOf("v26.15.0")).toBe(26);
    expect(majorOf("26.6.12")).toBe(26);
    expect(majorOf("v7")).toBe(7);
    expect(majorOf("garbage")).toBeNull();
    expect(majorOf("")).toBeNull();
  });
});

describe("findOnPath", () => {
  test("returns the first executable file and skips missing or non-executable entries", () => {
    withTempDir((tmp) => {
      const first = path.join(tmp, "first");
      const second = path.join(tmp, "second");
      fs.mkdirSync(first);
      writeExec(path.join(second, "tool"), "#!/bin/sh\n");
      fs.writeFileSync(path.join(first, "tool"), "not executable", { mode: 0o644 });
      const env = `${first}:${second}`;
      expect(findOnPath("tool", env)).toBe(path.join(second, "tool"));
      expect(findOnPath("absent", env)).toBeNull();
    });
  });
});

describe("resolvePiNode", () => {
  test("follows a wrapper script's exec target to its node interpreter", () => {
    withTempDir((tmp) => {
      const bin = path.join(tmp, "bin");
      const cellar = path.join(tmp, "cellar");
      const node = path.join(tmp, "node-a", "node");
      writeExec(path.join(cellar, "libexec", "pi"), `#!${node}\n`);
      writeExec(
        path.join(bin, "pi-real"),
        `#!/bin/bash\nPI_SKIP_VERSION_CHECK="1" exec "${path.join(cellar, "libexec", "pi")}" "$@"\n`,
      );
      fs.symlinkSync("pi-real", path.join(bin, "pi"));
      expect(resolvePiNode(bin)).toBe(node);
    });
  });

  test("resolves a direct node shebang and an env node shebang", () => {
    withTempDir((tmp) => {
      const bin = path.join(tmp, "bin");
      const node = path.join(tmp, "node-a", "node");
      writeExec(path.join(bin, "pi"), `#!${node} --flag\n`);
      expect(resolvePiNode(`${bin}:/usr/bin:/bin`)).toBe(node);

      writeExec(path.join(bin, "pi"), "#!/usr/bin/env node\n");
      writeExec(path.join(bin, "node"), "#!/bin/sh\necho v26.15.0\n");
      expect(resolvePiNode(`${bin}:/usr/bin:/bin`)).toBe(path.join(bin, "node"));
    });
  });

  test("unknown or looping layouts return null", () => {
    withTempDir((tmp) => {
      const bin = path.join(tmp, "bin");
      expect(resolvePiNode(bin)).toBeNull();

      writeExec(path.join(bin, "pi"), '#!/bin/bash\nexec "$0"\n');
      expect(resolvePiNode(bin)).toBeNull();

      writeExec(path.join(bin, "pi"), '#!/bin/bash\nexec "/no/such/target"\n');
      expect(resolvePiNode(bin)).toBeNull();

      writeExec(path.join(bin, "pi"), "#!/usr/bin/python3\nprint('pi')\n");
      expect(resolvePiNode(bin)).toBeNull();
    });
  });
});

describe("resolveNodeRuntime", () => {
  test("resolves node from pi's interpreter", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dep-runtimes-"));
    try {
      const bin = path.join(tmp, "bin");
      const nodePath = path.join(tmp, "node-a", "node");
      writeExec(nodePath, "#!/bin/sh\necho v26.15.0\n");
      writeExec(path.join(bin, "pi"), `#!${nodePath}\n`);

      const lookup = await resolveNodeRuntime(`${bin}:/usr/bin:/bin`);
      expect(lookup.runtime).toMatchObject({ version: "v26.15.0", major: 26, source: "pi", path: nodePath });
      expect(lookup.piNodePath).toBe(nodePath);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("does not fall back to node on PATH when pi is absent", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dep-runtimes-"));
    try {
      const bin = path.join(tmp, "bin");
      writeExec(path.join(bin, "node"), "#!/bin/sh\necho v24.22.3\n");
      expect(await resolveNodeRuntime(`${bin}:/usr/bin:/bin`)).toEqual({ runtime: null, piNodePath: null });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("pi with an unreadable or failing node interpreter reports no runtime", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dep-runtimes-"));
    try {
      const bin = path.join(tmp, "bin");
      const failing = path.join(tmp, "node-fail", "node");
      writeExec(failing, "#!/bin/sh\nexit 1\n");
      writeExec(path.join(bin, "pi"), `#!${failing}\n`);
      expect(await resolveNodeRuntime(bin)).toEqual({ runtime: null, piNodePath: failing });

      const garbage = path.join(tmp, "node-garbage", "node");
      writeExec(garbage, "#!/bin/sh\necho not-a-version\n");
      writeExec(path.join(bin, "pi"), `#!${garbage}\n`);
      expect(await resolveNodeRuntime(bin)).toEqual({ runtime: null, piNodePath: garbage });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("package roots and locks", () => {
  test("parsePackageRoots puts the repo root first and dedupes NUL-separated files", () => {
    expect(
      parsePackageRoots("package.json\0config/a/package.json\0config/b/sub/package.json\0config/a/package.json\0"),
    ).toEqual([".", "config/a", "config/b/sub"]);
    expect(parsePackageRoots("")).toEqual([]);
  });

  test("discoverPackageRoots lists tracked package.json directories in a git repo", () => {
    withTempDir((tmp) => {
      fs.writeFileSync(path.join(tmp, "package.json"), "{}");
      fs.mkdirSync(path.join(tmp, "lib", "a"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "lib", "a", "package.json"), "{}");
      Bun.spawnSync(["git", "init", "-q"], { cwd: tmp });
      Bun.spawnSync(["git", "add", "package.json", "lib/a/package.json"], { cwd: tmp });
      expect(discoverPackageRoots(tmp)).toEqual([".", "lib/a"]);
    });
  });

  test("parseLockVersions reads JSONC lock entries and skips non-package values", () => {
    const lock = `{
      "lockfileVersion": 1,
      "workspaces": { "": { "devDependencies": { "bun-types": "*", } }, },
      "packages": {
        "@types/node": ["@types/node@26.6.12", "", {}, "sha512-x"],
        "bun-types": ["bun-types@1.4.5", "", { "dependencies": { "@types/node": "*" } }, "sha512-y"],
        "odd": ["not-an-identifier"],
        "broken": "value",
      },
    }`;
    expect(parseLockVersions(lock)).toEqual({
      "@types/node": "26.6.12",
      "bun-types": "1.4.5",
      odd: "not-an-identifier",
    });
    expect(parseLockVersions("{}")).toEqual({});
  });

  test("readPackageTypeState collects declared type deps and locked type versions", () => {
    withTempDir((tmp) => {
      const dir = path.join(tmp, "pkg");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          dependencies: { "@types/node": "^26", other: "^1" },
          devDependencies: { "@types/bun": "1.4.5", "bun-types": "*", tool: "^2" },
        }),
      );
      fs.writeFileSync(
        path.join(dir, "bun.lock"),
        '{ "packages": { "@types/node": ["@types/node@26.6.12"], "bun-types": ["bun-types@1.4.5"], "other": ["other@1.0.0"], }, }',
      );
      expect(readPackageTypeState(tmp, "pkg")).toEqual({
        root: "pkg",
        declared: ["@types/node", "@types/bun", "bun-types"],
        locked: { "@types/node": "26.6.12", "bun-types": "1.4.5" },
      });
      fs.writeFileSync(path.join(tmp, "package.json"), "{}");
      expect(readPackageTypeState(tmp, ".")).toEqual({ root: ".", declared: [], locked: {} });
    });
  });
});

describe("checkPackageTypeDeps", () => {
  const node26: NodeRuntime = { path: "/node", version: "v26.15.0", major: 26, source: "pi" };
  const cleanState = {
    root: ".",
    declared: ["@types/bun", "@types/node"] as ("@types/bun" | "@types/node")[],
    locked: { "@types/bun": "1.4.5", "@types/node": "26.6.12" },
  };

  test("matching versions produce no issues, including roots without type deps", () => {
    const nested = { root: "tools/app", declared: [] as [], locked: {} };
    expect(checkPackageTypeDeps([cleanState, nested], { bun: "1.4.5", node: node26 })).toEqual([]);
  });

  test("bun and node mismatches are reported with root labels", () => {
    const issues = checkPackageTypeDeps(
      [
        {
          root: ".",
          declared: ["@types/bun", "@types/node"],
          locked: { "@types/bun": "1.3.13", "@types/node": "25.6.0" },
        },
        { root: "tools/web", declared: ["bun-types"], locked: { "bun-types": "1.3.12" } },
      ],
      { bun: "1.4.5", node: node26 },
    );
    expect(issues.map((i) => i.dep)).toEqual(["@types/bun", "@types/node", "bun-types"]);
    expect(issues[0]?.message).toBe("@types/bun 1.3.13 does not match bun 1.4.5 (run mise deps-update)");
    expect(issues[1]?.message).toBe(
      "@types/node 25.6.0 targets Node 25, but pi runs Node v26.15.0 (run mise deps-update)",
    );
    expect(issues[2]?.message).toBe("tools/web: bun-types 1.3.12 does not match bun 1.4.5 (run mise deps-update)");
  });

  test("a transitive locked @types/node is checked even when not declared", () => {
    const issues = checkPackageTypeDeps([{ root: ".", declared: [], locked: { "@types/node": "25.6.0" } }], {
      bun: "1.4.5",
      node: node26,
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain("@types/node 25.6.0 targets Node 25");
  });

  test("declared type packages missing from the lock are reported", () => {
    const issues = checkPackageTypeDeps([{ root: "tools/app", declared: ["@types/bun"], locked: {} }], {
      bun: "1.4.5",
      node: node26,
    });
    expect(issues).toEqual([
      { dep: "@types/bun", message: "tools/app: @types/bun is not in bun.lock (run bun install)" },
    ]);
  });

  test("missing pi skips the node check; unreadable pi node and missing bun are issues", () => {
    expect(
      checkPackageTypeDeps([{ root: ".", declared: ["@types/node"], locked: { "@types/node": "26.6.12" } }], {
        bun: "1.4.5",
        node: null,
        piNodePath: null,
      }),
    ).toEqual([]);

    const unreadable = checkPackageTypeDeps([], { bun: "1.4.5", node: null, piNodePath: "/opt/node" });
    expect(unreadable).toEqual([
      { dep: "@types/node", message: "cannot read a node version from pi's interpreter /opt/node" },
    ]);

    const noBun = checkPackageTypeDeps([], { bun: null, node: node26 });
    expect(noBun).toEqual([{ dep: "bun", message: "cannot determine the bun runtime version" }]);
  });
});

describe("depUpdateSpecs", () => {
  test("aligns declared type packages to the runtime versions", () => {
    expect(depUpdateSpecs(["@types/bun", "@types/node", "bun-types"], { bun: "1.4.5", nodeMajor: 26 })).toEqual([
      "@types/bun@1.4.5",
      "bun-types@1.4.5",
      "@types/node@^26",
    ]);
  });

  test("skips packages whose runtime is unknown and ignores non-type deps", () => {
    expect(depUpdateSpecs(["@types/node"], { bun: "1.4.5", nodeMajor: null })).toEqual([]);
    expect(depUpdateSpecs(["@types/bun", "@types/node"], { bun: null, nodeMajor: 26 })).toEqual(["@types/node@^26"]);
    expect(depUpdateSpecs(["other"], { bun: "1.4.5", nodeMajor: 26 })).toEqual([]);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attemptSpec } from "./rpc";
import {
  childEnvironment,
  childExtensionNames,
  DEFAULT_SUBAGENT_EXTENSIONS,
  extensionArgs,
  SEQUENTIAL_BASH_EXTENSION,
  spawnOptions,
} from "./spawn";

let dir = "";
const MISSING_EXT_DIR = "/nonexistent/subagent-extensions";
const MISSING_CWD = "/nonexistent/subagent-cwd";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("child extensions and environment", () => {
  test("default child extensions include router", () => {
    expect(DEFAULT_SUBAGENT_EXTENSIONS).toEqual(["agents-loader", "permission-gate", "router"]);
  });

  test("extension names keep defaults first, add agent extensions, and dedupe", () => {
    expect(childExtensionNames([], MISSING_EXT_DIR, MISSING_CWD)).toEqual([
      "agents-loader",
      "permission-gate",
      "router",
      SEQUENTIAL_BASH_EXTENSION,
    ]);
    expect(childExtensionNames(["router", "web-search"], MISSING_EXT_DIR, MISSING_CWD)).toEqual([
      "agents-loader",
      "permission-gate",
      "router",
      "web-search",
      SEQUENTIAL_BASH_EXTENSION,
    ]);
  });

  test("agent extensions load before sequential-bash so sandbox-bash keeps bash", () => {
    expect(childExtensionNames(["sandbox-bash"], MISSING_EXT_DIR, MISSING_CWD)).toEqual([
      "agents-loader",
      "permission-gate",
      "router",
      "sandbox-bash",
      SEQUENTIAL_BASH_EXTENSION,
    ]);
    expect(childExtensionNames([SEQUENTIAL_BASH_EXTENSION, "sandbox-bash"], MISSING_EXT_DIR, MISSING_CWD)).toEqual([
      "agents-loader",
      "permission-gate",
      "router",
      "sandbox-bash",
      SEQUENTIAL_BASH_EXTENSION,
    ]);
    expect(childExtensionNames(["/opt/extensions/sandbox-bash/index.ts"], MISSING_EXT_DIR, MISSING_CWD)).toEqual([
      "agents-loader",
      "permission-gate",
      "router",
      "/opt/extensions/sandbox-bash/index.ts",
      SEQUENTIAL_BASH_EXTENSION,
    ]);
  });

  test("a path-form sequential-bash entry is dropped before the canonical one is appended", () => {
    dir = mkdtempSync(join(tmpdir(), "subagent-spawn-"));
    const agentExtDir = join(dir, "extensions");
    for (const ext of ["sequential-bash", "sandbox-bash"]) {
      mkdirSync(join(agentExtDir, ext), { recursive: true });
      writeFileSync(join(agentExtDir, ext, "index.ts"), "");
    }
    mkdirSync(join(agentExtDir, "sequential-bash", "index"), { recursive: true });
    writeFileSync(join(agentExtDir, "sequential-bash", "index", "index.ts"), "");
    writeFileSync(join(agentExtDir, "sequential-bash.ts"), "");
    const elsewhere = join(dir, "elsewhere", "sequential-bash");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, "index.ts"), "");
    const expected = ["agents-loader", "permission-gate", "router", "sandbox-bash", SEQUENTIAL_BASH_EXTENSION];
    for (const entry of [
      join(agentExtDir, "sequential-bash", "index.ts"),
      join(elsewhere, "index.ts"),
      "sequential-bash/index",
      "sequential-bash.ts",
    ]) {
      expect(childExtensionNames([entry, "sandbox-bash"], agentExtDir, dir)).toEqual(expected);
    }
  });

  test("extension arguments resolve directories and files and include router", () => {
    dir = mkdtempSync(join(tmpdir(), "subagent-spawn-"));
    const agentExtDir = join(dir, "extensions");
    mkdirSync(join(agentExtDir, "router"), { recursive: true });
    writeFileSync(join(agentExtDir, "router", "index.ts"), "");
    mkdirSync(join(agentExtDir, "agents-loader"), { recursive: true });
    writeFileSync(join(agentExtDir, "agents-loader", "index.ts"), "");
    mkdirSync(join(agentExtDir, "permission-gate"), { recursive: true });
    writeFileSync(join(agentExtDir, "permission-gate", "index.ts"), "");
    mkdirSync(join(agentExtDir, "sequential-bash"), { recursive: true });
    writeFileSync(join(agentExtDir, "sequential-bash", "index.ts"), "");
    writeFileSync(join(agentExtDir, "custom.ts"), "");
    const args = extensionArgs(childExtensionNames(["custom", "router"], agentExtDir, dir), agentExtDir, dir);
    expect(args).toEqual([
      "--extension",
      join(agentExtDir, "agents-loader"),
      "--extension",
      join(agentExtDir, "permission-gate"),
      "--extension",
      join(agentExtDir, "router"),
      "--extension",
      join(agentExtDir, "custom.ts"),
      "--extension",
      join(agentExtDir, "sequential-bash"),
    ]);
  });

  test("a dispatch pin replaces any inherited pin and is absent without one", () => {
    const parentEnv = { PI_ROUTER_PIN: '{"model":"old","endpoint":"old"}', PI_BASH_SANDBOX: "bash" };
    const plain = childEnvironment(parentEnv);
    expect(plain.PI_SUBAGENT).toBe("1");
    expect(plain.PI_BASH_SANDBOX).toBeUndefined();
    expect(plain.PI_ROUTER_PIN).toBeUndefined();

    const pinned = childEnvironment(parentEnv, { pin: { model: "acme/model-a", endpoint: "acme/fp8" } });
    expect(JSON.parse(pinned.PI_ROUTER_PIN ?? "{}")).toEqual({ model: "acme/model-a", endpoint: "acme/fp8" });
    expect(parentEnv.PI_BASH_SANDBOX).toBe("bash");
  });

  test("spawn options carry the attempt environment and piped stdio", () => {
    const env = childEnvironment(
      { PI_ROUTER_PIN: '{"model":"old","endpoint":"old"}' },
      { pin: { model: "acme/model-a", endpoint: "acme/fp8" } },
    );
    const options = spawnOptions("/tmp/acme", env);
    expect(options.cwd).toBe("/tmp/acme");
    expect(options.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(options.env?.PI_ROUTER_PIN).toBeDefined();
    expect(JSON.parse(options.env?.PI_ROUTER_PIN ?? "{}")).toEqual({ model: "acme/model-a", endpoint: "acme/fp8" });
  });

  test("attempt spec carries routed pin into env, router into args, and route into result/live", () => {
    dir = mkdtempSync(join(tmpdir(), "subagent-attempt-"));
    const agentExtDir = join(dir, "extensions");
    for (const ext of ["router", "agents-loader", "permission-gate", "sequential-bash"]) {
      mkdirSync(join(agentExtDir, ext), { recursive: true });
      writeFileSync(join(agentExtDir, ext, "index.ts"), "");
    }
    const pin = { model: "acme/model-a", endpoint: "acme/fp8" };
    const route = { source: "gateway", provider: "Acme Host", pin: "acme/fp8" };
    const target = { ref: "gateway/acme/model-a", thinking: "high" as const, pin, route };
    const spec = attemptSpec({
      agent: {
        name: "researcher",
        description: "d",
        tools: ["read"],
        source: "user",
        systemPrompt: "",
      },
      agentName: "researcher",
      task: "t",
      target,
      role: "subagent",
      model: target.ref,
      defaultCwd: dir,
      step: 2,
      agentExtDir,
      parentEnv: { PI_ROUTER_PIN: '{"model":"old","endpoint":"old"}' },
    });
    expect(spec.args).toContain("--no-extensions");
    expect(spec.args).toContain("--tools");
    expect(spec.args).toContain("read");
    expect(spec.args).toContain(join(agentExtDir, "router"));
    expect(spec.args).toContain(join(agentExtDir, "sequential-bash"));
    expect(JSON.parse(spec.env.PI_ROUTER_PIN ?? "{}")).toEqual(pin);
    expect(spec.result.route).toEqual(route);
    expect(spec.live.route).toEqual(route);
    expect(spec.result.task).toBe("t");
  });
});

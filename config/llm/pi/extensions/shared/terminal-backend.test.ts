import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hcBackend, hcRunArgs, launchViaHc, resolveHcBin } from "./hc-backend";
import { selectTerminalBackend, type TerminalBackend, type TerminalLaunchRequest } from "./terminal-backend";
import { activeTerminalBackend } from "./terminal-backends";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fakeBackend(name: string, detected: boolean): TerminalBackend {
  return { name, detect: () => detected, launch: async () => ({}) };
}

const REQUEST: TerminalLaunchRequest = {
  label: "agent-1a2b",
  cwd: "/tmp/work",
  command: "/usr/bin/node",
  args: ["/ext/terminal-relay.ts", "/tmp/spec.json"],
};

describe("selectTerminalBackend", () => {
  const first: TerminalBackend = fakeBackend("first", true);
  const second: TerminalBackend = fakeBackend("second", false);

  test("unset chooses the first detecting backend or none", () => {
    expect(selectTerminalBackend({}, [first, second])).toBe(first);
    expect(selectTerminalBackend({}, [second])).toBeNull();
    expect(selectTerminalBackend({}, [])).toBeNull();
  });

  test("off spellings force no backend", () => {
    for (const value of ["0", "off", "direct", "none", " OFF "]) {
      expect(selectTerminalBackend({ PI_TERMINAL_BACKEND: value }, [first])).toBeNull();
    }
  });

  test("a backend name forces that backend without detection", () => {
    expect(selectTerminalBackend({ PI_TERMINAL_BACKEND: "second" }, [first, second])).toBe(second);
    expect(selectTerminalBackend({ PI_TERMINAL_BACKEND: "hc" }, [hcBackend])).toBe(hcBackend);
  });

  test("an unknown backend name is an error naming the available ones", () => {
    expect(() => selectTerminalBackend({ PI_TERMINAL_BACKEND: "nope" }, [first, second])).toThrow(
      'Unknown PI_TERMINAL_BACKEND backend "nope" (available: first, second)',
    );
    expect(() => selectTerminalBackend({ PI_TERMINAL_BACKEND: "nope" }, [])).toThrow("(available: none)");
  });

  test("the registry exposes hc when detected and stays out when switched off", () => {
    expect(hcBackend.detect({ HC_TERMINAL_ID: "t1" })).toBe(true);
    expect(hcBackend.detect({})).toBe(false);
    expect(activeTerminalBackend({ HC_TERMINAL_ID: "t1" })).toBe(hcBackend);
    expect(activeTerminalBackend({})).toBeNull();
    expect(activeTerminalBackend({ HC_TERMINAL_ID: "t1", PI_TERMINAL_BACKEND: "off" })).toBeNull();
    expect(activeTerminalBackend({ PI_TERMINAL_BACKEND: "hc" })).toBe(hcBackend);
  });
});

describe("hc backend", () => {
  const SETUP_LINES = hcRunArgs(REQUEST).length;

  test("run args keep the terminal as a background helper and remove it on exit", () => {
    expect(hcRunArgs(REQUEST)).toEqual([
      "run",
      "--json",
      "--bg",
      "--rm",
      "--no-notify",
      "--name",
      "agent-1a2b",
      "--cwd",
      "/tmp/work",
      "/usr/bin/node",
      "/ext/terminal-relay.ts",
      "/tmp/spec.json",
    ]);
  });

  test("bin resolution prefers the override, then ~/.local/bin/hc, then PATH lookup", () => {
    expect(resolveHcBin({ PI_HC_BIN: "/custom/hc" }, "/nonexistent")).toBe("/custom/hc");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "hc-backend-home-"));
    dirs.push(home);
    expect(resolveHcBin({}, home)).toBe("hc");
    const local = path.join(home, ".local", "bin", "hc");
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, "", { mode: 0o755 });
    expect(resolveHcBin({}, home)).toBe(local);
  });

  test("launchViaHc aborts the hc command when its signal aborts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-backend-test-"));
    dirs.push(dir);
    const fake = path.join(dir, "hc");
    fs.writeFileSync(fake, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const controller = new AbortController();
    const pending = launchViaHc(fake, REQUEST, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow();
  }, 10_000);

  test("launchViaHc parses the terminal address and its kill runs hc kill", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-backend-test-"));
    dirs.push(dir);
    const log = path.join(dir, "log.txt");
    const fake = path.join(dir, "hc");
    fs.writeFileSync(
      fake,
      `#!/bin/sh\nprintf '%s\\n' "$@" >> "${log}"\nif [ "$1" = "kill" ]; then exit 0; fi\nprintf '{"address":"t9"}\\n'\n`,
      { mode: 0o755 },
    );
    const result = await launchViaHc(fake, REQUEST);
    expect(result.terminal).toBe("t9");
    expect(result.kill).toBeDefined();
    result.kill?.();
    const lines = await waitFor(() => {
      const text = fs.readFileSync(log, "utf8");
      return text.includes("kill") ? text.split("\n").filter(Boolean) : null;
    });
    expect(lines.slice(0, SETUP_LINES)).toEqual(hcRunArgs(REQUEST));
    expect(lines.slice(SETUP_LINES)).toEqual(["kill", "t9"]);
  }, 10_000);

  test("launchViaHc rejects with hc's error output", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-backend-test-"));
    dirs.push(dir);
    const fake = path.join(dir, "hc");
    fs.writeFileSync(fake, "#!/bin/sh\necho boom >&2\nexit 1\n", { mode: 0o755 });
    await expect(launchViaHc(fake, REQUEST)).rejects.toThrow(/hc run failed: [\s\S]*boom/);
  });

  test("non-JSON hc output resolves without a terminal address or kill", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-backend-test-"));
    dirs.push(dir);
    const fake = path.join(dir, "hc");
    fs.writeFileSync(fake, "#!/bin/sh\necho not-json\n", { mode: 0o755 });
    const result = await launchViaHc(fake, REQUEST);
    expect(result.terminal).toBeUndefined();
    expect(result.kill).toBeUndefined();
  });
});

async function waitFor<T>(check: () => T | null, ms = 5000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > ms) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

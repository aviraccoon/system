import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxLogWatcher } from "./log-watch";
import { nestable } from "./test-util";
import { boundaryProbeScript, profileParams, SANDBOX_EXEC, sandboxArgs } from "./wrap";

const PROFILE = join(import.meta.dir, "profile.sbpl");

function runs(profilePath: string, params: string[], script: string): boolean {
  try {
    execFileSync(SANDBOX_EXEC, sandboxArgs(profilePath, params, script), { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function deniedOutput(script: string): string {
  try {
    execFileSync(SANDBOX_EXEC, sandboxArgs(PROFILE, PARAMS, script), { stdio: ["ignore", "pipe", "pipe"] });
    return "";
  } catch (err) {
    return (err as { stderr?: Buffer }).stderr?.toString() ?? "";
  }
}

function profileOutput(script: string): string {
  try {
    return execFileSync(SANDBOX_EXEC, sandboxArgs(PROFILE, PARAMS, script), {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const failed = err as { stdout?: string; stderr?: string };
    return `${failed.stdout ?? ""}${failed.stderr ?? ""}`;
  }
}

const HOME = (() => {
  try {
    return realpathSync(homedir());
  } catch {
    return homedir();
  }
})();

const PARAMS = profileParams({ home: HOME }, "probe-tag");

describe.skipIf(!nestable())("profile.sbpl", () => {
  it("holds against the profile the extension loads", () => {
    expect(runs(PROFILE, PARAMS, boundaryProbeScript())).toBe(true);
  });

  it("is rejected by the probe once it stops confining", () => {
    // The probe has to discriminate. If it only proved the profile parsed, a
    // silently weakened profile would register and the gate would auto-allow a
    // shell that merely looks confined.
    const dir = mkdtempSync(join(tmpdir(), "sandbox-open-"));
    const allowAll = join(dir, "allow-all.sbpl");
    writeFileSync(allowAll, "(version 1)\n(allow default)\n");
    expect(runs(allowAll, PARAMS, boundaryProbeScript())).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("tags kernel violations for the invocation's log watcher", async () => {
    const watcher = new SandboxLogWatcher({ graceMs: 250 });
    try {
      watcher.start();
      expect(await watcher.ensureReady()).toBe(true);
      const call = watcher.begin();
      const params = profileParams({ home: HOME }, call.tag);
      execFileSync(
        SANDBOX_EXEC,
        sandboxArgs(PROFILE, params, "/usr/bin/nc -z -G 1 127.0.0.1 1 >/dev/null 2>&1 || true"),
        { stdio: "ignore" },
      );
      const violations = await watcher.finish(call);
      expect(violations.some((v) => v.operation === "network-outbound" && v.tag === call.tag)).toBe(true);
    } finally {
      watcher.stop();
    }
  }, 10_000);

  it("refuses a write outside scratch, leaving nothing behind", () => {
    const script = `if touch "$HOME/.pi-sandbox-probe" 2>/dev/null; then rm -f "$HOME/.pi-sandbox-probe"; exit 0; fi; exit 1`;
    expect(runs(PROFILE, PARAMS, script)).toBe(false);
    expect(existsSync(join(HOME, ".pi-sandbox-probe"))).toBe(false);
  });

  it("allows a scratch write", () => {
    expect(runs(PROFILE, PARAMS, `f=$(mktemp) && rm -f "$f"`)).toBe(true);
  });

  it("keeps metadata of a secret-named file readable while denying its content and xattrs", () => {
    const dir = mkdtempSync(join(tmpdir(), "sandbox-bash-secret-"));
    const secrets = join(dir, "secrets");
    const file = join(secrets, "synthetic.yaml");
    try {
      mkdirSync(secrets);
      writeFileSync(file, "synthetic: true\n");
      execFileSync("xattr", ["-w", "com.example.test", "value", file]);
      expect(runs(PROFILE, PARAMS, `stat "${file}" >/dev/null 2>&1`)).toBe(true);
      expect(deniedOutput(`cat "${file}"`)).toContain("not permitted");
      // /bin/ls -l@ reads xattr sizes through file-read-xattr; denial shows -1.
      expect(profileOutput(`/bin/ls -l@ "${file}"`)).toMatch(/com\.example\.test\s+-1/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not break git status on a tracked secret-named file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sandbox-bash-git-"));
    const secrets = join(dir, "secrets");
    const file = join(secrets, "synthetic.yaml");
    try {
      mkdirSync(secrets);
      writeFileSync(file, "synthetic: true\n");
      // An old mtime before staging keeps git from hashing the denied content.
      const past = new Date(2020, 0, 1);
      utimesSync(file, past, past);
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["add", "secrets/synthetic.yaml"], { cwd: dir });
      const output = profileOutput(`cd "${dir}" && GIT_OPTIONAL_LOCKS=0 git status --porcelain 2>&1`);
      expect(output).toBe("A  secrets/synthetic.yaml\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not log a violation for the trace-helper write", async () => {
    const watcher = new SandboxLogWatcher({ graceMs: 250 });
    try {
      watcher.start();
      expect(await watcher.ensureReady()).toBe(true);
      const call = watcher.begin();
      const params = profileParams({ home: HOME }, call.tag);
      const script = "/bin/echo ok >/dev/null; /usr/bin/nc -z -G 1 127.0.0.1 1 >/dev/null 2>&1 || true";
      execFileSync(SANDBOX_EXEC, sandboxArgs(PROFILE, params, script), { stdio: "ignore" });
      const violations = await watcher.finish(call);
      expect(violations.some((violation) => violation.operation === "network-outbound")).toBe(true);
      expect(violations.some((violation) => violation.target === "/dev/dtracehelper")).toBe(false);
    } finally {
      watcher.stop();
    }
  }, 10_000);

  it("refuses a credential read", () => {
    for (const path of [".ssh", ".aws", ".gnupg", ".config/sops", ".config/gcloud"]) {
      if (!existsSync(join(HOME, path))) continue;
      expect(runs(PROFILE, PARAMS, `ls "$HOME/${path}" >/dev/null 2>&1`)).toBe(false);
    }
  });

  it("closes a dotfile that no rule names", () => {
    if (!existsSync(join(HOME, ".zsh_history"))) return;
    expect(runs(PROFILE, PARAMS, `cat "$HOME/.zsh_history" >/dev/null 2>&1`)).toBe(false);
  });

  it("lets node's realpath walk resolve the reopened subtrees' ancestor segments", () => {
    // Metadata only: node stats each segment on the way to a script entry.
    for (const segment of [".local", ".local/share", ".local/state", ".config", ".cache"]) {
      if (!existsSync(join(HOME, segment))) continue;
      expect(runs(PROFILE, PARAMS, `[ -d "$HOME/${segment}" ]`)).toBe(true);
    }
  });

  it("denies metadata of an entry in an unreopened .local subtree", () => {
    // Created by the test: the denial fires on an existing vnode — a missing
    // leaf yields ENOENT under a correct profile too, so an absent fixture
    // would make a correct profile fail and a broken one pass. Deliberately
    // not secret-shaped: a filename deny would confound the assertion.
    const parent = join(HOME, ".local/share");
    const parentWasMissing = !existsSync(parent);
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, "sandbox-bash-test-"));
    try {
      expect(deniedOutput(`stat "${dir}"`)).toContain("not permitted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (parentWasMissing) rmSync(parent, { recursive: true, force: true });
    }
  });
});

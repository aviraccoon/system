import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BASH_SANDBOX_ENV, isConfinedBash, SANDBOX_COMMAND_ENV } from "../shared/sandbox";
import { shellQuote } from "../shared/shell-quote";
import { CONFINED_TOOL, READONLY_TOOL } from "../shared/shell-tools";
import {
  formatReadonlyCall,
  isNetworkViolation,
  parseViolationLine,
  profileParams,
  SANDBOX_EXEC,
  type SandboxCall,
  type SandboxViolation,
  sandboxCommand,
  sandboxDenialHint,
  sandboxMode,
  unrestrictedEscape,
} from "./wrap";

const PATHS = { home: "/Users/foo" };
const TAG = "call-1";
const PROFILE = join(import.meta.dir, "profile.sbpl");

describe("profileParams", () => {
  const params = profileParams(PATHS, TAG);

  it("tags every invocation with the log tag", () => {
    expect(params).toContain(`SANDBOX_LOG_TAG=${TAG}`);
  });

  it("names the credential stores the profile denies", () => {
    for (const expected of [
      "HOME_SSH=/Users/foo/.ssh",
      "HOME_GPG=/Users/foo/.gnupg",
      "HOME_AWS=/Users/foo/.aws",
      "HOME_GH=/Users/foo/.config/gh",
      "HOME_DOCKER=/Users/foo/.docker",
      "HOME_OP=/Users/foo/.config/op",
      "HOME_SOPS=/Users/foo/.config/sops",
      "HOME_GCLOUD=/Users/foo/.config/gcloud",
      "HOME_KUBE=/Users/foo/.kube",
      "HOME_KEYCHAINS=/Users/foo/Library/Keychains",
    ]) {
      expect(params).toContain(expected);
    }
  });

  it("closes every dot-entry under home, reopening only what tools need", () => {
    // The deny list can never be complete, so the class is closed instead.
    expect(params).toContain("HOME_DOTFILES=^/Users/foo/\\.[^/]*");
    for (const reopened of [
      "HOME_CONFIG_GIT=/Users/foo/.config/git",
      "HOME_CONFIG_MISE=/Users/foo/.config/mise",
      "HOME_LOCAL_BIN=/Users/foo/.local/bin",
      "HOME_LOCAL_SHARE_MISE=/Users/foo/.local/share/mise",
      "HOME_LOCAL_STATE_MISE=/Users/foo/.local/state/mise",
      "HOME_CACHE_MISE=/Users/foo/.cache/mise",
      "HOME_ZSHRC=/Users/foo/.zshrc",
    ]) {
      expect(params).toContain(reopened);
    }
  });

  it("escapes regex metacharacters in the home path", () => {
    expect(profileParams({ home: "/Users/a.b+c" }, TAG)).toContain("HOME_DOTFILES=^/Users/a\\.b\\+c/\\.[^/]*");
  });

  it("keeps the scratch roots fixed and in resolved form", () => {
    // Fixed rather than taken from $TMPDIR: a TMPDIR under $HOME would otherwise
    // make $HOME a write zone. seatbelt matches vnodes, so /private/... is required.
    expect(params).toContain("SCRATCH_VAR_FOLDERS=/private/var/folders");
    expect(params).toContain("SCRATCH_TMP=/private/tmp");
  });
});

describe("params and profile agree", () => {
  // A `-D NAME=value` the profile never reads is dead weight; a `(param "NAME")`
  // the wrapper never passes makes every confined call fail at runtime with
  // "unsupported syntax: kleene star", naming neither the param nor the profile.
  const profile = readFileSync(PROFILE, "utf8");

  it("declares no param the profile ignores", () => {
    for (const param of profileParams(PATHS, TAG)) {
      const name = param.slice(0, param.indexOf("="));
      expect(profile).toContain(`(param "${name}")`);
    }
  });

  it("passes every param the profile asks for", () => {
    const declared = new Set(profileParams(PATHS, TAG).map((p) => p.slice(0, p.indexOf("="))));
    for (const [, name] of profile.matchAll(/\(param "([A-Z_]+)"\)/g)) {
      expect(declared).toContain(name);
    }
  });

  it("tags every deny rule with the invocation tag", () => {
    const denies = profile.match(/\(deny /g)?.length ?? 0;
    const tags = profile.match(/\(with message \(param "SANDBOX_LOG_TAG"\)\)/g)?.length ?? 0;
    expect(denies).toBeGreaterThan(0);
    expect(tags).toBe(denies);
  });
});

describe("sandboxCommand", () => {
  it("hands the command to the sandboxed shell indirectly", () => {
    // The wrapper must not contain the agent's command at all: the shell reads
    // it from the environment, so no quoting in it can escape the wrapper.
    const cmd = sandboxCommand("/repo/profile.sbpl", []);
    expect(cmd).toBe(`${SANDBOX_EXEC} -f '/repo/profile.sbpl' /bin/sh -c "$${SANDBOX_COMMAND_ENV}"`);
  });

  it("passes every param through -D, quoted", () => {
    const cmd = sandboxCommand("/repo/profile.sbpl", ["A=1", "B=/has space"]);
    expect(cmd).toContain("-D 'A=1'");
    expect(cmd).toContain("-D 'B=/has space'");
  });

  it("quotes a profile path containing a quote", () => {
    expect(sandboxCommand("/it's/profile.sbpl", [])).toContain("-f '/it'\\''s/profile.sbpl'");
  });
});

describe("sandboxMode", () => {
  const base = { platform: "darwin", subagent: "1", hasSandboxExec: true, hasProfile: true };

  it("replaces bash in a spawned subagent", () => {
    expect(sandboxMode(base)).toBe("override");
  });

  it("adds a second tool in the main session", () => {
    // Pi auto-discovers every extension in the extensions directory, so this file
    // loads in the main session too. Replacing `bash` there would take the user's
    // own shell read-only; a separate tool leaves the unrestricted one alone.
    expect(sandboxMode({ ...base, subagent: undefined })).toBe("extra");
    expect(sandboxMode({ ...base, subagent: "" })).toBe("extra");
  });

  it("registers nothing off macOS or without the sandbox pieces", () => {
    expect(sandboxMode({ ...base, platform: "linux" })).toBeNull();
    expect(sandboxMode({ ...base, hasSandboxExec: false })).toBeNull();
    expect(sandboxMode({ ...base, hasProfile: false })).toBeNull();
  });
});

describe("unrestrictedEscape", () => {
  it("points at bash only in the main session when bash is active", () => {
    expect(unrestrictedEscape("extra", ["bash", "bash_readonly"])).toBe("bash");
  });

  it("stays quiet when bash is turned off or confined", () => {
    expect(unrestrictedEscape("extra", ["bash_readonly"])).toBeUndefined();
    expect(unrestrictedEscape("override", ["bash"])).toBeUndefined();
    expect(unrestrictedEscape(null, ["bash"])).toBeUndefined();
  });
});

describe("shellQuote", () => {
  it("closes and reopens around a single quote", () => {
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
  });
});

describe("parseViolationLine", () => {
  const line = (eventMessage: string) => JSON.stringify({ eventMessage });

  it("parses a tagged kernel denial line", () => {
    const parsed = parseViolationLine(line("Sandbox: curl(4242) deny(1) network-outbound remote:*:443\ncall-1"));
    expect(parsed).toEqual({
      processName: "curl",
      pid: 4242,
      operation: "network-outbound",
      target: "remote:*:443",
      tag: "call-1",
    });
  });

  it("keeps spaces in a target path and tolerates a duplicate-report prefix", () => {
    expect(
      parseViolationLine(
        line("3 duplicate reports for Sandbox: tool(7) deny(1) file-write-create /tmp/example dir/file\ncall-2"),
      ),
    ).toEqual({
      processName: "tool",
      pid: 7,
      operation: "file-write-create",
      target: "/tmp/example dir/file",
      tag: "call-2",
    });
  });

  it("parses a capability with no target argument", () => {
    expect(parseViolationLine(line("Sandbox: tool(9) deny(1) network-outbound\ncall-3"))).toEqual({
      processName: "tool",
      pid: 9,
      operation: "network-outbound",
      target: "",
      tag: "call-3",
    });
  });

  it("returns null for lines that are not a tagged sandbox violation", () => {
    expect(parseViolationLine("Filtering the log data using x")).toBeNull();
    expect(parseViolationLine("{not json")).toBeNull();
    expect(parseViolationLine(JSON.stringify({ eventMessage: 42 }))).toBeNull();
    expect(parseViolationLine(line("Sandbox: curl(1) deny(1) network-outbound remote:*:443"))).toBeNull();
    expect(parseViolationLine(line("Sandbox: curl(1) deny(1) network-outbound remote:*:443\n"))).toBeNull();
    expect(parseViolationLine(line("unrelated log line\ncall-1"))).toBeNull();
  });
});

describe("isNetworkViolation", () => {
  it("matches only network-outbound operations", () => {
    expect(
      isNetworkViolation({ processName: "tool", pid: 1, operation: "network-outbound", target: "", tag: "t" }),
    ).toBe(true);
    expect(
      isNetworkViolation({ processName: "tool", pid: 1, operation: "file-write-create", target: "/tmp/x", tag: "t" }),
    ).toBe(false);
  });
});

describe("sandboxDenialHint", () => {
  const call = (output: string, failed = true, shell?: string, extra: Partial<SandboxCall> = {}): SandboxCall => ({
    output,
    failed,
    escape: shell,
    ...extra,
  });
  const violation = (over: Partial<SandboxViolation> = {}): SandboxViolation => ({
    processName: "tool",
    pid: 42,
    operation: "network-outbound",
    target: "/private/var/run/mDNSResponder",
    tag: "call-1",
    ...over,
  });

  it("names the sandbox when a failed call comes back with an errno", () => {
    const hint = sandboxDenialHint(call("cat: /Users/foo/.pi/agent/roles.json: Operation not permitted", true, "bash"));
    expect(hint).toContain("read-only sandbox");
    expect(hint).toContain("`bash`");
  });

  it("catches the cd form, where the shell reports the refusal as ENOTDIR", () => {
    expect(
      sandboxDenialHint(call("/bin/sh: line 0: cd: /Users/foo/.pi/agent: Not a directory", true, "bash")),
    ).toContain("read-only sandbox");
  });

  it("does not point a subagent at bash, which is the shell that just failed", () => {
    const hint = sandboxDenialHint(call("cat: /Users/foo/.pi/agent/roles.json: Operation not permitted"));
    expect(hint).not.toContain("`bash`");
    expect(hint).toContain("report the path");
  });

  it("stays quiet when the call succeeded, however its output reads", () => {
    // A search for the phrase prints it while exiting 0; the call was not refused.
    expect(sandboxDenialHint(call("src/a.ts:3: Permission denied", false, "bash"))).toBeNull();
  });

  it("stays quiet on a failure with no refusal in the output", () => {
    expect(sandboxDenialHint(call("src/a.ts:3:1 - error TS2304: Cannot find name 'foo'"))).toBeNull();
    expect(sandboxDenialHint(call("ls: /Users/foo/nope-not-here: No such file or directory"))).toBeNull();
  });

  it("names a recorded network denial even when the pipeline exited 0", () => {
    const hint = sandboxDenialHint(
      call("curl: (6) Could not resolve host: api.example.com", false, "bash", {
        activeTools: ["bash", "web_search", "web_fetch"],
        violations: [violation()],
      }),
    );
    expect(hint).toContain("[read-only sandbox] this shell has no network access");
    expect(hint).toContain("a DNS lookup (network-outbound /private/var/run/mDNSResponder)");
    expect(hint).toContain("`bash`, `web_search`, or `web_fetch` for network access");
    expect(hint).not.toContain("may be the sandbox rather than the filesystem");
  });

  it("describes outbound, local-socket, and unknown network targets", () => {
    const outbound = sandboxDenialHint(
      call("", false, "bash", { violations: [violation({ target: "remote:*:443" })] }),
    );
    expect(outbound).toContain("an outbound connection (network-outbound remote:*:443)");
    const local = sandboxDenialHint(
      call("", false, "bash", { violations: [violation({ target: "/tmp/example.sock" })] }),
    );
    expect(local).toContain("a local socket (network-outbound /tmp/example.sock)");
    const unknown = sandboxDenialHint(call("", false, "bash", { violations: [violation({ target: "" })] }));
    expect(unknown).toContain("a blocked network operation (network-outbound)");
  });

  it("points only at active network tools", () => {
    const searchOnly = sandboxDenialHint(
      call("", false, "bash", { activeTools: ["bash", "web_search"], violations: [violation()] }),
    );
    expect(searchOnly).toContain("`bash` or `web_search`");
    expect(searchOnly).not.toContain("web_fetch");

    const bashOnly = sandboxDenialHint(call("", false, "bash", { activeTools: ["bash"], violations: [violation()] }));
    expect(bashOnly).toContain("Use `bash` for network access.");
    expect(bashOnly).not.toContain("web_");

    const webWithoutShell = sandboxDenialHint(
      call("", false, undefined, { activeTools: ["web_search", "web_fetch"], violations: [violation()] }),
    );
    expect(webWithoutShell).toContain("No shell in this process can reach the network");
    expect(webWithoutShell).toContain("`web_search` or `web_fetch`");
    expect(webWithoutShell).not.toContain("`bash`");

    const noNetworkTool = sandboxDenialHint(
      call("", false, undefined, { activeTools: ["read"], violations: [violation()] }),
    );
    expect(noNetworkTool).toContain("No shell in this process can reach the network; report the need");
    expect(noNetworkTool).not.toContain("`bash`");
    expect(noNetworkTool).not.toContain("web_");
  });

  it("uses a network violation in preference to the errno fallback", () => {
    const hint = sandboxDenialHint(
      call("ssh: connect to host example.test port 22: Operation not permitted", true, "bash", {
        activeTools: ["bash"],
        violations: [violation({ target: "remote:*:22" })],
      }),
    );
    expect(hint).toContain("this shell has no network access");
    expect(hint).not.toContain("may be the sandbox rather than the filesystem");
  });

  it("ignores non-network violations and keeps the filesystem fallback", () => {
    const noise = violation({ operation: "file-write-data", target: "/dev/dtracehelper" });
    expect(sandboxDenialHint(call("", false, "bash", { violations: [noise] }))).toBeNull();
    expect(
      sandboxDenialHint(
        call("cat: /Users/foo/.pi/agent/roles.json: Operation not permitted", true, "bash", { violations: [noise] }),
      ),
    ).toContain("may be the sandbox rather than the filesystem");
  });
});

describe("formatReadonlyCall", () => {
  const plain = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

  it("names the tool so it is distinguishable from bash", () => {
    // The built-in shell renderer prints `$ <command>`, the same prompt `bash`
    // shows, which made the two tools identical in the TUI.
    expect(formatReadonlyCall({ command: "git log" }, plain)).toBe(`${READONLY_TOOL} git log`);
  });

  it("keeps the timeout suffix the built-in renderer shows", () => {
    expect(formatReadonlyCall({ command: "rg x", timeout: 30 }, plain)).toBe(`${READONLY_TOOL} rg x (timeout 30s)`);
  });

  it("falls back like the built-in does for missing and invalid args", () => {
    expect(formatReadonlyCall({}, plain)).toBe(`${READONLY_TOOL} ...`);
    expect(formatReadonlyCall({ command: "" }, plain)).toBe(`${READONLY_TOOL} ...`);
    expect(formatReadonlyCall({ command: 42 }, plain)).toBe(`${READONLY_TOOL} [invalid arg]`);
    expect(formatReadonlyCall(null, plain)).toBe(`${READONLY_TOOL} ...`);
  });
});

describe("isConfinedBash", () => {
  it("matches only the tool the marker names", () => {
    process.env[BASH_SANDBOX_ENV] = READONLY_TOOL;
    expect(isConfinedBash(READONLY_TOOL)).toBe(true);
    expect(isConfinedBash("bash")).toBe(false);

    process.env[BASH_SANDBOX_ENV] = CONFINED_TOOL;
    expect(isConfinedBash("bash")).toBe(true);
    expect(isConfinedBash(READONLY_TOOL)).toBe(false);

    delete process.env[BASH_SANDBOX_ENV];
    expect(isConfinedBash("bash")).toBe(false);
    expect(isConfinedBash("")).toBe(false);
  });
});

# sandbox-bash

Runs `bash` for a delegated agent under a macOS Seatbelt profile: read almost
anything, write only to scratch space, no network.

Opt in per agent by naming it in frontmatter:

```yaml
tools: read,grep,find,ls,bash
extensions: sandbox-bash
```

## What the profile allows

| | |
|---|---|
| reads | everything except dot-entries under `$HOME` and the credential paths `profile.sbpl` denies |
| writes | temp space (`/tmp`, `$TMPDIR`), `/dev/{null,stdout,stderr,tty}`, and `/dev/dtracehelper` (data writes only) |
| network | none |
| exec | allowed — confinement is about what a process can touch, not what it can run |

Reads outside `$HOME` are open. Inside `$HOME` every dot-entry is denied, with a few
paths reopened for tools that treat a missing config file as fatal (git, mise, shell
startup files) plus `~/.local/bin`, which is on PATH. Metadata reads of the segments
between `$HOME` and those subtrees are allowed too (`~/.local`, `~/.local/share`,
`~/.local/state`, `~/.config`, `~/.cache`): node resolves a script's real path by
lstat-ing each ancestor. Literals, not a subtree allow: the class deny stays in
force for every other dot-entry, including names no filename deny matches.
Credential stores inside those paths stay denied, and secret-bearing filenames are
denied anywhere on the filesystem: their content and extended attributes are
closed while metadata stays readable, so `git status` can stat a tracked file.
`profile.sbpl` is the authority for these lists.

Keychain and pasteboard access is denied too, by Mach service name.

Writes go only to scratch space, so dotfiles, `.git/hooks` and `.mcp.json` are not
writable either.

## Behaviour

- **Subagent**, opted in with `extensions: sandbox-bash`: the confined shell replaces
  `bash`, is registered with `executionMode: "sequential"` so a message containing it runs its
  tool calls one at a time in source order, and the gate stops confirming it.
- **Codemode**: tool calls made inside a codemode script are not covered.
- **Main session**: a second tool, `bash_readonly`, with the unrestricted `bash` left
  in place. Nothing to configure.
- **Local daemons**: no unix socket on this machine is reachable, so any client that
  talks to a daemon fails. `nix eval --expr` still works (host-side eval); `nix build`,
  `nix flake` and `nix-instantiate` do not, and `tmux ls` fails the same way. Docker
  commands need the unrestricted `bash`.
- **Off macOS, or when the profile fails its boundary probe**: this extension registers
  nothing, and the gate keeps confirming `bash`.
- **Which commands run is not restricted** — only what they can touch.
- **A refusal names itself**: when a failed command reports a denied lookup, or
  the kernel log records a blocked network operation, the result carries a
  `[read-only sandbox]` line saying the sandbox may be the cause or naming the
  blocked operation. The
  profile tags every deny rule with the invocation's log tag, and a `log stream`
  watcher in the host process attributes kernel violations to the call, so a
  network block still reaches the agent when a pipeline hides the failing client's
  exit status. The hint names only active alternatives (`bash` when an
  unrestricted one exists, `web_search`/`web_fetch` when enabled), and falls back
  to the errno pattern when the watcher is unavailable.

## Files

| File | Purpose |
|------|---------|
| `index.ts` | Activation, boundary probe, tool registration |
| `index.test.ts` | Session wiring tests for the tool result hint |
| `sequential.test.ts` | Session pin that patch and bash in one message run in order |
| `log-watch.ts` | Kernel sandbox-violation log watcher and per-call tag routing |
| `log-watch.test.ts` | Tests for the watcher |
| `profile.test.ts` | Tests for the Seatbelt profile |
| `test-util.ts` | Shared test probe for nested sandbox availability |
| `wrap.ts` | Pure: `-D` params, shell quoting, violation parsing, hint text, the wrapper command |
| `profile.sbpl` | The Seatbelt profile |
| `wrap.test.ts` | Tests for the wrapper |

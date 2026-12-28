# AGENTS.md

Nix flake for macOS (nix-darwin) and NixOS system configuration.

## Quick Reference

```bash
mise nix-switch       # Format, build, and apply (or: nix-switch from anywhere)
mise fast-switch      # Build/apply without formatting
mise nix-diff         # Preview changes before applying
mise fmt              # Format .nix files
mise check            # fmt-check + biome-check + deps-check + tree-check, the one-shot gate
mise repl             # REPL with flake outputs
mise cpu              # Check custom packages for upstream updates
```

## Key Paths

| Task | Location |
|------|----------|
| Add nixpkgs packages | `modules/home-manager/packages/` |
| Add Homebrew casks/brews | `modules/darwin/brew.nix` |
| Add custom package | `packages/` (see @docs/custom-packages.md) |
| Add a CLI or script's arguments | `config/shared/cli.ts` (one spec per tool: flags, commands, help, dispatch) |
| Modify shell config | `modules/home-manager/shell.nix` |
| Add git aliases/config | `modules/home-manager/git.nix` |
| macOS system preferences | `modules/darwin/preferences.nix` |
| Machine-specific config | `machines/<hostname>/default.nix` |
| LLM instructions/skills | `config/llm/` |
| Measure a model's speed | `scripts/llm/bench/` |
| Secrets (encrypted) | `secrets/` (see @docs/secrets.md) |
| Windows VM scripts | `config/windows/`, `scripts/win*.sh` |

## @-mentions

@docs/architecture.md - Module structure, flake inputs, directory layout
@docs/custom-packages.md - Creating package derivations
@docs/homebrew-vs-nixpkgs.md - When to use Homebrew vs nixpkgs

## Project Context

- **Task runner**: mise (not make/just). Tasks defined in `mise.toml`.
- **Nix implementation**: Lix (Nix fork), not standard Nix.
- **Secrets**: sops-nix with age encryption. Keys in `.sops.yaml`.
- **Formatter**: nixfmt (official). Run `mise fmt` before committing.

## Guidelines

- Stage new files with `git add` before running nix-switch. Flakes only see git-tracked files. Run `mise run _check-git` to verify.
- Put reusable system config in a module under `modules/` and import it where needed; keep `machines/<hostname>/default.nix` to machine identity and hardware.
- Configure system and desktop settings through Nix modules/options where possible; use GUI state only for what Nix cannot express.
- Run `mise nix-diff` before `mise nix-switch` when testing changes. Shows what would change without applying.
- Use `callPackage` pattern for custom packages. See existing `packages/*.nix` for examples.
- CLIs and scripts declare their arguments in a `config/shared/cli.ts` spec. Do not hand-roll `process.argv` parsing, and do not call `node:util` `parseArgs` directly (existing sites migrate as they are touched).
- macOS app bundles from custom packages need symlinks in `modules/home-manager/default.nix` to appear in `~/Applications`.
- Test format with `mise fmt-check` before proposing changes.
- Nix workarounds carry a check that fails when the workaround may be stale: `throw` at eval naming the entry to delete or update when package attrs can tell, build failure when only the source can. Prefer checking the patched premise (`--replace-fail` on the patched text) over a version guard, which fails at evaluation on bumps the workaround still covers.
- Nix expressions need no test pin: `nix build` (and `mise nix-diff`) is their check. Shell a `.nix` file deploys (inline `writeShellScript` or heredoc, or a `.sh` beside it) gets a check that drives it against throwaway inputs; extract inline shell (`pi-auth.sh` is the shape). Copy the nearest example: a build-time `runCommand` whose output the package or activation installs (`llm-keys.nix` `llm-key-checked`, `pi.nix` `piAuthChecked`), or a `bun test` when the script's only gate is `mise check` (`git-hooks/hooks-gate.test.ts`).
- A commit scope names the component the change is in: the extension, package, module, machine or directory a log reader filters by, or the wider area when the change spans several components or touches a file outside every component. Reuse a scope the log already has when it names that same component.
- When adding Homebrew casks, prefer nixpkgs if the package is available and works well on macOS.
- Never guess hostnames. Run `hostname` or check `machines/` directory for actual machine names.
- Do NOT run `mise nix-switch` or `mise fast-switch` yourself. Use `mise nix-diff` to verify changes build, then tell the user to run the switch. This is their live system - they control when changes are applied.
- When doing Nix upgrades (`mise nix-upgrade` or `nix flake update`), run `mise cpu` to check if custom packages in `packages/` have newer upstream releases. Offer to update any that are outdated. See `scripts/check-pkg-updates.sh` for the registry of tracked packages.
- Windows VM scripts run via `mise wr` (not raw SSH). See docs/windows-vms.md for full reference.

# Fallow

Use Fallow for local TS/JS analysis on this project. Keep it out of project dependencies and CI.

**Install.** If `fallow` is missing, run `mise use --pin --path mise.local.toml --tool-option 'postinstall=fallow setup type-aware setup --yes && fallow similar-code setup --local --yes' aqua:fallow-rs/fallow`. The type-aware companion is version-matched and lives in the user directory; the mise tool `postinstall` fetches it and the similar-code model on install or upgrade (add the `postinstall` option to existing tool entries).

**Config.** Use `fallow.toml`; commit it in personal repos and `.git/info/exclude` it in work repos. Keep type-aware on.

**Usage.** Start read-only. Flags move fast: run `fallow --help` and subcommand `--help` for the installed version instead of trusting remembered flags.

**Findings.** Treat every finding as real, weigh each one instead of following the tool's fix blindly, and avoid ignores: fix with code or tests. For an unused export, decide whether it is an internal helper to unexport or a real seam that needs tests.

**Coverage.** CRAP is estimated from imports unless the repo supplies coverage (Istanbul or V8, not LCOV); measure with the repo's test setup before refactoring for CRAP alone.

**Mutation.** Runs the project's tests against mutants. Side-effect pruning covers only direct sink calls in the same function, not helpers or injected defaults; never pass `--allow-side-effects`. See [mutation safety](https://fallow.tools/docs/analysis/mutation/#safety) and [side-effect rules](https://fallow.tools/docs/reference/mutation/#side-effects).

**Similar code.** `fallow similar-code` is an opt-in local-model semantic clone check; it does not run in `audit`.

Links: [releases](https://github.com/fallow-rs/fallow/releases), [docs](https://fallow.tools/docs/).

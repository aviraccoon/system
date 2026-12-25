# Fallow

Use Fallow for local TS/JS analysis on this project. If `fallow` is missing, install it locally with `mise use --pin --path mise.local.toml aqua:fallow-rs/fallow`; keep it out of project dependencies and CI. Use `fallow.toml` for project config; commit it in personal repos and `.git/info/exclude` it in work repos. Keep type-aware on. It moves fast: run `fallow --help` and subcommand `--help` for the installed version instead of trusting remembered flags. Start read-only. Treat every finding as real but weigh each one instead of following the tool's fix blindly: fix it with code or tests, and avoid ignores; an unused export can mean missing tests rather than dead code.

Links: [releases](https://github.com/fallow-rs/fallow/releases), [docs](https://fallow.tools/docs/).

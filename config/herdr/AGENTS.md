# AGENTS.md

Herdr app mods and layout. Deployment: `modules/home-manager/herdr.nix` (`my.herdr.enable`); see `README.md`.

## Quick Reference

```bash
herdr-app check config/herdr/mods/<name>   # after mod edits
bun test config/herdr                      # tests
mise check                                 # full gate
```

## Guidelines

- Restart Herdr after editing mods or layouts: `~/.config/herdr-app` holds symlinks into this repo, and Herdr only hot-reloads saves made under `~/.config/herdr-app`.
- Herdr writes `gpui-kit.d.ts` into mod folders. Keep it gitignored and excluded in `tsconfig.json`; `jsconfig.json` is committed because Herdr never replaces an existing one, and it controls LSP for the mod's JS.
- Mod runtime is JS only, with no TypeScript imports. Put pure logic in `.js` files with a sibling `.d.ts`; tests live in `config/herdr/tests/` so the root tsconfig and `bun-types` apply.
- Project resolution is owned by `config/llm/pi/extensions/shared/journal-context.ts`. A JS mod that mirrors it changes both and keeps the parity tests passing.
- Herdr replaces shipped layouts and mods on start. Personal layouts copy shipped files; tab-bar additions are separate mods, never forks of shipped mods.
- `fallow.toml` lists mod entry points; `gpui-kit`, `gpui-base`, and `herdr` are Herdr runtime modules in `ignoreDependencies`.

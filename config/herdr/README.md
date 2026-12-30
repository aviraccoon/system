# Herdr

Herdr app mod and personal layout, symlinked into `~/.config/herdr-app` by `modules/home-manager/herdr.nix` (feature `my.herdr.enable`).

- `mods/journal/`: read-only panel following the focused pane's folder. The top half renders the project's `TODO.md` as Markdown, the bottom half lists journal entries newest first, and clicking an entry renders it in place. The header's folder button opens the project's notes directory in the platform file manager. Project resolution uses the worktree stem, then the longest matching `meta.json` `path` target under the notes tree (so a subdirectory of a project keeps its journal), then the folder name; `notesDir` comes from `~/.config/llm/journal.json` (fallback `~/notes/llm`). The mod watches the project folder for changes.
- `mods/journal-toggle/`: button in the tab bar next to Files/Changes that shows or hides the journal column.
- `layouts/junk.json`: personal layout based on Herdr's shipped `main`, with a permanent journal column on the right beside the Files/Changes panel and a tab-bar toggle for it.

Herdr does not select the layout automatically. Switch to it with `herdr-app do layout.switch --name junk` or Herdr's layout menu and key binding.

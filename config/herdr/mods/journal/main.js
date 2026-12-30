// Journal and TODO panel for the Herdr layout: two stacked halves, TODO.md markdown above,
// journal entries below, following the active space's focused pane folder.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { checking, exec, focused, home, notify, panes, readTextFile, spaces, theme, watchFolder, window } from "herdr";
import * as fs from "fs/promises";
import { errorNotice, folderOpener, joinPath, parseNotesDir, projectNotice, showsNotesErrorLine } from "./core.js";
import { JournalStore } from "./store.js";

function paneCwd(all, f) {
  return all.find((p) => p.pane === f?.pane)?.cwd;
}

function focusedCwd(all, f) {
  return paneCwd(all, f) ?? f?.cwd;
}

function tabPaneCwd(all, tab) {
  return all.find((p) => p.terminal && p.tab === tab)?.cwd;
}

function spaceTabs(space) {
  return new Set(space?.tabs?.map((tab) => tab.id) ?? []);
}

function spacePaneCwd(all, space) {
  const tabs = spaceTabs(space);
  return all.find((p) => p.terminal && tabs.has(p.tab))?.cwd;
}

function spaceFolderCwd(space) {
  return space ? space.folder : null;
}

function currentCwd() {
  const all = panes();
  const f = focused();
  const space = spaces().find((s) => s.active);
  const candidates = [focusedCwd(all, f), tabPaneCwd(all, f?.tab), spacePaneCwd(all, space), spaceFolderCwd(space)];
  return candidates.find(Boolean) ?? null;
}

function projectName(dir) {
  return dir ? dir.split("/").pop() || dir : null;
}

function projectNameOf(store) {
  const context = store.context;
  return context ? projectName(context.dir) : null;
}

export default class Journal extends View {
  init(_props, cx) {
    this.store = new JournalStore({
      notes: joinPath(home(), "notes", "llm"),
      homeDir: home(),
      readdir: (dir) => fs.readdir(dir),
      readText: (path) => readTextFile(path),
      watchFolder: (root) => watchFolder(root),
    });
    if (checking()) return;
    cx.spawn(async (cx) => {
      const text = await readTextFile(joinPath(home(), ".config", "llm", "journal.json")).catch(() => null);
      const configured = text === null ? null : parseNotesDir(text);
      if (configured) this.store.notes = configured;
      await this.store.scanNotes();
      cx.notify();
    });
  }

  headerRow(t, title, name, back, reveal) {
    return h_flex()
      .w_full()
      .h(32)
      .flex_none()
      .px(14)
      .gap(8)
      .items_center()
      .when(back, (el) =>
        el.child(
          div()
            .id("journal-back")
            .w(20)
            .cursor_pointer()
            .text_color(t.muted)
            .hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => this.store.closeEntry(cx))
            .child("←"),
        ),
      )
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(title))
      .when(Boolean(name), (el) =>
        el.child(div().max_w(180).min_w(0).truncate().text_size(12.5).text_color(t.dim).child(name)),
      )
      .when(reveal, (el) =>
        el.child(
          div()
            .id("journal-reveal")
            .w(20)
            .h(20)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(4)
            .cursor_pointer()
            .text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .accessibility_label(this.revealLabel())
            .tooltip(this.revealLabel())
            .on_click(() => this.reveal())
            .child(svg("mods/workspace-chrome/folder.svg").size(14)),
        ),
      );
  }

  revealLabel() {
    const platform = window()?.platform;
    if (platform === "macos") return "Show in Finder";
    if (platform === "windows") return "Show in Explorer";
    return "Open in file manager";
  }

  reveal() {
    const dir = this.store.context?.dir;
    if (!dir) return;
    const { command, args } = folderOpener(window()?.platform, dir);
    const failed = (reason) => notify({ title: "Cannot open notes folder", body: String(reason), level: "error" });
    exec(command, args)
      .then((r) => {
        if (r.code !== 0) failed(r.stderr.trim() || `${command} exited ${r.code}`);
      })
      .catch((e) => failed(e));
  }

  root(children) {
    return v_flex()
      .id("journal")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .text_size(13)
      .children(children);
  }

  overview(t, context, name) {
    const children = [
      this.headerRow(t, "Journal", name, false, this.store.exists),
      this.metaBlock(t),
      this.notesErrorLine(t),
    ].filter(Boolean);
    if (!this.store.notesLoaded) return this.root([...children, this.notice(t, "Loading journal…")]);
    if (!this.store.exists) {
      const error = this.store.error ?? this.store.notesError;
      const notice = projectNotice({
        dir: context ? context.dir : null,
        name,
        error,
        loading: this.store.loading,
      });
      return this.root([...children, this.notice(t, notice, Boolean(error))]);
    }
    return this.root([...children, this.todoHalf(t), this.entriesHalf(t)]);
  }

  notesErrorLine(t) {
    const show = showsNotesErrorLine({
      notesLoaded: this.store.notesLoaded,
      exists: this.store.exists,
      error: this.store.error,
      notesError: this.store.notesError,
    });
    if (!show) return null;
    return div().px(14).pb(6).text_size(11.5).text_color(t.blocked).child(errorNotice(this.store.notesError));
  }

  notice(t, text, isError = false) {
    return div().p(14).text_size(12).text_color(isError ? t.blocked : t.dim).child(text);
  }

  metaBlock(t) {
    const { description } = this.store.meta.meta;
    const { problems } = this.store.meta;
    if (!description && problems.length === 0) return null;
    return v_flex()
      .flex_none()
      .px(14)
      .pb(6)
      .gap(3)
      .when(Boolean(description), (el) => el.child(div().text_size(12).text_color(t.muted).child(description)))
      .children(problems.map((p) => div().text_size(11.5).text_color(t.blocked).child(p)));
  }

  sectionLabel(t, text) {
    return h_flex()
      .flex_none()
      .px(14)
      .pt(6)
      .pb(4)
      .items_center()
      .child(div().text_size(11).font_medium().text_color(t.dim).child(text));
  }

  todoHalf(t) {
    const todoText = this.store.todoText;
    const body =
      todoText === null
        ? div().px(14).pb(8).text_size(12).text_color(t.dim).child("No TODO.md")
        : todoText.trim() === ""
          ? div().px(14).pb(8).text_size(12).text_color(t.dim).child("TODO.md is empty")
          : v_flex()
              .id("journal-todo")
              .flex_1()
              .min_h(0)
              .overflow_y_scrollbar()
              .px(14)
              .pb(8)
              .child(TextView.markdown("journal-todo-md", todoText).selectable(true));
    return v_flex().flex_1().min_h(0).child(this.sectionLabel(t, "TODO")).child(body);
  }

  entriesHalf(t) {
    const rows = this.store.entries.map((filename) =>
      h_flex()
        .id(`journal-entry-${filename}`)
        .flex_none()
        .h(24)
        .px(8)
        .rounded(6)
        .items_center()
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.store.openEntry(filename, cx))
        .child(div().min_w(0).truncate().text_size(12).text_color(t.muted).child(filename.replace(/\.md$/, ""))),
    );
    return v_flex()
      .flex_1()
      .min_h(0)
      .border_t(1)
      .border_color(t.border)
      .child(this.sectionLabel(t, "Entries"))
      .child(
        v_flex()
          .id("journal-entries")
          .flex_1()
          .min_h(0)
          .px(6)
          .pb(8)
          .gap(1)
          .overflow_y_scrollbar()
          .when(rows.length === 0, (el) =>
            el.child(div().px(8).py(4).text_size(12).text_color(t.dim).child("No entries yet")),
          )
          .children(rows),
      );
  }

  reader(t, name) {
    const header = this.headerRow(t, this.store.entry, name, true, this.store.exists);
    let body;
    if (this.store.entryError) {
      body = div().p(14).text_size(12).text_color(t.blocked).child(this.store.entryError);
    } else if (this.store.entryText !== null) {
      body = v_flex()
        .id("journal-entry")
        .flex_1()
        .min_h(0)
        .overflow_y_scrollbar()
        .px(14)
        .pb(12)
        .child(TextView.markdown("journal-entry-md", this.store.entryText).selectable(true));
    } else {
      body = div().p(14).text_size(12).text_color(t.dim).child("Loading entry…");
    }
    return this.root([header, body]);
  }

  render(cx) {
    const t = theme();
    if (!checking()) this.store.ensure(currentCwd(), cx);
    const name = projectNameOf(this.store);
    if (this.store.entry) return this.reader(t, name);
    return this.overview(t, this.store.context, name);
  }
}

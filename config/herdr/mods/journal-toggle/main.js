// Journal toggle button for the tab bar: shows or hides the journal column in the junk layout.
import { View, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, run, theme } from "herdr";
import { toggleAction } from "./core.js";

function find(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  return findChild(node.children, id);
}

function findChild(children, id) {
  for (const child of children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class JournalToggle extends View {
  render() {
    /** @type {Record<string, import("gpui-kit").Color>} */
    const t = /** @type {Record<string, import("gpui-kit").Color>} */ (theme());
    const node = find(layout(), "journal");
    if (!node) return h_flex().size_full();
    const on = !node.hidden;
    const action = toggleAction(node.hidden);
    return h_flex()
      .size_full()
      .items_end()
      .justify_end()
      .pr(12)
      .child(
        h_flex()
          .h(35)
          .flex_none()
          .items_center()
          .child(
            h_flex()
              .id("journal-toggle")
              .h(28)
              .px(9)
              .gap(6)
              .flex_none()
              .items_center()
              .rounded(7)
              .accessibility_label("Journal")
              .tooltip("Journal")
              .text_size(12.5)
              .when(on, (el) => el.bg(t.selected))
              .text_color(on ? t.foreground : t.muted)
              .hover((s) => s.bg(t.hover))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click(() => run(action.command, action.args))
              .child(svg("mods/workspace-chrome/file-text.svg").size(14).flex_none())
              .child("Journal"),
          ),
      );
  }
}

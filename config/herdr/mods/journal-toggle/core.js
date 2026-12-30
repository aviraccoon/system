// Pure toggle command selection for the journal toggle mod.

/** @param {boolean | null | undefined} hidden @returns {{ command: "layout.show" | "layout.hide", args: { id: string } }} */
export function toggleAction(hidden) {
  return hidden
    ? { command: "layout.show", args: { id: "journal" } }
    : { command: "layout.hide", args: { id: "journal" } };
}

export function toggleAction(hidden: boolean | null | undefined): {
  command: "layout.show" | "layout.hide";
  args: { id: string };
};

// The projection owns row tops and identities, including the heights of roots.
// A small tree stays in normal flow. For a large one keep a margin of spare
// rows and replenish in small batches, including when a thumb jumps directly
// to an unrelated branch.
const WINDOW_THRESHOLD = 512;
const BATCH = 4;

module.exports = class TreeRowWindow {
  constructor(tree) {
    this.tree = tree;
    this.widths = tree.list.ownerDocument.createElement("div");
    this.widths.className = "tree-view-widths";
    this.widths.setAttribute("aria-hidden", "true");
  }

  static needed(count) {
    return count > WINDOW_THRESHOLD;
  }

  layout() {
    const { list, rowTops, visibleRows } = this.tree;
    list.classList.add("windowed");
    list.style.height = rowTops.at(-1) + "px";
    // Let the browser shape text in the actual theme font, including ligatures,
    // zoom and variable-width glyphs. One zero-height text block per depth
    // provides the intrinsic width even when the longest name is offscreen.
    const groups = new Map();
    for (const entry of visibleRows) {
      let names = groups.get(entry.depth);
      if (!names) groups.set(entry.depth, (names = []));
      const name = entry.directory?.squashedNames?.join("") ?? entry.name;
      names.push(name.replace(/[\t\r\n ]+/g, " "));
    }
    let block = this.widths.firstElementChild;
    for (const [depth, names] of groups) {
      if (!block) {
        block = list.ownerDocument.createElement("div");
        this.widths.appendChild(block);
      }
      if (block.style.getPropertyValue("--tree-view-depth") !== String(depth))
        block.style.setProperty("--tree-view-depth", depth);
      block.classList.toggle("tree-view-root-width", depth === 0);
      const text = names.join("\n");
      if (block.textContent !== text) block.textContent = text;
      block = block.nextElementSibling;
    }
    while (block) {
      const next = block.nextElementSibling;
      block.remove();
      block = next;
    }
    if (!this.widths.parentNode) list.prepend(this.widths);
  }

  range(top, force = false) {
    const { scrollportHeight, regularRowHeight, rowTops, visibleRows } = this.tree;
    const count = visibleRows.length;
    const height = scrollportHeight || 600;
    const bottom = top + height;
    if (
      !force &&
      (this.start === 0 || rowTops[this.start] <= top - regularRowHeight * BATCH) &&
      (this.end === count || rowTops[this.end] >= bottom + regularRowHeight * BATCH)
    )
      return null;
    const margin = BATCH * 2;
    const first = this.tree.indexAtOffset(top);
    const last = this.tree.indexAtOffset(bottom);
    this.start = Math.max(0, first - margin);
    this.end = Math.min(count, last + 1 + margin);
    return visibleRows.slice(this.start, this.end);
  }

  retain(entry, element) {
    // These interactions outlive the viewport. Never recycle their DOM
    // targets for a different file while a menu or drag is active.
    const tree = this.tree;
    return (
      tree.hoveredRow === element ||
      tree.dragSource === entry ||
      tree.dropTargetRow === element ||
      element.hasAttribute("data-context-menu-hover") ||
      element.contains(element.ownerDocument.activeElement)
    );
  }

  dispose() {
    this.widths.remove();
    this.tree.list.classList.remove("windowed");
    this.tree.list.style.height = "";
  }
};

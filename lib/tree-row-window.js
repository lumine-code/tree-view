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
    let start = Math.max(0, this.tree.indexAtOffset(top) - margin);
    let end = Math.min(count, this.tree.indexAtOffset(bottom) + 1 + margin);
    // Keep an extra batch on the trailing edge for small movements.
    // Short reversals can then reuse the existing rows without evicting and
    // immediately rebuilding their DOM and live icons. Larger jumps reset
    // both margins to the usual size.
    if (!force) {
      if (start > this.start && start - this.start <= margin + BATCH)
        start = Math.max(this.start, start - BATCH);
      if (end < this.end && this.end - end <= margin + BATCH) end = Math.min(this.end, end + BATCH);
    }
    this.start = start;
    this.end = end;
    return visibleRows.slice(start, end);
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

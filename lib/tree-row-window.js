const { pauseIfNeeded } = require("./listing-budget");

function label(entry) {
  return entry.directory?.squashedNames?.join("") ?? entry.name;
}

function widthText(entries, start, end) {
  const names = [];
  for (let i = start; i < end; i++) {
    names.push(label(entries[i]).replace(/[\t\r\n ]+/g, " "));
  }
  return names.join("\n");
}

// The projection owns row tops and identities, including the heights of roots.
// A small tree stays in normal flow. For a large one keep a margin of spare
// rows and replenish in small batches, including when a thumb jumps directly
// to an unrelated branch.
const WINDOW_THRESHOLD = 512;
const BATCH = 4;

// Keep edits in medium-sized sibling lists local. For the widest folders
// increase the run size to keep the number of hidden layout nodes small.
function widthBlockSize(entries) {
  return entries.length <= 2048 ? 128 : 512;
}

module.exports = class TreeRowWindow {
  constructor(tree) {
    this.tree = tree;
    this.widths = tree.list.ownerDocument.createElement("div");
    this.widths.className = "tree-view-widths";
    this.widths.setAttribute("aria-hidden", "true");
    this.widthBlocks = new Map();
    this.pendingBlocks = new Map();
  }

  static needed(count) {
    return count > WINDOW_THRESHOLD;
  }

  // Shape new labels with the same Chromium engine and inherited theme as
  // the final rows. Clip each probe to zero width until publication so a
  // provisional name cannot change the current scrollbar or selection.
  async prepareWidths(entries, isCurrent, onDiscard) {
    const staged = new Map();
    const discard = () => {
      for (const [first, block] of staged) {
        if (this.pendingBlocks.get(first)?.block !== block) continue;
        this.pendingBlocks.delete(first);
        block.remove();
      }
      if (!this.pendingBlocks.size && this.tree.pendingRowWindow === this) {
        this.widths.remove();
        this.tree.pendingRowWindow = null;
      }
    };
    onDiscard(discard);
    const { list } = this.tree;
    if (!this.widths.parentNode) list.prepend(this.widths);
    const size = widthBlockSize(entries);
    for (let start = 0; start < entries.length; start += size) {
      const pause = pauseIfNeeded();
      if (pause) await pause;
      if (!isCurrent() || !this.widths.isConnected) {
        discard();
        return;
      }
      const first = entries[start];
      const block = list.ownerDocument.createElement("div");
      block.style.cssText = "width:0;height:0;overflow:hidden;padding:0";
      block.style.setProperty("--tree-view-depth", first.depth);
      const text = list.ownerDocument.createElement("div");
      text.style.width = "max-content";
      text.textContent = widthText(entries, start, Math.min(start + size, entries.length));
      block.appendChild(text);
      this.widths.appendChild(block);
      staged.set(first, block);
      this.pendingBlocks.set(first, {
        block,
        labels: entries.slice(start, start + size).map(label),
      });
      // Without a layout read the browser defers all shaping until the commit.
      text.getBoundingClientRect();
    }
    return discard;
  }

  layout() {
    const { list, rowTops, visibleRows } = this.tree;
    list.classList.add("windowed");
    list.style.height = rowTops.at(-1) + "px";
    // Let the browser shape text in the actual theme font, including ligatures,
    // zoom and variable-width glyphs. The zero-height blocks provide the
    // intrinsic width even when the longest name is offscreen.
    const groups = new Map();
    for (const entry of visibleRows) {
      // An edit at one root must not force its neighbours' last blocks to
      // be shaped again. Keep short branches grouped by indentation depth.
      const group = entry.parent?.children.length > WINDOW_THRESHOLD ? entry.parent : entry.depth;
      let entries = groups.get(group);
      if (!entries) groups.set(group, (entries = []));
      entries.push(entry);
    }
    // Anchor each block to its first entry. An insertion near the top can
    // then reuse all the later blocks without reshaping their text. Merge
    // small fragments so repeated edits cannot create one node per file.
    const blocks = new Map();
    for (const entries of groups.values()) {
      const depth = entries[0].depth;
      for (let start = 0; start < entries.length;) {
        const first = entries[start];
        const pending = this.pendingBlocks.get(first);
        const block =
          this.widthBlocks.get(first) ?? pending?.block ?? list.ownerDocument.createElement("div");
        blocks.set(first, block);
        if (pending?.block === block) {
          this.pendingBlocks.delete(first);
          block.style.width = "";
          block.style.padding = "";
          // A branch that waited for siblings may have been filtered or
          // reordered in the meantime. Only reuse the exact prepared run.
          const end = start + pending.labels.length;
          if (
            end <= entries.length &&
            block.style.getPropertyValue("--tree-view-depth") === String(depth) &&
            pending.labels.every((name, i) => label(entries[start + i]) === name)
          ) {
            start = end;
            continue;
          }
        }
        const end = this.widthBlockEnd(entries, start);
        const text = widthText(entries, start, end);
        if (block.style.getPropertyValue("--tree-view-depth") !== String(depth))
          block.style.setProperty("--tree-view-depth", depth);
        block.classList.toggle("tree-view-root-width", depth === 0);
        if (block.textContent !== text) (block.firstElementChild ?? block).textContent = text;
        if (!block.parentNode) this.widths.appendChild(block);
        start = end;
      }
    }
    for (const [first, block] of this.widthBlocks) if (!blocks.has(first)) block.remove();
    this.widthBlocks = blocks;
    if (!this.widths.parentNode) list.prepend(this.widths);
  }

  widthBlockEnd(entries, start) {
    // Reuse a nearby boundary when edits shifted it in either direction.
    const size = widthBlockSize(entries);
    const limit = Math.min(start + size * 2, entries.length);
    for (let i = start + size / 2; i < limit; i++) {
      if (this.widthBlocks.has(entries[i]) || this.pendingBlocks.has(entries[i])) return i;
    }
    return Math.min(start + size, entries.length);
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

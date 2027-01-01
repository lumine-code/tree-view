const { pauseIfNeeded } = require("../entries/listing-budget");
const { ListViewport } = require("lumine");

function label(entry) {
  return entry.directory?.squashedNames?.join("") ?? entry.name;
}

function sameLabels(labels, entries, start, end) {
  if (end > entries.length || end - start !== labels.length) return false;
  for (let i = 0; i < labels.length; i++) {
    if (label(entries[start + i]) !== labels[i]) return false;
  }
  return true;
}

function widthText(labels) {
  return labels.map((name) => name.replace(/[\t\r\n ]+/g, " ")).join("\n");
}

// The projection owns row tops and identities, including the heights of roots.
// A small tree stays in normal flow. For a large one keep a margin of spare
// rows and replenish in small batches, including when a thumb jumps directly
// to an unrelated branch.
// Keep a gap between entering and leaving windowed layout. Saving a file
// can repeatedly add and remove a temporary sibling near the boundary.
const WINDOW_THRESHOLD = 256;
const FLOW_THRESHOLD = 128;
const BATCH = 4;
const SCAN_ROWS = 36;

// Shape up to 512 names per layout read, but retain shorter text runs.
// A scattered Git update then reshapes at most one small run per edit.
const WIDTH_BLOCK_SIZE = 128;
const WIDTH_PROBE_SIZE = 512;

module.exports = class TreeRowWindow {
  constructor(tree) {
    this.tree = tree;
    this.widths = tree.list.ownerDocument.createElement("div");
    this.widths.className = "tree-view-widths";
    this.widths.setAttribute("aria-hidden", "true");
    // These clipped text probes only contribute intrinsic width.
    this.widths.setAttribute("data-scrollbar", "none");
    this.widthBlocks = new Map();
    this.pendingBlocks = new Map();
  }

  static needed(count, windowed = false) {
    return count > (windowed ? FLOW_THRESHOLD : WINDOW_THRESHOLD);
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
        this.removeWidthBlock(block);
      }
      if (!this.pendingBlocks.size && this.tree.pendingRowWindow === this) {
        this.widths.remove();
        this.tree.pendingRowWindow = null;
      }
    };
    onDiscard(discard);
    const { list } = this.tree;
    if (!this.widths.parentNode) list.prepend(this.widths);
    // Siblings share one depth and one publication boundary. Append text in
    // small batches but reveal the whole listing with a single style change.
    const depth = entries[0].depth;
    const group = list.ownerDocument.createElement("div");
    group.style.cssText = "width:0;height:0;overflow:hidden;padding:0";
    group.style.setProperty("--tree-view-depth", depth);
    for (let start = 0; start < entries.length; start += WIDTH_PROBE_SIZE) {
      const pause = pauseIfNeeded();
      if (pause) await pause;
      if (!isCurrent() || !this.widths.isConnected || this.tree.dockSuspended) {
        discard();
        return;
      }
      if (!group.parentNode) this.widths.appendChild(group);
      const end = Math.min(start + WIDTH_PROBE_SIZE, entries.length);
      for (let i = start; i < end; i += WIDTH_BLOCK_SIZE) {
        const first = entries[i];
        const block = list.ownerDocument.createElement("div");
        block.style.width = "max-content";
        const labels = entries.slice(i, Math.min(i + WIDTH_BLOCK_SIZE, end)).map(label);
        block.textContent = widthText(labels);
        group.appendChild(block);
        staged.set(first, block);
        this.pendingBlocks.set(first, { block, labels, depth });
      }
      // Without a layout read the browser defers all shaping until the commit.
      group.lastElementChild.getBoundingClientRect();
    }
    return discard;
  }

  removeWidthBlock(block) {
    const group = block.parentNode;
    block.remove();
    if (group && group !== this.widths && !group.childElementCount) group.remove();
  }

  layout() {
    const { list, rowTops, visibleRows } = this.tree;
    list.classList.add("windowed");
    list.style.height = rowTops.at(-1) + "px";
    // Let the browser shape text in the actual theme font, including ligatures,
    // zoom and variable-width glyphs. The zero-height blocks provide the
    // intrinsic width even when the longest name is offscreen.
    const groups = new Map();
    for (let index = 0; index < visibleRows.length; index++) {
      const entry = visibleRows[index];
      // An edit at one root must not force its neighbours' last blocks to
      // be shaped again. Keep short branches grouped by indentation depth.
      const siblings = entry.parent?.children;
      const wide = siblings?.length > WINDOW_THRESHOLD;
      // Reuse a flat listing directly. Filters, reordering and expanded
      // children can break the run, so verify every projected identity.
      if (
        wide &&
        siblings[0] === entry &&
        siblings.every((row, i) => row === visibleRows[index + i])
      ) {
        groups.set(entry.parent, siblings);
        index += siblings.length - 1;
        continue;
      }
      const group = wide ? entry.parent : entry.depth;
      let entries = groups.get(group);
      if (!entries) groups.set(group, (entries = []));
      entries.push(entry);
    }
    // Anchor each block to its first entry. An insertion near the top can
    // then reuse all the later blocks without reshaping their text. Merge
    // small fragments so repeated edits cannot create one node per file.
    const blocks = new Map();
    const groupsToReveal = new Set();
    for (const entries of groups.values()) {
      const depth = entries[0].depth;
      for (let start = 0; start < entries.length;) {
        const first = entries[start];
        const pending = this.pendingBlocks.get(first);
        const previous = this.widthBlocks.get(first) ?? pending;
        if (pending && previous === pending) {
          this.pendingBlocks.delete(first);
          groupsToReveal.add(pending.block.parentNode);
        }
        // Reuse a prepared or retained run only when its labels still match.
        // The source may have been filtered or reordered during preparation.
        const end = this.widthBlockEnd(entries, start);
        if (previous?.depth === depth && sameLabels(previous.labels, entries, start, end)) {
          blocks.set(first, previous);
        } else {
          let block = previous?.block;
          if (block && previous.depth !== depth) {
            this.removeWidthBlock(block);
            block = null;
          }
          if (!block) {
            block = list.ownerDocument.createElement("div");
            block.style.setProperty("--tree-view-depth", depth);
            block.classList.toggle("tree-view-root-width", depth === 0);
            this.widths.appendChild(block);
          }
          const labels = entries.slice(start, end).map(label);
          block.textContent = widthText(labels);
          blocks.set(first, { block, labels, depth });
        }
        start = end;
      }
    }
    // A group may include runs that were hidden while the listing waited.
    // Retire them before their width can affect the live scrollbar.
    if (groupsToReveal.size) {
      for (const [first, { block }] of this.pendingBlocks) {
        if (!groupsToReveal.has(block.parentNode)) continue;
        this.pendingBlocks.delete(first);
        this.removeWidthBlock(block);
      }
      for (const group of groupsToReveal) {
        group.style.width = "";
        group.style.padding = "";
      }
    }
    for (const [first, { block }] of this.widthBlocks) {
      if (!blocks.has(first)) this.removeWidthBlock(block);
    }
    this.widthBlocks = blocks;
    if (!this.widths.parentNode) list.prepend(this.widths);
  }

  replaceEntry(previous, entry) {
    // File names and depth did not change. Transfer the block anchor without
    // reshaping its labels or keeping a retired entry alive.
    const block = this.widthBlocks.get(previous);
    if (!block) return;
    this.widthBlocks.delete(previous);
    this.widthBlocks.set(entry, block);
  }

  widthBlockEnd(entries, start) {
    // Reuse a nearby boundary when edits shifted it in either direction.
    const size = WIDTH_BLOCK_SIZE;
    const next = start + size;
    if (
      next === entries.length ||
      this.widthBlocks.has(entries[next]) ||
      this.pendingBlocks.has(entries[next])
    )
      return next;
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
    // Keep the turning point during a local back-and-forth scan. Track
    // direction even on steps that stay inside the current margins.
    const delta = top - this.lastTop;
    if (force || !Number.isFinite(delta) || Math.abs(delta) > regularRowHeight * BATCH * 3) {
      this.turn = null;
      this.direction = 0;
    } else if (delta) {
      if (this.direction * delta < 0) this.turn = this.lastTop;
      this.direction = Math.sign(delta);
      if (this.turn != null && Math.abs(top - this.turn) > regularRowHeight * SCAN_ROWS)
        this.turn = null;
    }
    this.lastTop = top;
    const { margin, reserve } = ListViewport.scrollMargins(
      this.tree.scroller,
      height,
      regularRowHeight,
      BATCH * 2,
    );
    const ahead = regularRowHeight * Math.max(BATCH, reserve);
    if (
      !force &&
      (this.start === 0 || rowTops[this.start] <= top - ahead) &&
      (this.end === count || rowTops[this.end] >= bottom + ahead)
    )
      return null;
    let start = Math.max(0, this.tree.indexAtOffset(top) - margin);
    let end = Math.min(count, this.tree.indexAtOffset(bottom) + 1 + margin);
    // Keep existing nodes and live icons across repeated reversals. Cap
    // the union even if successive turns drift through the directory.
    if (this.turn != null) {
      const length = end - start + SCAN_ROWS;
      start = Math.max(end - length, Math.min(this.start, start));
      end = Math.min(start + length, Math.max(this.end, end));
    } else if (!force) {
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
    this.widthBlocks.clear();
    this.tree.list.classList.remove("windowed");
    this.tree.list.style.height = "";
  }
};

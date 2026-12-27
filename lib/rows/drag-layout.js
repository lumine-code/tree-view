const { AnimationFrame } = require("lumine");
const fs = require("../operations/fs-compat");

// The live model keeps consuming directory listings. Only the projection
// (visibleRows and rowTops) stays fixed, so scrolling can still mount rows.
module.exports = class DragLayout {
  constructor(tree, sourceEvent = null) {
    this.tree = tree;
    this.sources = new Set(sourceEvent ? tree.selectedEntries : []);
    this.leaveFrame = new AnimationFrame();
    this.controller = new AbortController();
    this.removedSections = [];
    const window = tree.element.ownerDocument.defaultView;
    const options = { capture: true, signal: this.controller.signal };
    const finish = () => this.finish();
    // A sticky source can leave the document during scrolling. Listen on
    // the source itself too, since its dragend will no longer bubble.
    sourceEvent?.target.addEventListener("dragend", finish, options);
    window.addEventListener("dragend", finish, options);
    window.addEventListener(
      "drop",
      (event) => {
        if (!tree.element.contains(event.target)) finish();
      },
      options,
    );
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") finish();
      },
      options,
    );
    if (sourceEvent) {
      queueMicrotask(() => {
        if (sourceEvent.defaultPrevented) finish();
      });
    }
  }

  leave(event) {
    if (this.sources.size || this.tree.element.contains(event.relatedTarget)) return;
    // Native drags have no local dragend. Crossing a child boundary can
    // produce a null relatedTarget followed immediately by another enter.
    this.leaveFrame.schedule(this.tree.element.ownerDocument.defaultView, () => this.finish());
  }

  retire(entry) {
    this.dirty = true;
    entry.retired = true;
    if (this.sources.has(entry)) this.sourceRetired = true;
    if (this.sourceRetired || this.tree.dropTargetRow?.treeEntry === entry)
      this.tree.setDropTargetRow(null);
    entry.syncViews();
  }

  sourcesAreCurrent() {
    if (this.sourceRetired) return false;
    for (const source of this.sources) {
      if (!DragLayout.isCurrent(source)) return false;
    }
    return true;
  }

  deferRoots(expansionStates, selectionState) {
    this.roots ??= Promise.withResolvers();
    this.roots.args = [expansionStates, selectionState];
    return this.roots.promise;
  }

  finish() {
    const tree = this.tree;
    if (tree.dragLayout !== this) return;
    tree.dragLayout = null;
    this.controller.abort();
    this.leaveFrame.dispose();
    tree.dragSource = null;
    tree.setDropTargetRow(null);
    for (const element of this.removedSections) element.remove();
    if (this.roots) {
      // Unregistered rows no longer belong to a project. Reconcile them
      // before updateRoots snapshots the paths to restore.
      if (this.dirty && !tree.destroyed) tree.reconcileSelection(tree.treeEntries);
      this.roots.resolve(tree.destroyed ? undefined : tree.updateRoots(...this.roots.args));
    } else if (this.dirty && !tree.destroyed) {
      tree.refreshVisibility();
    }
  }

  // Check again at drop, even if the watcher has not delivered its scan yet.
  // Never redirect an old row to a replacement at the same path.
  static isCurrent(entry) {
    if (entry?.retired) return false;
    if (!entry?.item || entry.specialRoot) return true;
    const stat = fs.statSyncNoException(entry.getPath());
    if (!stat || stat.isDirectory() !== (entry.kind === "directory")) return false;
    const stats = entry.item.targetStats ?? entry.item.stats;
    return !stats || fs.sameIdentity(stats, stat);
  }
};

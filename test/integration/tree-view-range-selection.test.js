const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const TreeView = require("../../lib/tree-view");
const TreeEntry = require("../../lib/tree-entry");

describe("TreeView shift-arrow selection", () => {
  // The rows a range has to cope with: two children inside a folder, and a
  // sibling of that folder for the range to cross into.
  function tree() {
    const treeView = Object.create(TreeView.prototype);
    treeView.stickyHeaderMode = "none";
    treeView.selectedEntries = new Set();
    treeView.lastFocusedEntry = null;
    treeView.list = document.createElement("ol");
    treeView.scroller = document.createElement("div");
    treeView.scroller.appendChild(treeView.list);
    treeView.stickyHeaderList = document.createElement("ol");
    // Scrolling needs a measured scroller; every assertion here is about which
    // rows the selection ends up holding.
    treeView.scrollToEntry = () => {};

    const row = (name, kind, parent) => {
      const entryPath = path.join("/root", name);
      const result = new TreeEntry(treeView, {
        item: {
          name,
          path: entryPath,
          status: null,
          isPathEqual: (candidate) => candidate === entryPath,
          contains: () => false,
        },
        kind,
        parent,
        projectRoot: parent == null,
      });
      result.isExpanded = kind === "directory";
      if (parent) parent.children.push(result);
      return result;
    };

    const root = row("root", "directory", null);
    const source = row("source", "directory", root);
    const rows = [root, source, row("a.js", "file", source), row("b.js", "file", source)];
    rows.push(row("readme.md", "file", root));
    rows.forEach((entry, index) => {
      entry.index = index;
      entry.top = index * 24;
      entry.height = 24;
    });
    treeView.visibleRows = rows;
    treeView.roots = [root];
    return treeView;
  }

  const selected = (treeView) => treeView.getSelectedEntries().map((row) => row.name);

  it("grows the range from the row the last plain move landed on", (t) => {
    const treeView = tree();
    const reveal = t.mock.method(lumine.scrollbars, "reveal");
    const source = treeView.visibleRows[1];
    treeView.selectEntry(source);

    treeView.extendSelection(1);
    assert.deepEqual(selected(treeView), ["source", "a.js"]);
    assert.deepEqual(globalThis.callArgs(reveal), [[treeView.scroller]]);
    treeView.extendSelection(1);
    assert.deepEqual(selected(treeView), ["source", "a.js", "b.js"]);
    assert.equal(treeView.lastFocusedEntry, source);
  });

  it("shrinks the range when the direction reverses", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[1]);
    treeView.extendSelection(1);
    treeView.extendSelection(1);

    treeView.extendSelection(-1);
    assert.deepEqual(selected(treeView), ["source", "a.js"]);
    treeView.extendSelection(-1);
    assert.deepEqual(selected(treeView), ["source"]);

    // Past the anchor the range opens up on the other side rather than
    // stopping there.
    treeView.extendSelection(-1);
    assert.deepEqual(selected(treeView), ["root", "source"]);
  });

  it("crosses a folder boundary the way the rows look on screen", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[3]);

    treeView.extendSelection(1);

    assert.deepEqual(selected(treeView), ["b.js", "readme.md"]);
  });

  it("keeps the range as it is at the end of the tree", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[3]);
    treeView.extendSelection(1);

    treeView.extendSelection(1);

    assert.deepEqual(selected(treeView), ["b.js", "readme.md"]);
  });

  it("starts a fresh range after a plain move", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[1]);
    treeView.extendSelection(1);

    treeView.moveDown();
    assert.deepEqual(selected(treeView), ["b.js"]);

    treeView.extendSelection(-1);
    assert.deepEqual(selected(treeView), ["a.js", "b.js"]);
  });

  it("switches the context menu to its multi-select form and back", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[1]);

    treeView.extendSelection(1);
    assert.ok(treeView.list.classList.contains("multi-select"));

    treeView.extendSelection(-1);
    assert.ok(treeView.list.classList.contains("full-menu"));
  });

  it("sweeps from a project root into the rows under it", () => {
    const treeView = tree();
    const [root, source] = treeView.visibleRows;
    // A root has no parent and its children do: the range used to be refused
    // outright, so shift-clicking down from a root selected nothing at all.
    treeView.selectEntry(root);

    treeView.selectContinuousEntries(source);

    assert.deepEqual(selected(treeView), ["root", "source"]);
    assert.equal(treeView.lastFocusedEntry, root);
  });

  it("sweeps back up to the root from a row inside a folder", () => {
    const treeView = tree();
    const [root, , aJs] = treeView.visibleRows;
    treeView.selectEntry(aJs);

    treeView.selectContinuousEntries(root);

    assert.deepEqual(selected(treeView), ["root", "source", "a.js"]);
    assert.equal(treeView.lastFocusedEntry, aJs);
  });

  it("keeps the rest of the selection when the sweep is additive", () => {
    const treeView = tree();
    const rows = treeView.visibleRows;
    treeView.selectEntry(rows.at(-1));
    treeView.selectEntry(rows[1]);
    treeView.selectedEntries.add(rows.at(-1));

    treeView.selectContinuousEntries(rows[0], false);

    assert.deepEqual(selected(treeView), ["root", "source", "readme.md"]);
  });
});

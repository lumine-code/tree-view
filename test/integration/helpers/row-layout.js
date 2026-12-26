const path = require("node:path");
const { AnimationFrame } = require("lumine");
const TreeView = require("../../../lib/tree-view");
const TreeEntry = require("../../../lib/tree-entry");

function item(name) {
  const entryPath = path.join("/root", name);
  return {
    name,
    path: entryPath,
    status: null,
    isPathEqual: (candidate) => candidate === entryPath,
    contains: () => false,
  };
}

function entry(treeView, name, kind, parent = null, options = {}) {
  const result = new TreeEntry(treeView, {
    item: item(name),
    kind,
    parent,
    ...options,
  });
  if (parent) parent.children.push(result);
  result.isExpanded = kind === "directory";
  return result;
}

function layout(treeView, roots, regularHeight = 24, rootHeight = 32) {
  const rows = [];
  const tops = [0];
  const append = (current, depth) => {
    current.depth = depth;
    current.index = rows.length;
    current.top = tops[tops.length - 1];
    current.height = current.projectRoot || current.specialRoot ? rootHeight : regularHeight;
    rows.push(current);
    tops.push(current.top + current.height);
    if (current.kind === "directory" && current.isExpanded && !current.restoringExpansion) {
      for (const child of current.children) append(child, depth + 1);
    }
    current.subtreeEndIndex = rows.length;
  };
  for (const root of roots) append(root, 0);
  treeView.visibleRows = rows;
  treeView.rowTops = tops;
}

function stickyHarness() {
  const treeView = Object.create(TreeView.prototype);
  treeView.element = document.createElement("div");
  treeView.stickyHeaderUpdateFrame = new AnimationFrame();
  treeView.stickyHeaderMode = "directories";
  treeView.stickyHeaderExitBehavior = "slide";
  treeView.scroller = document.createElement("div");
  // The sticky pipeline reads the cached scroll position, never the element,
  // so scrolling the harness means writing here.
  treeView.scrollPosition = { top: 0, left: 0 };
  treeView.list = document.createElement("ol");
  treeView.list.style.width = "300px";
  treeView.selectedEntries = new Set();
  return treeView;
}

module.exports = { item, entry, layout, stickyHarness };

const path = require("node:path");
const { AnimationFrame } = require("lumine");
const TreeView = require("../../../lib/tree-view");
const TreeEntry = require("../../../lib/rows/tree-entry");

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

function stickyHarness(t) {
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
  t.after(() => {
    treeView.stickyHeaderUpdateFrame.cancel();
    if (treeView.stickyHeaderList) treeView.clearStickyHeaderViews();
    if (treeView.rowViews) treeView.destroyRowViews();
  });
  return treeView;
}

function stickyOverlay(t) {
  const treeView = stickyHarness(t);
  treeView.stickyHeaderLayer = document.createElement("div");
  treeView.stickyHeaderList = document.createElement("ol");
  treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
  treeView.stickyHeaderEntries = [];
  return treeView;
}

function twoProjectRoots(t) {
  const treeView = stickyHarness(t);
  const first = entry(treeView, "first", "directory", null, { projectRoot: true });
  entry(treeView, "one.js", "file", first);
  const second = entry(treeView, "second", "directory", null, { projectRoot: true });
  entry(treeView, "two.js", "file", second);
  layout(treeView, [first, second]);
  return { treeView, second };
}

function sourceFolder(t) {
  const treeView = stickyHarness(t);
  const root = entry(treeView, "root", "directory", null, { projectRoot: true });
  const source = entry(treeView, "source", "directory", root);
  return { treeView, root, source };
}

module.exports = {
  item,
  entry,
  layout,
  stickyHarness,
  stickyOverlay,
  twoProjectRoots,
  sourceFolder,
};

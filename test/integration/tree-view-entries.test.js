const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const TreeView = require("../../lib/tree-view");

describe("TreeView.entryForPath", () => {
  function makeEntry(entryPath, { realPath = entryPath, containedPaths = [] } = {}) {
    const entry = document.createElement("li");
    entry.classList.add("entry");
    entry.getPath = () => entryPath;
    entry.isPathEqual = (pathToCompare) =>
      pathToCompare === entryPath || pathToCompare === realPath;
    if (containedPaths.length > 0) {
      entry.directory = { contains: (p) => containedPaths.includes(p) };
    }
    return entry;
  }

  function entryForPath(entries, entryPath) {
    const list = document.createElement("ol");
    for (const entry of entries) list.appendChild(entry);
    return TreeView.prototype.entryForPath.call({ list }, entryPath);
  }

  it("prefers an exact path match over an earlier symlink whose realpath matches", () => {
    const symlink = makeEntry("/root/AGENTS.md", { realPath: "/root/CLAUDE.md" });
    const target = makeEntry("/root/CLAUDE.md");

    assert.equal(entryForPath([symlink, target], "/root/CLAUDE.md"), target);
    assert.equal(entryForPath([symlink, target], "/root/AGENTS.md"), symlink);
  });

  it("resolves a realpath alias when no exact entry exists", () => {
    const symlink = makeEntry("/root/AGENTS.md", { realPath: "/elsewhere/CLAUDE.md" });
    const other = makeEntry("/root/README.md");

    assert.equal(entryForPath([symlink, other], "/elsewhere/CLAUDE.md"), symlink);
  });

  it("falls back to the deepest directory containing the path", () => {
    const shallow = makeEntry("/root", { containedPaths: ["/root/sub/missing.md"] });
    const deep = makeEntry("/root/sub", { containedPaths: ["/root/sub/missing.md"] });

    assert.equal(entryForPath([shallow, deep], "/root/sub/missing.md"), deep);
    assert.equal(entryForPath([shallow], "/nowhere/missing.md"), null);
  });

  it("returns the mounted row for a logical entry", (t) => {
    const logicalEntry = { getPath: () => "/root/file.js" };
    const element = document.createElement("li");
    const treeView = {
      treeEntries: new Set([logicalEntry]),
      treeEntryForPath: t.mock.fn(
        ((value) => () => {
          return value;
        })(logicalEntry),
      ),
      elementForTreeEntry: t.mock.fn(
        ((value) => () => {
          return value;
        })(element),
      ),
    };

    assert.equal(TreeView.prototype.entryForPath.call(treeView, "/root/file.js"), element);
    globalThis.assertCalledWith(treeView.elementForTreeEntry, logicalEntry);
  });
});

describe("TreeView.treeEntryForPath", () => {
  it("filters only path candidates and falls back past an ignored ancestor", (t) => {
    function directory(entryPath) {
      return {
        getPath: () => entryPath,
        isPathEqual: (candidate) => candidate === entryPath,
        contains: (candidate) => candidate.startsWith(`${entryPath}/`),
      };
    }

    const root = directory("/root");
    const ignored = directory("/root/ignored");
    const unrelated = directory("/another-root");
    const entries = new Set([unrelated, root, ignored]);
    const tree = {
      treeEntries: entries,
      projectEntries: entries,
      isEntryFiltered: t.mock.fn((entry) => entry === ignored),
    };

    assert.equal(TreeView.prototype.treeEntryForPath.call(tree, "/root/ignored/file.dat"), root);
    assert.deepEqual(globalThis.callArgs(tree.isEntryFiltered), [[root], [ignored]]);
  });
});

describe("TreeView directory disclosure clicks", () => {
  let previousDoubleClick;

  beforeEach(() => {
    previousDoubleClick = lumine.config.get("tree-view.dirDoubleClick");
    lumine.config.set("tree-view.dirDoubleClick", true);
  });

  afterEach(() => {
    lumine.config.set("tree-view.dirDoubleClick", previousDoubleClick);
  });

  function fixture(t) {
    const entry = {
      kind: "directory",
      getPath: () => "/root/src",
      toggleExpansion: t.mock.fn(),
    };
    const row = document.createElement("li");
    row.classList.add("entry", "directory");
    row.treeEntry = entry;
    const disclosure = document.createElement("span");
    disclosure.classList.add("tree-view-disclosure");
    const name = document.createElement("span");
    name.classList.add("name");
    row.append(disclosure, name);

    const treeView = {
      treeEntryForElement: TreeView.prototype.treeEntryForElement,
      selectEntry: t.mock.fn(),
    };
    return { treeView, entry, disclosure, name };
  }

  function click(treeView, target, detail) {
    TreeView.prototype.entryClicked.call(treeView, {
      target,
      detail,
      altKey: false,
      offsetX: 999,
    });
  }

  it("toggles an explicit disclosure on its first click regardless of coordinates", (t) => {
    const { treeView, entry, disclosure } = fixture(t);

    click(treeView, disclosure, 1);
    click(treeView, disclosure, 2);

    assert.deepEqual(globalThis.callArgs(treeView.selectEntry), [[entry]]);
    assert.deepEqual(globalThis.callArgs(entry.toggleExpansion), [[false]]);
  });

  it("keeps ordinary directory names on double-click behavior", (t) => {
    const { treeView, entry, name } = fixture(t);

    click(treeView, name, 1);
    assert.deepEqual(globalThis.callArgs(treeView.selectEntry), [[entry]]);
    assert.equal(entry.toggleExpansion.mock.callCount(), 0);

    click(treeView, name, 2);
    assert.deepEqual(globalThis.callArgs(entry.toggleExpansion), [[false]]);
  });
});

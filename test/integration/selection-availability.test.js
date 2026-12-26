const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("lumine");
const TreeViewPackage = require("../../lib/tree-view-package");
const TreeView = require("../../lib/tree-view");

describe("Passive tree selection availability", () => {
  it("does not construct a cold tree and retires its facade with activation", async (t) => {
    const main = new TreeViewPackage();
    main.initialize();
    main.activate();
    const service = main.provideTreeViewSelection();
    const ensure = t.mock.method(main, "getTreeViewInstance", () => {
      throw new Error("availability must not ensure a tree");
    });
    const empty = service.getSelectionSnapshot();
    assert.equal(empty.count, 0);
    assert.equal(service.getSelectionSnapshot(), empty);
    assert.equal(ensure.mock.callCount(), 0);
    await main.deactivate();
    assert.equal(service.getSelectionSnapshot(), empty);
  });
  it("publishes immutable selection metadata when selection changes", (t) => {
    const tree = Object.create(TreeView.prototype);
    Object.assign(tree, {
      selectedEntries: new Set(),
      emitter: new Emitter(),
      visibleRows: [],
      stickyHeaderMode: "none",
      selectionGeneration: 0,
    });
    const entry = (value, index, root = false) => ({
      getPath: () => value,
      index,
      kind: "file",
      projectRoot: root,
      syncViews() {},
    });
    const first = entry("/project/a", 0),
      second = entry("/project/b", 1);
    second.kind = "directory";
    tree.visibleRows = [first, second];
    const changes = [];
    tree.onDidChangeSelection((snapshot) => changes.push(snapshot));
    tree.selectEntry(first);
    const snapshot = tree.getSelectionSnapshot();
    assert.deepEqual(snapshot.paths, ["/project/a"]);
    assert.equal(snapshot.primary.path, "/project/a");
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot.entries[0]), true);
    const read = t.mock.method(tree, "getSelectedEntries", () => {
      throw new Error("query must not materialize selection");
    });
    assert.equal(tree.getSelectionSnapshot(), snapshot);
    assert.equal(read.mock.callCount(), 0);
    tree.selectMultipleEntries(second);
    assert.equal(tree.getSelectionSnapshot().count, 2);
    assert.equal(tree.getSelectionSnapshot().directoryCount, 1);
    assert.equal(tree.getSelectionSnapshot().primary.path, "/project/b");
    assert.equal(changes.length, 2);
    tree.emitter.dispose();
  });
});

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const TreeView = require("../../lib/tree-view");
const TreeViewPackage = require("../../lib/tree-view-package");

describe("Tree scrollbar navigation activity", () => {
  it("signals handled boundary navigation without revealing for unrelated text", (t) => {
    const previousPaths = lumine.project.getPaths();
    lumine.project.setPaths([path.resolve(__dirname, "../..")]);
    const tree = new TreeView({});
    try {
      tree.selectEntry(tree.roots[0]);
      const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
      const before = tree.scroller.scrollTop;
      lumine.commands.dispatch(tree.element, "core:move-up");
      assert.equal(tree.selectedEntry(), tree.roots[0]);
      assert.equal(tree.scroller.scrollTop, before);
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          reveal.mock.calls,
          [tree.scroller],
        ),
      );
      reveal.mock.resetCalls();
      tree.element.dispatchEvent(new KeyboardEvent("keydown", { key: "q", bubbles: true }));
      lumine.commands.dispatch(tree.element, "unrelated:unhandled");
      assert.equal(reveal.mock.callCount(), 0);
    } finally {
      tree.destroy();
      lumine.project.setPaths(previousPaths);
    }
  });
});

describe("Tree explicit navigation activity", () => {
  let directory, filePath, tree, provider, previousPaths;

  beforeEach(() => {
    previousPaths = lumine.project.getPaths();
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tree-navigation-")));
    filePath = path.join(directory, "item.txt");
    fs.writeFileSync(filePath, "item");
    lumine.project.setPaths([directory]);
    tree = new TreeView({});
    provider = new TreeViewPackage();
    provider.initialize();
    provider.treeView = tree;
  });

  afterEach(async () => {
    await provider.deactivate();
    lumine.project.setPaths(previousPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), directory);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    )
      throw new Error("Unsafe tree navigation fixture cleanup");
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("signals Enter folder expansion and collapse once without requiring a scroll", async (t) => {
    const root = tree.roots[0];
    root.collapse();
    tree.selectEntry(root);
    const before = tree.scroller.scrollTop;
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});

    await lumine.commands.dispatch(tree.element, "tree-view:open-selected-entry");
    assert.equal(root.isExpanded, true);
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[tree.scroller]],
    );
    assert.equal(tree.scroller.scrollTop, before);
    reveal.mock.resetCalls();
    await lumine.commands.dispatch(tree.element, "tree-view:open-selected-entry");
    assert.equal(root.isExpanded, false);
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[tree.scroller]],
    );
  });

  it("keeps ordinary service reveals quiet and signals an already-visible explicit target", async (t) => {
    const service = provider.provideTreeViewSelection();
    const options = { focus: false, center: false };
    await service.revealPath(filePath, options);
    const before = tree.scroller.scrollTop;
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    await service.revealPath(filePath, options);
    assert.equal(reveal.mock.callCount(), 0);
    await service.revealPath(filePath, { ...options, navigation: true });
    assert.deepEqual(tree.selectedPaths(), [filePath]);
    assert.equal(tree.scroller.scrollTop, before);
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[tree.scroller]],
    );
  });

  it("marks the explicit workspace reveal command without changing the default service intent", async (t) => {
    provider.activate();
    const sourcePathForEventResult = filePath;
    t.mock.method(provider, "sourcePathForEvent", () => sourcePathForEventResult);
    const revealPath = t.mock.method(tree, "revealPath", async () => {});
    await lumine.commands.dispatch(lumine.workspace.getElement(), "tree-view:reveal-active-file");
    assert.deepEqual(
      revealPath.mock.calls.map((call) => call.arguments),
      [[filePath, { show: true, navigation: true }]],
    );
  });
});

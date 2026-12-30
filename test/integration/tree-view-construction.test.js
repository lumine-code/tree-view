const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const useProjectTree = require("./helpers/project-tree");

describe("TreeView construction", () => {
  const createTree = useProjectTree();

  it("releases projected rows and selection when a destroyed tree is still referenced", async () => {
    const tree = createTree();
    await tree.roots[0].expand();
    tree.selectAll();
    assert.ok(tree.visibleRows.length > 1);
    await tree.destroy();
    assert.equal(tree.visibleRows.length, 0);
    assert.deepEqual(tree.rowTops, [0]);
    assert.equal(tree.roots.length, 0);
    assert.equal(tree.treeEntries.size, 0);
    assert.equal(tree.selectedEntries.size, 0);
    assert.equal(tree.getSelectionSnapshot().count, 0);
    assert.equal(tree.rowViews.size, 0);
    assert.equal(tree.stickyHeaderEntries.length, 0);
  });

  it("mounts project rows inside the scroller and keeps stickies outside it", () => {
    const treeView = createTree();

    assert.equal(treeView.roots.length, 1);
    assert.equal(treeView.visibleRows[0], treeView.roots[0]);
    assert.equal(treeView.rowViews.has(treeView.roots[0]), true);
    assert.equal(treeView.scroller.contains(treeView.elementForTreeEntry(treeView.roots[0])), true);
    assert.equal(treeView.scroller.contains(treeView.stickyHeaderLayer), false);
    assert.equal(treeView.stickyHeaderLayer.parentElement, treeView.viewport);
    assert.equal(treeView.operationStatus.parentElement, treeView.element);
    assert.equal(treeView.operationStatus.hidden, true);
    assert.equal(treeView.fileOperationProcess.childProcess, undefined);
  });

  it("retires the empty project's deferred focus check on destruction", (t) => {
    lumine.project.setPaths([]);
    const treeView = createTree();
    const clear = t.mock.method(treeView.addProjectsView, "clearSelection", () => {});
    const callbacks = [];
    t.mock.method(window, "requestAnimationFrame", (callback) => callbacks.push(callback));
    t.mock.method(window, "cancelAnimationFrame", () => {});
    treeView.element.dispatchEvent(new FocusEvent("focusout"));
    treeView.element.dispatchEvent(new FocusEvent("focusout"));
    assert.equal(callbacks.length, 1);
    assert.equal(treeView.focusOutFrame.pending, true);
    treeView.destroy();
    assert.equal(treeView.focusOutFrame.pending, false);
    callbacks[0]();
    assert.equal(clear.mock.callCount(), 0);
  });

  it("defaults to sliding headers and observes exit behavior changes without recreating the tree", async (t) => {
    const key = "tree-view.stickyHeaderExitBehavior";
    const original = lumine.config.get(key);
    let treeView;
    try {
      lumine.config.unset(key);
      treeView = createTree();
      assert.equal(treeView.stickyHeaderExitBehavior, "slide");
      t.mock.method(treeView, "updateStickyHeaderOverlay");

      lumine.config.set(key, "unpin");
      assert.equal(treeView.stickyHeaderExitBehavior, "unpin");
      await conditionPromise(
        () => treeView.updateStickyHeaderOverlay.mock.callCount() > 0,
        "sticky header exit behavior update",
      );

      treeView.updateStickyHeaderOverlay.mock.resetCalls();
      lumine.config.set(key, "slide");
      assert.equal(treeView.stickyHeaderExitBehavior, "slide");
      await conditionPromise(
        () => treeView.updateStickyHeaderOverlay.mock.callCount() > 0,
        "restored sticky header exit behavior",
      );
    } finally {
      await treeView?.destroy();
      if (original === undefined) lumine.config.unset(key);
      else lumine.config.set(key, original);
    }
  });

  it("restores the expansion state of project roots and their folders from JSON", async () => {
    const projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-state-")));
    const openPath = path.join(projectPath, "open");
    const nestedPath = path.join(openPath, "nested");
    const closedPath = path.join(projectPath, "closed");
    fs.mkdirSync(nestedPath, { recursive: true });
    fs.mkdirSync(closedPath);
    lumine.project.setPaths([projectPath]);
    let treeView = createTree();

    try {
      const root = treeView.roots[0];
      await root.expand();
      await treeView.treeEntryForPath(openPath).expand();
      await treeView.treeEntryForPath(nestedPath).expand();
      root.collapse();

      const state = JSON.parse(JSON.stringify(treeView.serialize()));
      assert.equal(state.directoryExpansionStates[projectPath].isExpanded, false);
      assert.equal(Array.isArray(state.directoryExpansionStates[projectPath].entries), true);

      await treeView.destroy();
      treeView = createTree(state);
      assert.equal(treeView.roots[0].isExpanded, false);

      await treeView.roots[0].expand();
      await conditionPromise(
        () =>
          treeView.treeEntryForPath(openPath)?.isExpanded === true &&
          treeView.treeEntryForPath(nestedPath)?.isExpanded === true,
        "serialized tree expansion state",
      );
      assert.equal(treeView.treeEntryForPath(closedPath).isExpanded, false);
    } finally {
      await treeView?.destroy();
      treeView = null;
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("lets pane drops fall through the tree boundary to create a dock split", (t) => {
    const addTarget = t.mock.method(lumine.workspaceDrops, "addTarget");
    const treeView = createTree();

    const registration = addTarget.mock.calls.find(
      (call) => call.arguments[0] === treeView.element,
    );
    assert.partialDeepStrictEqual(registration?.arguments[1], {
      surface: "tree-view",
      allowPaneFallback: true,
    });
  });

  it("selects every visible row when Select All is used in the tree", () => {
    const treeView = createTree();
    treeView.addSpecialRoot({
      name: "Recent",
      className: "recent",
      entryClassName: "recent-entry",
      iconClass: "icon-history",
      getEntries: () => [__filename],
    });
    const previouslyFocused = treeView.visibleRows.at(-1);
    treeView.selectEntry(previouslyFocused);

    lumine.commands.dispatch(treeView.element, "core:select-all");

    assert.deepEqual(treeView.getSelectedEntries(), treeView.visibleRows);
    assert.equal(treeView.selectedEntry(), previouslyFocused);
    assert.ok(treeView.list.classList.contains("multi-select"));
  });

  it("binds the platform Select All shortcut in the tree", () => {
    const treeView = createTree();
    const keymapPath = path.join(__dirname, "../..", "keymaps", "main.json");
    lumine.keymaps.loadKeymap(keymapPath);

    try {
      const bindings = lumine.keymaps.findKeyBindings({
        target: treeView.element,
        command: "core:select-all",
      });
      const keystroke = process.platform === "darwin" ? "cmd-a" : "ctrl-a";
      assert.ok(bindings.map((binding) => binding.keystrokes).includes(keystroke));
    } finally {
      lumine.keymaps.removeBindingsFromSource(keymapPath);
    }
  });
});

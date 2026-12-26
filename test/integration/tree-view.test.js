const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const TreeViewPackage = require("../../lib/tree-view-package");

describe("TreeViewPackage teardown", () => {
  it("settles when deactivated before core requests the default tree", async () => {
    const treeViewPackage = new TreeViewPackage();
    treeViewPackage.initialize();
    treeViewPackage.activate();

    // Activation publishes commands and service facades, but the tree itself
    // can be expensive to construct for a project with many root entries. It
    // is created when core requests the default item, or sooner when a
    // command, deserializer or service actually asks for it.
    assert.equal(treeViewPackage.treeView, undefined);

    await Promise.race([
      treeViewPackage.deactivate(),
      new Promise((_resolve, reject) =>
        requestAnimationFrame(() => reject(new Error("deactivate never settled"))),
      ),
    ]);

    assert.equal(treeViewPackage.treeView, null);
  });

  // The command was in the View menu and in Packages > Tree View but was never
  // registered, and the setting behind it was only read when the tree opened.
  // Then the side it was read into was `getPreferredLocation`, which the
  // workspace never asks anything — so the tree was taken out of its dock and
  // put straight back into it, and the second trip threw "the workspace can
  // only contain one instance of item".
  it("moves the tree to the other side when tree-view:toggle-side is dispatched", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const treeViewPackage = new TreeViewPackage();
    treeViewPackage.initialize();
    treeViewPackage.activate();
    const treeView = treeViewPackage.getTreeViewInstance();
    const locationOfTree = () => lumine.workspace.paneContainerForItem(treeView).getLocation();
    t.mock.method(treeView, "moveToPreferredLocation");
    // Nothing awaits the config observer, so the spec waits on the promise it
    // hands back instead.
    const sideSettled = () => treeView.moveToPreferredLocation.mock.calls.at(-1).result;

    lumine.config.set("tree-view.showOnRightSide", false);
    await treeView.show();
    assert.equal(locationOfTree(), "left");
    assert.equal(treeView.getDefaultLocation(), "left");
    assert.deepEqual(treeView.getAllowedLocations(), ["left", "right"]);

    lumine.commands.dispatch(lumine.workspace.getElement(), "tree-view:toggle-side");
    await sideSettled();

    assert.equal(lumine.config.get("tree-view.showOnRightSide"), true);
    assert.equal(treeView.getDefaultLocation(), "right");
    assert.deepEqual(treeView.getAllowedLocations(), ["right", "left"]);
    assert.equal(locationOfTree(), "right");

    lumine.commands.dispatch(lumine.workspace.getElement(), "tree-view:toggle-side");
    await sideSettled();

    assert.equal(locationOfTree(), "left");
    // The same instance made the round trip: a move must not leave a copy
    // behind or hand the workspace a fresh, empty tree.
    assert.equal(lumine.workspace.getPaneItems().filter((item) => item === treeView).length, 1);

    await treeViewPackage.deactivate();
  });

  it("registers workspace commands for controlling the file operation queue", async (t) => {
    const treeViewPackage = new TreeViewPackage();
    treeViewPackage.initialize();
    treeViewPackage.activate();
    const treeView = treeViewPackage.getTreeViewInstance();
    t.mock.method(treeView, "pauseOperationQueue", () => {});
    t.mock.method(treeView, "resumeOperationQueue", () => {});
    t.mock.method(treeView, "clearOperationQueue", () => {});
    const workspaceElement = lumine.workspace.getElement();

    lumine.commands.dispatch(workspaceElement, "tree-view:pause-queue");
    lumine.commands.dispatch(workspaceElement, "tree-view:resume-queue");
    lumine.commands.dispatch(workspaceElement, "tree-view:clear-queue");

    assert.notEqual(treeView.pauseOperationQueue.mock.callCount(), 0);
    assert.notEqual(treeView.resumeOperationQueue.mock.callCount(), 0);
    assert.notEqual(treeView.clearOperationQueue.mock.callCount(), 0);
    await treeViewPackage.deactivate();
  });

  it("applies workspace state to the instance opened before deserialization", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    const projectParent = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-roots-state-")),
    );
    const projectPaths = ["one", "two", "three", "four"].map((name) => {
      const projectPath = path.join(projectParent, name);
      fs.mkdirSync(projectPath);
      return projectPath;
    });
    lumine.project.setPaths(projectPaths);
    const treeViewPackage = new TreeViewPackage();
    treeViewPackage.initialize();
    treeViewPackage.activate();
    const treeView = treeViewPackage.getTreeViewInstance();
    const directoryExpansionStates = {};
    for (const [index, projectPath] of projectPaths.entries()) {
      directoryExpansionStates[projectPath] = {
        isExpanded: index % 2 === 1,
        entries: [],
      };
    }

    try {
      const restored = treeViewPackage.getTreeViewInstance({
        deserializer: "TreeView",
        directoryExpansionStates,
        selectedPaths: [],
      });
      await flushMicrotasks();

      assert.equal(restored, treeView);
      assert.deepEqual(
        restored.roots.map((root) => root.isExpanded),
        [false, true, false, true],
      );
    } finally {
      await treeViewPackage.deactivate();
      lumine.project.setPaths(originalProjectPaths);
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(projectParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("closing the Tree View", () => {
  let mainModule, workspaceElement;

  beforeEach(async () => {
    lumine.config.set("tree-view.showOnRightSide", false);
    workspaceElement = lumine.workspace.getElement();
    globalThis.attachToDOM(workspaceElement);
    lumine.keymaps.loadBundledKeymaps();
    const pack = await lumine.packages.activatePackage("tree-view");
    mainModule = pack.mainModule;
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("tree-view");
  });

  it("closes the center document from the focused tree without recreating the tree", async () => {
    const previousEditor = await lumine.workspace.open();
    const editor = await lumine.workspace.open();
    const tree = mainModule.getTreeViewInstance();
    await tree.show(true);

    const event = new KeyboardEvent("keydown", {
      key: "w",
      ctrlKey: process.platform !== "darwin",
      metaKey: process.platform === "darwin",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "target", { get: () => tree.element });
    lumine.keymaps.handleKeyboardEvent(event);

    assert.equal(editor.isDestroyed(), true);
    assert.equal(lumine.workspace.getCenter().getActivePaneItem(), previousEditor);
    assert.equal(previousEditor.isDestroyed(), false);
    assert.equal(mainModule.getTreeViewInstance(), tree);
    assert.equal(lumine.workspace.getLeftDock().getActivePaneItem(), tree);
    assert.equal(lumine.workspace.getLeftDock().isVisible(), true);
    assert.equal(tree.hasFocus(), true);
  });

  it("hides and reveals the same tree through its explicit toggle", async () => {
    const editor = await lumine.workspace.open();
    const tree = mainModule.getTreeViewInstance();
    await tree.show(true);

    await lumine.commands.dispatch(workspaceElement, "tree-view:toggle");

    assert.equal(lumine.workspace.getLeftDock().isVisible(), false);
    assert.equal(mainModule.getTreeViewInstance(), tree);
    assert.notEqual(lumine.workspace.paneForItem(tree), undefined);
    assert.equal(editor.isDestroyed(), false);

    await lumine.commands.dispatch(workspaceElement, "tree-view:toggle-focus");

    assert.equal(mainModule.getTreeViewInstance(), tree);
    assert.equal(lumine.workspace.getLeftDock().isVisible(), true);
    assert.equal(workspaceElement.contains(tree.element), true);
    assert.equal(editor.isDestroyed(), false);
  });

  it("recreates a tree closed through its dock tab without closing the center", async () => {
    const editor = await lumine.workspace.open();
    const tree = mainModule.getTreeViewInstance();
    await tree.show(true);

    await lumine.workspace.paneForItem(tree).destroyItem(tree);

    assert.equal(mainModule.treeView, null);
    assert.equal(lumine.workspace.paneForItem(tree), undefined);
    assert.equal(lumine.workspace.getLeftDock().isVisible(), false);
    assert.equal(editor.isDestroyed(), false);

    await lumine.commands.dispatch(workspaceElement, "tree-view:toggle-focus");

    const recreated = mainModule.treeView;
    assert.notEqual(recreated, tree);
    assert.equal(lumine.workspace.getLeftDock().getActivePaneItem(), recreated);
    assert.equal(lumine.workspace.getLeftDock().isVisible(), true);
    assert.equal(workspaceElement.contains(recreated.element), true);
    assert.equal(editor.isDestroyed(), false);
  });
});

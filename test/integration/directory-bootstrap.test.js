const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Tree View directory service bootstrap", () => {
  let main, originalSortByBase, subscription;

  beforeEach(async () => {
    originalSortByBase = lumine.config.get("tree-view.sortByBase");
    await lumine.packages.deactivatePackage("tree-view");
    if (lumine.packages.getLoadedPackage("tree-view"))
      await lumine.packages.unloadPackage("tree-view");
    lumine.project.setPaths([]);
    main = (await lumine.packages.activatePackage("tree-view")).mainModule;
  });

  afterEach(async () => {
    subscription?.dispose();
    subscription = null;
    await lumine.packages.deactivatePackage("tree-view");
    if (originalSortByBase === undefined) lumine.config.unset("tree-view.sortByBase");
    else lumine.config.set("tree-view.sortByBase", originalSortByBase);
  });

  it("registers synchronous change notifications without loading directory readers or creating a tree", async (t) => {
    const before = new Set(Object.keys(require.cache));
    const changed = t.mock.fn();
    const tree = t.mock.method(main, "getTreeViewInstance", () => {
      throw new Error("Must not create the tree");
    });
    subscription = main.provideTreeViewDirectory().onDidChange(changed);
    const newReaders = Object.keys(require.cache).filter(
      (file) =>
        !before.has(file) &&
        /[/\\]tree-view[/\\]lib[/\\].*(?:fs-compat|ignored-names|directory-filter|directory-reader|entry-sorting)\.js$/.test(
          file,
        ),
    );
    assert.deepEqual(newReaders, []);
    assert.equal(main.treeView, undefined);
    assert.equal(tree.mock.callCount(), 0);
    assert.equal(changed.mock.callCount(), 0);

    const sortByBase = lumine.config.get("tree-view.sortByBase");
    lumine.config.set("tree-view.sortByBase", !sortByBase);
    assert.equal(changed.mock.callCount(), 1);
    await lumine.packages.deactivatePackage("tree-view");
    lumine.config.set("tree-view.sortByBase", Boolean(sortByBase));
    assert.equal(changed.mock.callCount(), 1);
  });
});

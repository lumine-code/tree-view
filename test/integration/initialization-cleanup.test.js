const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Tree View recovery bootstrap", () => {
  let pack, main, restored;

  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded("tree-view"))
      await lumine.packages.unloadPackage("tree-view", { serialize: false });
    pack = lumine.packages.loadPackage("tree-view");
    pack.requireMainModule();
    pack.initializeForExternalUse("workspace restoration");
    main = pack.mainModule;
  });

  afterEach(async () => {
    if (lumine.packages.isPackageLoaded("tree-view"))
      await lumine.packages.unloadPackage("tree-view", { serialize: false });
    await restored?.destroy();
    restored = null;
  });

  it("unloads an initialized package before its activation starts", async () => {
    assert.equal(pack.mainInitialized, true);
    assert.equal(pack.mainActivated, false);
    await assert.doesNotReject(lumine.packages.unloadPackage("tree-view", { serialize: false }));
  });

  it("attaches restored trees to the same operation owner after activation", async () => {
    lumine.project.setPaths([]);
    restored = main.getTreeViewInstance();
    await lumine.packages.activatePackage("tree-view");
    assert.equal(main.getTreeViewInstance(), restored);
    assert.equal(restored.fileOperationEvents, main.fileOperationEvents);
    assert.notEqual(main.fileOperationEvents, undefined);
  });
});

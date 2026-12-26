const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Tree View selection service", () => {
  const revealOptions = { show: false, focus: false };
  const settings = {
    "core.ignoredNames": ["*.ignored", "hidden-directory"],
    "tree-view.hideIgnoredNames": true,
    "tree-view.hideVcsIgnoredFiles": false,
    "tree-view.squashDirectoryNames": false,
    "tree-view.autoReveal": false,
  };
  let projectPath, tempRoot, previousPaths, previousSettings, subscription, services, listeners;

  const fixturePath = (...components) => path.join(projectPath, ...components);

  beforeEach(async () => {
    await lumine.packages.deactivatePackage("tree-view");
    previousPaths = lumine.project.getPaths();
    previousSettings = new Map();
    for (const [key, value] of Object.entries(settings)) {
      previousSettings.set(key, lumine.config.get(key));
      lumine.config.set(key, value);
    }

    tempRoot = fs.realpathSync.native(os.tmpdir());
    projectPath = fs.mkdtempSync(path.join(tempRoot, "tree-selection-service-"));
    fs.mkdirSync(fixturePath("nested"));
    fs.mkdirSync(fixturePath("hidden-directory"));
    for (const components of [
      ["visible.txt"],
      ["nested", "second.txt"],
      ["nested", "hidden.ignored"],
      ["hidden-directory", "child.txt"],
    ]) {
      fs.writeFileSync(fixturePath(...components), "fixture");
    }
    lumine.project.setPaths([projectPath]);

    services = [];
    listeners = [];
    subscription = lumine.packages.serviceHub.consume(
      "tree-view.selection",
      "^1.0.0",
      (service) => {
        services.push(service);
      },
    );
    await lumine.packages.activatePackage("tree-view");
  });

  afterEach(async () => {
    subscription?.dispose();
    for (const listener of listeners) listener.dispose();
    await lumine.packages.deactivatePackage("tree-view");
    lumine.project.setPaths(previousPaths);
    for (const [key, value] of previousSettings) {
      if (value === undefined) lumine.config.unset(key);
      else lumine.config.set(key, value);
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    if (path.dirname(projectPath) !== tempRoot) throw new Error("Unsafe selection fixture cleanup");
    fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("retires every captured method across deactivation and reactivation", async (t) => {
    assert.equal(services.length, 1);
    const retired = services[0];
    const {
      getSelectionSnapshot,
      getEntryForTarget,
      onDidChangeSelection,
      selectedPaths,
      entryForPath,
      revealPath,
    } = retired;
    const visible = fixturePath("visible.txt");
    assert.equal(await revealPath(visible, revealOptions), "revealed");
    assert.deepEqual(getSelectionSnapshot().paths, [visible]);
    assert.deepEqual(selectedPaths(), [visible]);
    const row = entryForPath(visible);
    assert.equal(row?.getPath(), visible);
    assert.deepEqual(getEntryForTarget(row), { path: visible, kind: "file" });
    const retiredChanges = t.mock.fn();
    const lateChanges = t.mock.fn();
    listeners.push(onDidChangeSelection(retiredChanges));

    async function expectRetired() {
      assert.deepEqual(getSelectionSnapshot().paths, []);
      assert.deepEqual(selectedPaths(), []);
      assert.equal(entryForPath(visible), undefined);
      assert.equal(getEntryForTarget(row), null);
      assert.equal(await revealPath(visible, revealOptions), "cancelled");
    }

    const first = lumine.packages.getActivePackage("tree-view").mainModule;
    const deactivation = lumine.packages.deactivatePackage("tree-view");
    assert.deepEqual(selectedPaths(), []);
    assert.deepEqual(getSelectionSnapshot().paths, []);
    assert.equal(getEntryForTarget(row), null);
    await deactivation;
    await expectRetired();
    listeners.push(onDidChangeSelection(lateChanges));
    assert.equal(first.treeView, null);

    const current = (await lumine.packages.activatePackage("tree-view")).mainModule;
    assert.equal(services.length, 2);
    assert.notEqual(services[1], retired);
    await expectRetired();
    assert.ok(!current.treeView);

    const currentChanges = t.mock.fn();
    listeners.push(services[1].onDidChangeSelection(currentChanges));
    const target = fixturePath("nested", "second.txt");
    assert.equal(await services[1].revealPath(target, revealOptions), "revealed");
    assert.deepEqual(services[1].selectedPaths(), [target]);
    const currentRow = services[1].entryForPath(target);
    assert.deepEqual(services[1].getEntryForTarget(currentRow), { path: target, kind: "file" });
    assert.equal(getEntryForTarget(currentRow), null);
    assert.ok(currentChanges.mock.callCount() > 0);
    await expectRetired();
    assert.deepEqual(services[1].selectedPaths(), [target]);
    assert.equal(retiredChanges.mock.callCount(), 0);
    assert.equal(lateChanges.mock.callCount(), 0);
  });

  it("reads the target row independently of selection and recognizes virtual headers", async () => {
    const service = services[0];
    const { mainModule } = lumine.packages.getActivePackage("tree-view");
    const outside = document.createElement("div");
    assert.equal(service.getEntryForTarget(outside), null);
    assert.ok(!mainModule.treeView);

    const visible = fixturePath("visible.txt");
    const nested = fixturePath("nested");
    assert.equal(await service.revealPath(visible, revealOptions), "revealed");
    const { treeView } = mainModule;
    const folderRow = service.entryForPath(nested);
    const folderTarget = folderRow.directoryName.firstChild;
    const folder = { path: nested, kind: "directory" };

    assert.deepEqual(service.getEntryForTarget(folderTarget), folder);
    assert.equal(service.getEntryForTarget(treeView.element), null);
    treeView.renderStickyHeaderEntries([folderRow.treeEntry]);
    assert.deepEqual(
      service.getEntryForTarget(treeView.stickyHeaderList.querySelector(".name")),
      folder,
    );

    const favourites = mainModule.provideTreeViewRoots().registerRoot({
      name: "Favourites",
      className: "selection-test-favourites",
      getEntries: () => [visible],
    });
    listeners.push(favourites);
    const headerTarget = favourites.element.querySelector(".tree-view-special-root .name");
    assert.deepEqual(service.getEntryForTarget(headerTarget), {
      path: null,
      kind: "synthetic-root",
    });
    assert.deepEqual(service.getSelectionSnapshot().paths, [visible]);
  });

  it("reads an owned row when the tree is moved to another document", async () => {
    const service = services[0];
    const file = fixturePath("visible.txt");
    assert.equal(await service.revealPath(file, revealOptions), "revealed");
    const { treeView } = lumine.packages.getActivePackage("tree-view").mainModule;
    const tree = treeView.element;
    const { parentNode, nextSibling } = tree;
    const row = service.entryForPath(file);
    const target = row.fileName;
    const otherDocument = document.implementation.createHTMLDocument();
    const unrelatedRow = otherDocument.importNode(row, true);
    unrelatedRow.treeEntry = row.treeEntry;
    otherDocument.body.append(unrelatedRow, tree);

    try {
      assert.equal(target.ownerDocument, otherDocument);
      assert.deepEqual(service.getEntryForTarget(target), { path: file, kind: "file" });
      assert.equal(service.getEntryForTarget(unrelatedRow), null);
    } finally {
      if (parentNode) parentNode.insertBefore(tree, nextSibling);
      else document.adoptNode(tree);
    }
  });

  it("distinguishes a selected file, missing paths, and exclusions", async () => {
    const service = services[0];
    const visible = fixturePath("visible.txt");
    assert.equal(await service.revealPath(visible, revealOptions), "revealed");
    assert.equal(
      await service.revealPath(fixturePath("missing.ignored"), revealOptions),
      "not-found",
    );
    assert.equal(
      await service.revealPath(path.join(tempRoot, "outside.txt"), revealOptions),
      "not-found",
    );
    assert.equal(await service.revealPath("visible.txt", revealOptions), "not-found");
    assert.equal(
      await service.revealPath(fixturePath("nested", "hidden.ignored"), revealOptions),
      "excluded",
    );
    assert.equal(
      await service.revealPath(fixturePath("hidden-directory", "child.txt"), revealOptions),
      "excluded",
    );
    assert.deepEqual(service.selectedPaths(), [visible]);
  });

  it("binds a tree restored before activation to the activation that adopts it", async (t) => {
    await lumine.packages.deactivatePackage("tree-view");
    t.mock.method(lumine.packages, "hasActivatedInitialPackages", () => false);
    const restored = lumine.deserializers.deserialize({ deserializer: "TreeView" });
    const { mainModule } = await lumine.packages.activatePackage("tree-view");
    assert.equal(mainModule.treeView, restored);

    const service = services.at(-1);
    assert.deepEqual(service.selectedPaths(), [projectPath]);
    const deactivation = lumine.packages.deactivatePackage("tree-view");
    assert.deepEqual(service.selectedPaths(), []);
    assert.equal(await restored.revealPath(fixturePath("visible.txt"), revealOptions), "cancelled");
    await deactivation;
  });

  it("publishes a single selection before honoring a listener that changes it again", async (t) => {
    const service = services[0];
    const visible = fixturePath("visible.txt");
    const target = fixturePath("nested", "second.txt");
    assert.equal(await service.revealPath(visible, revealOptions), "revealed");
    const { treeView } = lumine.packages.getActivePackage("tree-view").mainModule;
    const previous = treeView.selectedEntry();
    const scroll = t.mock.method(treeView, "scrollToEntry", () => {});
    const changes = [];
    listeners.push(
      service.onDidChangeSelection((snapshot) => {
        changes.push(snapshot.paths);
        if (snapshot.primary?.path === target) treeView.selectEntry(previous);
      }),
    );

    assert.equal(await service.revealPath(target, revealOptions), "cancelled");
    assert.deepEqual(changes, [[target], [visible]]);
    assert.deepEqual(service.selectedPaths(), [visible]);
    assert.equal(scroll.mock.callCount(), 0);
  });

  it("reveals a path represented by a squashed directory and then a child under it", async () => {
    const outer = fixturePath("outer");
    const inner = path.join(outer, "inner");
    const file = path.join(inner, "leaf.txt");
    fs.mkdirSync(outer);
    fs.mkdirSync(inner);
    fs.writeFileSync(file, "fixture");
    lumine.config.set("tree-view.squashDirectoryNames", true);
    const service = services[0];

    assert.equal(
      await service.revealPath(outer, { ...revealOptions, expandTarget: false }),
      "revealed",
    );
    assert.deepEqual(service.selectedPaths(), [inner]);
    assert.equal(await service.revealPath(file, revealOptions), "revealed");
    assert.deepEqual(service.selectedPaths(), [file]);
  });

  it("cancels a reveal in flight when its activation ends", async (t) => {
    const service = services[0];
    const visible = fixturePath("visible.txt");
    assert.equal(await service.revealPath(visible, revealOptions), "revealed");
    const { treeView } = lumine.packages.getActivePackage("tree-view").mainModule;
    const { directory } = treeView.treeEntryForPath(fixturePath("nested"));
    let release;
    const listing = new Promise((resolve) => {
      release = resolve;
    });
    const originalReload = directory.reloadAsync;
    const reload = t.mock.method(directory, "reloadAsync", (options) =>
      listing.then(() => originalReload.call(directory, options)),
    );
    const oldScroll = t.mock.method(treeView, "scrollToEntry", () => {});
    const revealing = service.revealPath(fixturePath("nested", "second.txt"), revealOptions);
    const settled = t.mock.fn();
    revealing.then(settled, settled);
    try {
      await conditionPromise(() => reload.mock.callCount() > 0, "nested directory listing");
      await lumine.packages.deactivatePackage("tree-view");
      const current = (await lumine.packages.activatePackage("tree-view")).mainModule;
      await conditionPromise(() => settled.mock.callCount() > 0, "retired reveal to settle");
      assert.equal(await revealing, "cancelled");
      assert.ok(!current.treeView);
      assert.equal(oldScroll.mock.callCount(), 0);
    } finally {
      release();
      await Promise.allSettled([revealing, listing]);
    }
  });
});

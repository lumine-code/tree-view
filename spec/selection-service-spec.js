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
    jasmine.useRealClock();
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

  it("retires every captured method across deactivation and reactivation", async () => {
    expect(services.length).toBe(1);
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
    expect(await revealPath(visible, revealOptions)).toBe("revealed");
    expect(getSelectionSnapshot().paths).toEqual([visible]);
    expect(selectedPaths()).toEqual([visible]);
    const row = entryForPath(visible);
    expect(row?.getPath()).toBe(visible);
    expect(getEntryForTarget(row)).toEqual({ path: visible, kind: "file" });
    const retiredChanges = jasmine.createSpy("retired selection changes");
    const lateChanges = jasmine.createSpy(
      "selection changes after subscribing to a retired service",
    );
    listeners.push(onDidChangeSelection(retiredChanges));

    async function expectRetired() {
      expect(getSelectionSnapshot().paths).toEqual([]);
      expect(selectedPaths()).toEqual([]);
      expect(entryForPath(visible)).toBeUndefined();
      expect(getEntryForTarget(row)).toBeNull();
      expect(await revealPath(visible, revealOptions)).toBe("cancelled");
    }

    const first = lumine.packages.getActivePackage("tree-view").mainModule;
    const deactivation = lumine.packages.deactivatePackage("tree-view");
    expect(selectedPaths()).toEqual([]);
    expect(getSelectionSnapshot().paths).toEqual([]);
    expect(getEntryForTarget(row)).toBeNull();
    await deactivation;
    await expectRetired();
    listeners.push(onDidChangeSelection(lateChanges));
    expect(first.treeView).toBeNull();

    const current = (await lumine.packages.activatePackage("tree-view")).mainModule;
    expect(services.length).toBe(2);
    expect(services[1]).not.toBe(retired);
    await expectRetired();
    expect(current.treeView).toBeFalsy();

    const currentChanges = jasmine.createSpy("current selection changes");
    listeners.push(services[1].onDidChangeSelection(currentChanges));
    const target = fixturePath("nested", "second.txt");
    expect(await services[1].revealPath(target, revealOptions)).toBe("revealed");
    expect(services[1].selectedPaths()).toEqual([target]);
    const currentRow = services[1].entryForPath(target);
    expect(services[1].getEntryForTarget(currentRow)).toEqual({ path: target, kind: "file" });
    expect(getEntryForTarget(currentRow)).toBeNull();
    expect(currentChanges).toHaveBeenCalled();
    await expectRetired();
    expect(services[1].selectedPaths()).toEqual([target]);
    expect(retiredChanges).not.toHaveBeenCalled();
    expect(lateChanges).not.toHaveBeenCalled();
  });

  it("reads the target row independently of selection and recognizes virtual headers", async () => {
    const service = services[0];
    const { mainModule } = lumine.packages.getActivePackage("tree-view");
    const outside = document.createElement("div");
    expect(service.getEntryForTarget(outside)).toBeNull();
    expect(mainModule.treeView).toBeFalsy();

    const visible = fixturePath("visible.txt");
    const nested = fixturePath("nested");
    expect(await service.revealPath(visible, revealOptions)).toBe("revealed");
    const { treeView } = mainModule;
    const folderRow = service.entryForPath(nested);
    const folderTarget = folderRow.directoryName.firstChild;
    const folder = { path: nested, kind: "directory" };

    expect(service.getEntryForTarget(folderTarget)).toEqual(folder);
    expect(service.getEntryForTarget(treeView.element)).toBeNull();
    treeView.renderStickyHeaderEntries([folderRow.treeEntry]);
    expect(service.getEntryForTarget(treeView.stickyHeaderList.querySelector(".name"))).toEqual(
      folder,
    );

    const favourites = mainModule.provideTreeViewRoots().registerRoot({
      name: "Favourites",
      className: "selection-test-favourites",
      getEntries: () => [visible],
    });
    listeners.push(favourites);
    const headerTarget = favourites.element.querySelector(".tree-view-special-root .name");
    expect(service.getEntryForTarget(headerTarget)).toEqual({
      path: null,
      kind: "synthetic-root",
    });
    expect(service.getSelectionSnapshot().paths).toEqual([visible]);
  });

  it("reads an owned row when the tree is moved to another document", async () => {
    const service = services[0];
    const file = fixturePath("visible.txt");
    expect(await service.revealPath(file, revealOptions)).toBe("revealed");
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
      expect(target.ownerDocument).toBe(otherDocument);
      expect(service.getEntryForTarget(target)).toEqual({ path: file, kind: "file" });
      expect(service.getEntryForTarget(unrelatedRow)).toBeNull();
    } finally {
      if (parentNode) parentNode.insertBefore(tree, nextSibling);
      else document.adoptNode(tree);
    }
  });

  it("distinguishes a selected file, missing paths, and exclusions", async () => {
    const service = services[0];
    const visible = fixturePath("visible.txt");
    expect(await service.revealPath(visible, revealOptions)).toBe("revealed");
    expect(await service.revealPath(fixturePath("missing.ignored"), revealOptions)).toBe(
      "not-found",
    );
    expect(await service.revealPath(path.join(tempRoot, "outside.txt"), revealOptions)).toBe(
      "not-found",
    );
    expect(await service.revealPath("visible.txt", revealOptions)).toBe("not-found");
    expect(await service.revealPath(fixturePath("nested", "hidden.ignored"), revealOptions)).toBe(
      "excluded",
    );
    expect(
      await service.revealPath(fixturePath("hidden-directory", "child.txt"), revealOptions),
    ).toBe("excluded");
    expect(service.selectedPaths()).toEqual([visible]);
  });

  it("binds a tree restored before activation to the activation that adopts it", async () => {
    await lumine.packages.deactivatePackage("tree-view");
    spyOn(lumine.packages, "hasActivatedInitialPackages").and.returnValue(false);
    const restored = lumine.deserializers.deserialize({ deserializer: "TreeView" });
    const { mainModule } = await lumine.packages.activatePackage("tree-view");
    expect(mainModule.treeView).toBe(restored);

    const service = services.at(-1);
    expect(service.selectedPaths()).toEqual([projectPath]);
    const deactivation = lumine.packages.deactivatePackage("tree-view");
    expect(service.selectedPaths()).toEqual([]);
    expect(await restored.revealPath(fixturePath("visible.txt"), revealOptions)).toBe("cancelled");
    await deactivation;
  });

  it("publishes a single selection before honoring a listener that changes it again", async () => {
    const service = services[0];
    const visible = fixturePath("visible.txt");
    const target = fixturePath("nested", "second.txt");
    expect(await service.revealPath(visible, revealOptions)).toBe("revealed");
    const { treeView } = lumine.packages.getActivePackage("tree-view").mainModule;
    const previous = treeView.selectedEntry();
    const scroll = spyOn(treeView, "scrollToEntry");
    const changes = [];
    listeners.push(
      service.onDidChangeSelection((snapshot) => {
        changes.push(snapshot.paths);
        if (snapshot.primary?.path === target) treeView.selectEntry(previous);
      }),
    );

    expect(await service.revealPath(target, revealOptions)).toBe("cancelled");
    expect(changes).toEqual([[target], [visible]]);
    expect(service.selectedPaths()).toEqual([visible]);
    expect(scroll).not.toHaveBeenCalled();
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

    expect(await service.revealPath(outer, { ...revealOptions, expandTarget: false })).toBe(
      "revealed",
    );
    expect(service.selectedPaths()).toEqual([inner]);
    expect(await service.revealPath(file, revealOptions)).toBe("revealed");
    expect(service.selectedPaths()).toEqual([file]);
  });

  it("cancels a reveal in flight when its activation ends", async () => {
    const service = services[0];
    const visible = fixturePath("visible.txt");
    expect(await service.revealPath(visible, revealOptions)).toBe("revealed");
    const { treeView } = lumine.packages.getActivePackage("tree-view").mainModule;
    const { directory } = treeView.treeEntryForPath(fixturePath("nested"));
    let release;
    const listing = new Promise((resolve) => {
      release = resolve;
    });
    const originalReload = directory.reloadAsync;
    const reload = spyOn(directory, "reloadAsync").and.callFake((options) =>
      listing.then(() => originalReload.call(directory, options)),
    );
    const oldScroll = spyOn(treeView, "scrollToEntry");
    const revealing = service.revealPath(fixturePath("nested", "second.txt"), revealOptions);
    const settled = jasmine.createSpy("reveal settled");
    revealing.then(settled, settled);
    try {
      await conditionPromise(() => reload.calls.any(), "nested directory listing");
      await lumine.packages.deactivatePackage("tree-view");
      const current = (await lumine.packages.activatePackage("tree-view")).mainModule;
      await conditionPromise(() => settled.calls.any(), "retired reveal to settle");
      expect(await revealing).toBe("cancelled");
      expect(current.treeView).toBeFalsy();
      expect(oldScroll).not.toHaveBeenCalled();
    } finally {
      release();
      await Promise.allSettled([revealing, listing]);
    }
  });
});

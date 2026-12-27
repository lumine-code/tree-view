const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { createRoot, removeRoot } = require("./helpers/file-operations");
const path = require("path");
const { Disposable } = require("lumine");
const Directory = require("../../lib/entries/directory");
const treeFS = require("../../lib/operations/fs-compat");
const TreeView = require("../../lib/tree-view");

describe("TreeView filtering without rebuilding the tree", () => {
  let originalPaths;
  let originalSettings;
  let temporaryPath;
  let projectPath;
  let pinnedPath;
  let fixture;
  let stylesheet;
  let treeView;
  let gates;
  let operations;
  let repositoryLookup;
  const settings = {
    "core.ignoredNames": ["*.ignored", "hidden-directory"],
    "tree-view.hideIgnoredNames": false,
    "tree-view.hideVcsIgnoredFiles": false,
    "tree-view.squashDirectoryNames": false,
    "tree-view.sortMethod": "default",
    "tree-view.sortByBase": true,
    "tree-view.sortByExtension": false,
    "tree-view.sortFoldersBeforeFiles": true,
    "tree-view.autoReveal": false,
    "tree-view.stickyHeaders": "none",
  };

  beforeEach(async () => {
    originalPaths = lumine.project.getPaths();
    originalSettings = new Map();
    for (const [key, value] of Object.entries(settings)) {
      originalSettings.set(key, lumine.config.get(key));
      lumine.config.set(key, value);
    }
    gates = [];
    operations = [];
    repositoryLookup = null;
    temporaryPath = createRoot("tree-filter-");
    projectPath = path.join(temporaryPath, "project");
    pinnedPath = path.join(temporaryPath, "pinned");
    for (const relativePath of ["A/hidden-directory/nested", "A/visible-directory"]) {
      fs.mkdirSync(fullPath(relativePath), { recursive: true });
    }
    fs.mkdirSync(path.join(pinnedPath, "nested"), { recursive: true });
    for (const relativePath of [
      "A/hidden-directory/nested/deep.txt",
      "A/visible-directory/inside.ignored",
      "A/visible-directory/inside.txt",
    ]) {
      fs.writeFileSync(fullPath(relativePath), relativePath);
    }
    for (let index = 0; index < 100; index++) {
      const extension = index % 3 === 0 ? ".ignored" : ".txt";
      const name = `item-${String(index).padStart(3, "0")}${extension}`;
      fs.writeFileSync(fullPath(`A/${name}`), name);
    }
    for (const name of ["inside.ignored", "inside.txt"]) {
      fs.writeFileSync(path.join(pinnedPath, "nested", name), name);
    }
    lumine.project.setPaths([projectPath]);
    stylesheet = lumine.styles.addStyleSheet(
      fs.readFileSync(path.join(__dirname, "../../styles/main.css"), "utf8"),
      { priority: 1000 },
    );
    fixture = document.createElement("div");
    fixture.className = "item-views";
    fixture.style.cssText =
      "position:fixed;left:40px;top:40px;width:320px;height:220px;z-index:10000";
    globalThis.attachToDOM(fixture);
    await mountTree({ directoryExpansionStates: { [projectPath]: { isExpanded: false } } });
  });

  afterEach(async () => {
    for (const pending of gates) pending.resolve();
    await Promise.allSettled(operations);
    try {
      await treeView?.destroy();
    } finally {
      treeView = null;
      repositoryLookup?.mock.restore();
      fixture?.remove();
      stylesheet?.dispose();
      lumine.project.setPaths(originalPaths);
      for (const [key, value] of originalSettings) {
        if (value === undefined) lumine.config.unset(key);
        else lumine.config.set(key, value);
      }
      try {
        await lumine.fileWatchClient.settlePendingTeardown();
      } finally {
        removeRoot(temporaryPath);
      }
    }
  });

  function fullPath(relativePath) {
    return path.join(projectPath, ...relativePath.split("/"));
  }

  async function expand(entryPath) {
    const entry = treeView.treeEntryForPath(entryPath);
    const operation = entry.expand();
    operations.push(operation);
    await operation;
    await entry.entriesLoadedPromise;
    return entry;
  }

  async function expandHiddenTree() {
    await expand(fullPath("A/hidden-directory"));
    await expand(fullPath("A/hidden-directory/nested"));
    return treeView.treeEntryForPath(fullPath("A"));
  }

  function pauseRead() {
    const pending = Promise.withResolvers();
    gates.push(pending);
    return pending;
  }

  async function settle() {
    let frames = 0;
    await waitForFrames(() => ++frames === 3);
  }

  async function recreateTree(state) {
    await treeView.destroy();
    treeView.element.remove();
    await mountTree(state);
  }

  async function mountTree(state) {
    treeView = new TreeView(state);
    treeView.element.style.cssText = "width:100%;height:100%";
    fixture.appendChild(treeView.element);
    await expand(projectPath);
    await expand(fullPath("A"));
    await settle();
  }

  function expectSameNativePixel(actual, expected) {
    // Measured row heights can be fractional CSS pixels, while native scroll
    // offsets round to the device-pixel grid. Allow one native pixel only.
    assert.ok(Math.abs(actual - expected) <= 1 / window.devicePixelRatio);
  }

  async function toggleIgnoredNames() {
    lumine.commands.dispatch(treeView.element, "tree-view:toggle-ignored-names");
    await settle();
  }

  function visiblePaths() {
    return treeView.visibleRows.map((entry) => entry.getPath());
  }

  function mountedPaths() {
    return Array.from(treeView.list.querySelectorAll(".tree-view-row"), (row) =>
      row.treeEntry.getPath(),
    );
  }

  function rowFor(entry) {
    return treeView.rowViews.get(entry)?.element;
  }

  async function trackIgnoredPaths(t, { multipleRoots = false, versioned = false } = {}) {
    let generation = versioned ? 1 : undefined;
    const ignored = new Set();
    const callbacks = new Set();
    const checks = new Set();
    const key = (file) => path.relative(temporaryPath, file).split(path.sep).join("/");
    const repository = {
      getWorkingDirectory: () => temporaryPath,
      getStatusPathKey: key,
      getStatusSnapshot: () => ({ initialized: true, includesIgnored: true, generation }),
      getDirectoryStatusSummary: () => null,
      getPathStatusSummary: () => null,
      isSubmodule: () => false,
      isPathIgnoredCached(file) {
        checks.add(file);
        for (const root of ignored)
          if (root === file || file.startsWith(root + path.sep)) return true;
        return false;
      },
      onDidChangeStatusPaths(callback) {
        callbacks.add(callback);
        return new Disposable(() => callbacks.delete(callback));
      },
    };
    const getForPath = lumine.repositories.getForPath.bind(lumine.repositories);
    repositoryLookup = t.mock.method(lumine.repositories, "getForPath", (file) =>
      file?.startsWith(temporaryPath + path.sep) ? repository : getForPath(file),
    );
    t.mock.method(Directory.prototype, "watch", async () => {});
    if (multipleRoots) t.mock.method(lumine.project, "getPaths", () => [projectPath, pinnedPath]);
    lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
    await recreateTree({});
    if (multipleRoots) {
      await expand(pinnedPath);
      await expand(path.join(pinnedPath, "nested"));
    }
    checks.clear();
    function notify(files = [], directories = [], reset = false) {
      if (versioned) generation++;
      const change = {
        generation,
        reset,
        files: [],
        directories: [],
        ignoredFiles: files.map(key),
        ignoredDirectories: directories.map(key),
      };
      for (const callback of callbacks) callback(change);
    }
    return { ignored, checks, notify };
  }

  function expectFullProjection() {
    const snapshot = () =>
      treeView.visibleRows.map((entry) => [
        entry.getPath(),
        entry.index,
        entry.positionInSet,
        entry.setSize,
        entry.top,
        entry.subtreeEndIndex,
      ]);
    const actual = snapshot();
    assert.deepEqual(mountedPaths(), visiblePaths());
    treeView.rebuildVisibleRows();
    assert.deepEqual(actual, snapshot());
  }

  it("consults Git during a pending update and reuses the current status on the next toggle", async (t) => {
    const { ignored, checks, notify } = await trackIgnoredPaths(t, { versioned: true });
    const target = fullPath("A/item-049.txt");
    const entry = treeView.treeEntryForPath(target);
    lumine.config.set("tree-view.hideVcsIgnoredFiles", false);
    ignored.add(target);
    notify([target]);
    checks.clear();
    lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
    assert.ok(checks.has(target));
    assert.ok(!visiblePaths().includes(target));
    await conditionPromise(() => entry.item.status === "ignored");
    await settle();
    lumine.config.set("tree-view.hideVcsIgnoredFiles", false);
    checks.clear();
    lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
    assert.ok(!checks.has(target));
    assert.ok(!visiblePaths().includes(target));
    ignored.delete(target);
    notify([target]);
    await settle();
    assert.ok(visiblePaths().includes(target));
  });

  it("applies coalesced ignored changes across roots once and keeps the selected anchor", async (t) => {
    const { ignored, checks, notify } = await trackIgnoredPaths(t, { multipleRoots: true });
    const first = fullPath("A/item-048.ignored");
    const second = path.join(pinnedPath, "nested", "inside.txt");
    const anchor = treeView.treeEntryForPath(fullPath("A/item-050.txt"));
    const row = rowFor(anchor);
    treeView.selectEntry(treeView.treeEntryForPath(first));
    treeView.selectMultipleEntries(anchor);
    treeView.setScrollTop(anchor.top + 4);
    await settle();
    const anchorY = row.getBoundingClientRect().top;
    const snapshots = observePresentation(t);
    ignored.add(first);
    notify([first]);
    ignored.add(second);
    notify([second]);
    await settle();
    assert.equal(snapshots.length, 1);
    assert.ok(!snapshots[0].includes(first) && !snapshots[0].includes(second));
    assert.ok(!checks.has(fullPath("A/item-020.txt")));
    assert.deepEqual(treeView.getSelectedEntries(), [anchor]);
    assert.equal(rowFor(anchor), row);
    expectSameNativePixel(row.getBoundingClientRect().top, anchorY);
    expectFullProjection();
    ignored.clear();
    notify([first, second]);
    await settle();
    assert.ok(visiblePaths().includes(first) && visiblePaths().includes(second));
    expectFullProjection();
  });

  it("rechecks an expanded ignored subtree on reveal and preserves mixed extension ordering", async (t) => {
    const { ignored, notify } = await trackIgnoredPaths(t);
    const parent = await expandHiddenTree();
    const dir = fullPath("A/hidden-directory");
    const child = fullPath("A/hidden-directory/nested/deep.txt");
    const deep = treeView.treeEntryForPath(child);
    treeView.selectEntry(deep);
    lumine.config.set("tree-view.sortFoldersBeforeFiles", false);
    lumine.config.set("tree-view.sortByExtension", true);
    ignored.add(dir);
    notify([], [dir]);
    await settle();
    assert.equal(deep.index, -1);
    assert.equal(treeView.selectedEntry(), parent);
    expectFullProjection();

    ignored.add(child);
    notify([child]);
    await settle();
    ignored.delete(dir);
    notify([], [dir]);
    await settle();
    assert.ok(visiblePaths().includes(dir));
    assert.ok(!visiblePaths().includes(child));
    expectFullProjection();
    ignored.delete(child);
    notify([child]);
    await settle();
    assert.equal(treeView.visibleRows[deep.index], deep);
    expectFullProjection();
  });

  it("honours resets, toggles, name filters and new files outside the previous snapshot", async (t) => {
    const { ignored, notify } = await trackIgnoredPaths(t);
    const first = fullPath("A/item-048.ignored");
    const second = fullPath("A/item-049.txt");
    const added = fullPath("A/new.txt");
    const branch = treeView.treeEntryForPath(fullPath("A"));
    ignored.add(first);
    notify([first]);
    ignored.add(second);
    notify([], [], true);
    await settle();
    assert.ok(!visiblePaths().includes(first) && !visiblePaths().includes(second));
    lumine.config.set("tree-view.hideVcsIgnoredFiles", false);
    ignored.clear();
    notify([first, second]);
    await settle();
    assert.ok(visiblePaths().includes(first) && visiblePaths().includes(second));
    lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
    lumine.config.set("tree-view.hideIgnoredNames", true);
    fs.writeFileSync(added, "new");
    ignored.add(added);
    notify([added]);
    await branch.directory.reloadAsync({ rescan: true });
    await settle();
    assert.ok(!visiblePaths().includes(added));
    ignored.clear();
    notify([first, added]);
    await settle();
    assert.ok(visiblePaths().includes(added));
    assert.ok(!visiblePaths().includes(first));
    expectFullProjection();
  });

  function observePresentation(t) {
    const snapshots = [];
    const renderVisibleRows = treeView.renderVisibleRows;
    t.mock.method(treeView, "renderVisibleRows", function () {
      renderVisibleRows.call(this);
      snapshots.push(mountedPaths());
    });
    return snapshots;
  }

  it("keeps surviving models, DOM and the visible scroll anchor in both toggle directions", async (t) => {
    const root = treeView.roots[0];
    const parent = treeView.treeEntryForPath(fullPath("A"));
    // The first watcher reconciliation belongs to initial loading. Let it
    // finish before checking that filter changes schedule no further reads.
    await conditionPromise(
      () =>
        [root, parent].every(
          ({ directory }) =>
            !directory.listingTask &&
            !directory.watchReloadTimer &&
            (!directory.watchSubscription || directory.listingGeneration >= 2),
        ),
      "initial directory scans and watcher reconciliation",
    );
    const reload = t.mock.method(Directory.prototype, "reloadAsync");
    const toggleWithoutReading = async () => {
      reload.mock.resetCalls();
      lumine.commands.dispatch(treeView.element, "tree-view:toggle-ignored-names");
      await flushMicrotasks();
      // Native watchers may independently reconcile on later frames. The
      // command and its queued work must not start a filesystem listing.
      assert.equal(reload.mock.callCount(), 0);
      await settle();
    };
    const anchor = treeView.treeEntryForPath(fullPath("A/item-050.txt"));
    const rootRow = rowFor(root);
    const parentRow = rowFor(parent);
    const anchorRow = rowFor(anchor);
    treeView.setScrollTop(anchor.top + 5);
    await settle();
    const anchorY = anchorRow.getBoundingClientRect().top;
    const originalScrollTop = treeView.scroller.scrollTop;
    const snapshots = observePresentation(t);

    await toggleWithoutReading();

    assert.equal(lumine.config.get("tree-view.hideIgnoredNames"), true);
    assert.equal(treeView.roots[0], root);
    assert.equal(treeView.treeEntryForPath(parent.getPath()), parent);
    assert.equal(treeView.treeEntryForPath(anchor.getPath()), anchor);
    assert.equal(rowFor(root), rootRow);
    assert.equal(rowFor(parent), parentRow);
    assert.equal(rowFor(anchor), anchorRow);
    expectSameNativePixel(anchorRow.getBoundingClientRect().top, anchorY);
    assert.ok(treeView.scroller.scrollTop > 0);
    assert.ok(treeView.scroller.scrollTop < originalScrollTop);
    assert.ok(!visiblePaths().includes(fullPath("A/item-048.ignored")));
    assert.ok(snapshots.length > 0);
    assert.equal(
      snapshots.every((rows) => rows.includes(anchor.getPath())),
      true,
    );

    await toggleWithoutReading();

    assert.equal(rowFor(anchor), anchorRow);
    expectSameNativePixel(anchorRow.getBoundingClientRect().top, anchorY);
    expectSameNativePixel(treeView.scroller.scrollTop, originalScrollTop);
    assert.ok(visiblePaths().includes(fullPath("A/item-048.ignored")));
    assert.deepEqual(mountedPaths(), visiblePaths());
    assert.equal(
      snapshots.every((rows) => rows.includes(anchor.getPath())),
      true,
    );
  });

  it("selects the nearest visible ancestor when the selected entry becomes hidden", async () => {
    const parent = await expandHiddenTree();
    const hidden = treeView.treeEntryForPath(fullPath("A/hidden-directory/nested/deep.txt"));
    treeView.selectEntry(hidden);

    await toggleIgnoredNames();

    assert.deepEqual(treeView.getSelectedEntries(), [parent]);
    assert.equal(treeView.selectedEntry(), parent);
    assert.equal(rowFor(parent).classList.contains("selected"), true);
    assert.deepEqual(treeView.getSelectionSnapshot().paths, [parent.getPath()]);
  });

  it("keeps the nearest surviving row at its previous screen position when the anchor is hidden", async () => {
    const hidden = treeView.treeEntryForPath(fullPath("A/item-048.ignored"));
    const neighbor = treeView.treeEntryForPath(fullPath("A/item-049.txt"));
    const neighborRow = rowFor(neighbor);
    treeView.setScrollTop(hidden.top + 5);
    await settle();
    const neighborY = neighborRow.getBoundingClientRect().top;

    await toggleIgnoredNames();

    assert.ok(!visiblePaths().includes(hidden.getPath()));
    assert.equal(rowFor(neighbor), neighborRow);
    expectSameNativePixel(neighborRow.getBoundingClientRect().top, neighborY);
    assert.ok(treeView.scroller.scrollTop > 0);
  });

  it("retains surviving multiple selections and their focused entry", async () => {
    const hidden = treeView.treeEntryForPath(fullPath("A/item-048.ignored"));
    const first = treeView.treeEntryForPath(fullPath("A/item-049.txt"));
    const focused = treeView.treeEntryForPath(fullPath("A/item-050.txt"));
    treeView.selectEntry(hidden);
    treeView.selectMultipleEntries(first);
    treeView.selectMultipleEntries(focused);

    await toggleIgnoredNames();

    assert.ok(treeView.getSelectedEntries().includes(first));
    assert.ok(treeView.getSelectedEntries().includes(focused));
    assert.ok(!treeView.getSelectedEntries().includes(hidden));
    assert.equal(treeView.selectedEntry(), focused);
    assert.equal(rowFor(first).classList.contains("selected"), true);
    assert.equal(rowFor(focused).classList.contains("selected"), true);
  });

  it("restores a hidden expanded subtree with its existing directory models", async () => {
    const hidden = await expand(fullPath("A/hidden-directory"));
    const nested = await expand(fullPath("A/hidden-directory/nested"));
    const deep = treeView.treeEntryForPath(fullPath("A/hidden-directory/nested/deep.txt"));

    await toggleIgnoredNames();

    assert.ok(!visiblePaths().includes(hidden.getPath()));
    assert.ok(!visiblePaths().includes(nested.getPath()));
    assert.ok(!visiblePaths().includes(deep.getPath()));

    await toggleIgnoredNames();

    assert.equal(treeView.treeEntryForPath(hidden.getPath()), hidden);
    assert.equal(treeView.treeEntryForPath(nested.getPath()), nested);
    assert.equal(treeView.treeEntryForPath(deep.getPath()), deep);
    assert.equal(hidden.isExpanded, true);
    assert.equal(nested.isExpanded, true);
    assert.ok(visiblePaths().includes(deep.getPath()));
    assert.deepEqual(mountedPaths(), visiblePaths());
  });

  it("updates ignored styling and visibility when the core patterns change", async () => {
    const entry = treeView.treeEntryForPath(fullPath("A/item-050.txt"));
    const row = rowFor(entry);
    const survivor = treeView.treeEntryForPath(fullPath("A/item-049.txt"));
    const survivorRow = rowFor(survivor);
    assert.equal(row.classList.contains("ignored-name"), false);

    lumine.config.set("core.ignoredNames", ["item-050.txt"]);
    await settle();

    assert.equal(treeView.treeEntryForPath(entry.getPath()), entry);
    assert.equal(rowFor(entry), row);
    assert.equal(row.classList.contains("ignored-name"), true);
    await toggleIgnoredNames();
    assert.ok(!visiblePaths().includes(entry.getPath()));

    lumine.config.set("core.ignoredNames", ["*.ignored"]);
    await settle();

    assert.equal(treeView.treeEntryForPath(entry.getPath()), entry);
    assert.ok(visiblePaths().includes(entry.getPath()));
    assert.equal(rowFor(entry).classList.contains("ignored-name"), false);
    assert.equal(rowFor(survivor), survivorRow);
    assert.ok(!visiblePaths().includes(fullPath("A/item-048.ignored")));
  });

  it("keeps keyboard navigation and revealing a path on visible rows", async () => {
    const parent = await expandHiddenTree();
    const firstVisibleChild = treeView.treeEntryForPath(fullPath("A/visible-directory"));
    const hiddenPath = fullPath("A/hidden-directory/nested/deep.txt");
    await toggleIgnoredNames();

    treeView.selectEntry(parent);
    lumine.commands.dispatch(treeView.element, "core:move-down");
    assert.equal(treeView.selectedEntry(), firstVisibleChild);

    treeView.selectEntry(parent);
    lumine.commands.dispatch(treeView.element, "tree-view:expand-item");
    assert.equal(treeView.selectedEntry(), firstVisibleChild);

    assert.equal(await treeView.revealPath(hiddenPath, { show: false, focus: false }), "excluded");

    assert.equal(treeView.selectedEntry(), firstVisibleChild);
    assert.ok(visiblePaths().includes(treeView.selectedEntry().getPath()));
    assert.ok(!visiblePaths().includes(hiddenPath));
  });

  it("applies the same filter to expanded directories in special root sections", async () => {
    const pinnedIgnoredFile = fullPath("A/item-048.ignored");
    const authoredPaths = [pinnedPath, pinnedIgnoredFile];
    const section = treeView.addSpecialRoot({
      name: "Pinned",
      className: "filter-pins",
      entryClassName: "filter-pin-entry",
      getEntries: () => authoredPaths,
    });
    const pinned = section.entries[0];
    await pinned.expand();
    const nested = pinned.children.find((entry) => entry.name === "nested");
    await nested.expand();
    const survivor = nested.children.find((entry) => entry.name === "inside.txt");
    const hidden = nested.children.find((entry) => entry.name === "inside.ignored");
    const row = rowFor(survivor);

    await toggleIgnoredNames();

    assert.ok(visiblePaths().includes(pinned.getPath()));
    assert.ok(visiblePaths().includes(survivor.getPath()));
    assert.ok(!visiblePaths().includes(hidden.getPath()));
    assert.equal(rowFor(survivor), row);
    assert.deepEqual(
      treeView.visibleRows
        .filter((entry) => entry.parent === section.root)
        .map((entry) => entry.getPath()),
      authoredPaths,
    );

    await toggleIgnoredNames();

    assert.equal(section.entries[0], pinned);
    assert.ok(pinned.children.includes(nested));
    assert.equal(nested.isExpanded, true);
    assert.ok(visiblePaths().includes(hidden.getPath()));
    assert.equal(rowFor(survivor), row);
    assert.deepEqual(
      treeView.visibleRows
        .filter((entry) => entry.parent === section.root)
        .map((entry) => entry.getPath()),
      authoredPaths,
    );
  });

  it("refreshes VCS visibility from configuration and cached repository snapshots", async (t) => {
    const firstPath = fullPath("A/item-048.ignored");
    const secondPath = fullPath("A/item-049.txt");
    const ignoredPaths = new Set([firstPath]);
    const callbacks = new Set();
    const repository = {
      getWorkingDirectory: () => projectPath,
      isSubmodule: () => false,
      getDirectoryStatusSummary: () => null,
      getPathStatusSummary: () => null,
      isPathIgnoredCached: (candidate) => ignoredPaths.has(candidate),
      getStatusSnapshot: () => ({
        initialized: true,
        includesIgnored: true,
        files: Array.from(ignoredPaths, (path) => ({ path, ignored: true })),
      }),
      onDidChangeStatusSnapshot(callback) {
        callbacks.add(callback);
        return new Disposable(() => callbacks.delete(callback));
      },
    };
    const getForPath = lumine.repositories.getForPath.bind(lumine.repositories);
    repositoryLookup = t.mock.method(lumine.repositories, "getForPath", (candidate) =>
      candidate === projectPath || candidate?.startsWith(projectPath + path.sep)
        ? repository
        : getForPath(candidate),
    );
    await recreateTree({});
    const root = treeView.roots[0];
    const first = treeView.treeEntryForPath(firstPath);
    const second = treeView.treeEntryForPath(secondPath);
    const secondRow = rowFor(second);

    lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
    await settle();

    assert.ok(!visiblePaths().includes(firstPath));
    assert.ok(visiblePaths().includes(secondPath));
    assert.equal(rowFor(second), secondRow);
    ignoredPaths.clear();
    ignoredPaths.add(secondPath);
    for (const callback of Array.from(callbacks)) callback();
    await conditionPromise(
      () => visiblePaths().includes(firstPath) && !visiblePaths().includes(secondPath),
    );
    await settle();

    assert.equal(treeView.roots[0], root);
    assert.equal(treeView.treeEntryForPath(firstPath), first);

    lumine.config.set("tree-view.hideVcsIgnoredFiles", false);
    await settle();

    assert.equal(treeView.treeEntryForPath(secondPath), second);
    assert.ok(visiblePaths().includes(secondPath));
  });

  it("keeps the current sort projection and anchor when an older directory read completes", async (t) => {
    const parent = treeView.treeEntryForPath(fullPath("A"));
    const anchor = treeView.treeEntryForPath(fullPath("A/item-050.txt"));
    const anchorRow = rowFor(anchor);
    const lateDirectory = treeView.treeEntryForPath(fullPath("A/visible-directory"));
    treeView.setScrollTop(anchor.top + 5);
    await settle();
    const anchorY = anchorRow.getBoundingClientRect().top;
    const pending = pauseRead();
    const readdir = treeFS.promises.readdir;
    t.mock.method(treeFS.promises, "readdir", function (directoryPath, ...args) {
      if (directoryPath === parent.getPath() && !pending.started) {
        pending.started = true;
        return pending.promise.then(() => readdir.call(this, directoryPath, ...args));
      }
      return readdir.call(this, directoryPath, ...args);
    });
    const reading = parent.directory.reloadAsync({ rescan: true });
    operations.push(reading);
    await conditionPromise(() => pending.started);
    fs.writeFileSync(fullPath("A/aaa.txt"), "new entry");

    lumine.config.set("tree-view.sortFoldersBeforeFiles", false);
    await settle();

    assert.ok(anchor.index < lateDirectory.index);
    assert.equal(rowFor(anchor), anchorRow);
    expectSameNativePixel(anchorRow.getBoundingClientRect().top, anchorY);
    pending.resolve();
    await reading;
    await settle();

    assert.equal(treeView.treeEntryForPath(fullPath("A")), parent);
    assert.equal(
      treeView.visibleRows.find((entry) => entry.parent === parent).getPath(),
      fullPath("A/aaa.txt"),
    );
    assert.ok(anchor.index < lateDirectory.index);
    assert.equal(rowFor(anchor), anchorRow);
    expectSameNativePixel(anchorRow.getBoundingClientRect().top, anchorY);
    assert.deepEqual(mountedPaths(), visiblePaths());
  });

  it("restores saved expansion below an initially hidden directory when it becomes visible", async () => {
    await expandHiddenTree();
    await toggleIgnoredNames();
    const state = JSON.parse(JSON.stringify(treeView.serialize()));
    await recreateTree(state);
    const deepPath = fullPath("A/hidden-directory/nested/deep.txt");

    assert.ok(!visiblePaths().includes(fullPath("A/hidden-directory")));
    assert.ok(!visiblePaths().includes(deepPath));
    await toggleIgnoredNames();
    await conditionPromise(() => visiblePaths().includes(deepPath));

    assert.equal(treeView.treeEntryForPath(fullPath("A/hidden-directory")).isExpanded, true);
    assert.equal(treeView.treeEntryForPath(fullPath("A/hidden-directory/nested")).isExpanded, true);
    assert.deepEqual(mountedPaths(), visiblePaths());
  });

  it("restores a remembered child shown between parent restoration and its final publication", async (t) => {
    const parent = await expandHiddenTree();
    parent.collapse();
    await toggleIgnoredNames();
    const pending = pauseRead();
    const restoreTreeEntry = treeView.restoreTreeEntry;
    t.mock.method(treeView, "restoreTreeEntry", async function (entry, isCurrent) {
      await restoreTreeEntry.call(this, entry, isCurrent);
      if (entry === parent) {
        pending.restored = true;
        await pending.promise;
      }
    });
    const reopening = parent.expand();
    operations.push(reopening);
    await conditionPromise(() => pending.restored);
    assert.notEqual(parent.restoringExpansion, null);
    const hidden = parent.children.find((entry) => entry.name === "hidden-directory");
    assert.equal(hidden.isExpanded, false);

    lumine.config.set("tree-view.hideIgnoredNames", false);
    assert.equal(hidden.isExpanded, false);
    pending.resolve();
    await reopening;
    const deepPath = fullPath("A/hidden-directory/nested/deep.txt");
    await conditionPromise(() => visiblePaths().includes(deepPath));

    assert.equal(hidden.isExpanded, true);
    assert.equal(treeView.treeEntryForPath(fullPath("A/hidden-directory/nested")).isExpanded, true);
    assert.deepEqual(mountedPaths(), visiblePaths());
  });

  it("filters a squashed directory by the original path represented by its row", async () => {
    lumine.config.set("tree-view.squashDirectoryNames", true);
    await expand(projectPath);
    const parent = await expand(fullPath("A"));
    const hidden = parent.children.find((entry) => entry.name === "hidden-directory");
    const survivor = parent.children.find((entry) => entry.name === "visible-directory");
    const survivorRow = rowFor(survivor);
    await hidden.expand();

    assert.equal(hidden.getPath(), fullPath("A/hidden-directory/nested"));
    await toggleIgnoredNames();

    assert.ok(!visiblePaths().includes(hidden.getPath()));
    assert.ok(!visiblePaths().includes(fullPath("A/hidden-directory/nested/deep.txt")));
    assert.equal(rowFor(survivor), survivorRow);
    await toggleIgnoredNames();

    assert.ok(parent.children.includes(hidden));
    assert.equal(hidden.isExpanded, true);
    assert.ok(visiblePaths().includes(fullPath("A/hidden-directory/nested/deep.txt")));
    assert.equal(rowFor(survivor), survivorRow);
  });

  it("keeps a nearby viewport position when a long expanded subtree hides the scroll anchor", async () => {
    for (let index = 0; index < 30; index++) {
      fs.writeFileSync(
        fullPath(`A/hidden-directory/nested/deep-${String(index).padStart(2, "0")}.txt`),
        "deep",
      );
      fs.writeFileSync(fullPath(`A/aaa-prefix-${String(index).padStart(2, "0")}.txt`), "prefix");
    }
    // Files precede the hidden directory so a zero scroll offset would show
    // unrelated prefix rows after the expanded subtree disappears.
    lumine.config.set("tree-view.sortFoldersBeforeFiles", false);
    const parent = treeView.treeEntryForPath(fullPath("A"));
    await parent.directory.reloadAsync();
    await expand(fullPath("A/hidden-directory"));
    const hidden = await expand(fullPath("A/hidden-directory/nested"));
    const deep = treeView.treeEntryForPath(fullPath("A/hidden-directory/nested/deep-15.txt"));
    const following = treeView.visibleRows
      .slice(hidden.subtreeEndIndex)
      .find((entry) => entry.name === "item-001.txt");
    treeView.setScrollTop(deep.top + 5);
    await settle();
    const oldOffset =
      rowFor(deep).getBoundingClientRect().top - treeView.scroller.getBoundingClientRect().top;
    assert.ok(following.top - treeView.scroller.scrollTop > treeView.scroller.clientHeight);

    await toggleIgnoredNames();

    assert.ok(treeView.scroller.scrollTop > 0);
    assert.ok(visiblePaths().includes(following.getPath()));
    const newOffset =
      rowFor(following).getBoundingClientRect().top - treeView.scroller.getBoundingClientRect().top;
    expectSameNativePixel(newOffset, oldOffset);
  });

  it("uses the latest filter when an asynchronous expansion finishes after rapid toggles", async (t) => {
    const parent = treeView.treeEntryForPath(fullPath("A/visible-directory"));
    const pending = pauseRead();
    const reloadAsync = Directory.prototype.reloadAsync;
    t.mock.method(Directory.prototype, "reloadAsync", function (options) {
      if (this === parent.directory && !pending.started) {
        pending.started = true;
        return pending.promise.then(() => reloadAsync.call(this, options));
      }
      return reloadAsync.call(this, options);
    });
    const expanding = parent.expand();
    operations.push(expanding);
    await conditionPromise(() => pending.started);
    const root = treeView.roots[0];

    await toggleIgnoredNames();
    await toggleIgnoredNames();
    await toggleIgnoredNames();
    assert.equal(treeView.roots[0], root);
    assert.equal(treeView.treeEntryForPath(parent.getPath()), parent);

    pending.resolve();
    await expanding;
    await settle();

    assert.equal(parent.isExpanded, true);
    assert.ok(visiblePaths().includes(fullPath("A/visible-directory/inside.txt")));
    assert.ok(!visiblePaths().includes(fullPath("A/visible-directory/inside.ignored")));
    assert.deepEqual(mountedPaths(), visiblePaths());

    await toggleIgnoredNames();

    assert.ok(visiblePaths().includes(fullPath("A/visible-directory/inside.ignored")));
    assert.equal(treeView.treeEntryForPath(parent.getPath()), parent);
  });
});

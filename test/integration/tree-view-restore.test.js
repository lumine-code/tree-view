const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Directory = require("../../lib/entries/directory");
const TreeView = require("../../lib/tree-view");
const TreeRowWindow = require("../../lib/rows/tree-row-window");
const listingBudget = require("../../lib/entries/listing-budget");

describe("TreeView restoring expanded descendants", () => {
  let originalProjectPaths;
  let originalSettings;
  let temporaryPath;
  let projectPath;
  let otherProjectPath;
  let treeView;
  let gates;
  let operations;
  const settings = {
    "tree-view.squashDirectoryNames": false,
    "tree-view.hideIgnoredNames": false,
    "tree-view.hideVcsIgnoredFiles": false,
    "tree-view.autoReveal": false,
    "tree-view.stickyHeaders": "none",
  };

  beforeEach(async () => {
    originalProjectPaths = lumine.project.getPaths();
    originalSettings = {};
    for (const [key, value] of Object.entries(settings)) {
      originalSettings[key] = lumine.config.get(key);
      lumine.config.set(key, value);
    }
    gates = [];
    operations = [];
    temporaryPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-restore-")));
    projectPath = path.join(temporaryPath, "project");
    otherProjectPath = path.join(temporaryPath, "other");
    for (const directory of ["A/B/C", "A/S", "A/closed"]) {
      fs.mkdirSync(fullPath(directory), { recursive: true });
    }
    for (const filename of [
      "A/B/one.txt",
      "A/B/two.txt",
      "A/B/C/deep.txt",
      "A/S/sibling.txt",
      "A/closed/hidden.txt",
    ]) {
      fs.writeFileSync(fullPath(filename), filename);
    }
    fs.mkdirSync(otherProjectPath);
    fs.writeFileSync(path.join(otherProjectPath, "other.txt"), "other");
    lumine.project.setPaths([projectPath, otherProjectPath]);
    treeView = new TreeView({
      directoryExpansionStates: {
        [projectPath]: { isExpanded: false },
        [otherProjectPath]: { isExpanded: false },
      },
    });
    await expand(projectPath);
  });

  afterEach(async () => {
    for (const pending of gates) pending.resolve();
    await Promise.allSettled(operations);
    await treeView?.destroy();
    lumine.project.setPaths(originalProjectPaths);
    for (const [key, value] of Object.entries(originalSettings)) lumine.config.set(key, value);
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(temporaryPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function fullPath(relativePath) {
    return path.join(projectPath, ...relativePath.split("/"));
  }

  function gate() {
    const pending = { ...Promise.withResolvers(), started: false, directory: null, loading: null };
    gates.push(pending);
    return pending;
  }

  function track(promise) {
    operations.push(promise);
    return promise;
  }

  async function expand(entryPath) {
    const entry = treeView.treeEntryForPath(entryPath);
    await track(entry.expand());
    await entry.entriesLoadedPromise;
    return entry;
  }

  async function prepareExpandedTree(relativePaths) {
    const parent = await expand(fullPath("A"));
    for (const relativePath of relativePaths) await expand(fullPath(relativePath));
    const expandedRows = visiblePaths();
    parent.collapse();
    return { parent, expandedRows, collapsedRows: visiblePaths() };
  }

  function visiblePaths() {
    return treeView.visibleRows.map((entry) => entry.getPath());
  }

  function mountedPaths() {
    return Array.from(treeView.list.querySelectorAll(".tree-view-row"), (row) =>
      row.treeEntry.getPath(),
    );
  }

  function holdDirectoryLoads(t, delayedPaths) {
    const reloadAsync = Directory.prototype.reloadAsync;
    const readPaths = [];
    t.mock.method(Directory.prototype, "reloadAsync", function (options) {
      readPaths.push(this.path);
      const pending = delayedPaths.get(this.path)?.shift();
      if (!pending) return reloadAsync.call(this, options);
      pending.started = true;
      pending.directory = this;
      pending.loading = pending.promise.then(() => reloadAsync.call(this, options));
      return pending.loading;
    });
    return readPaths;
  }

  it("stops a recursive expansion at ancestor links but still opens sibling aliases", async (t) => {
    const type = process.platform === "win32" ? "junction" : "dir";
    const back = fullPath("A/B/back");
    const alias = fullPath("A/alias");
    t.mock.method(Directory.prototype, "watch", async () => {});
    // Bound a failed recursive walk even if the filesystem follows the loop.
    const read = Directory.prototype.reloadAsync;
    const visits = [];
    t.mock.method(Directory.prototype, "reloadAsync", function (options) {
      if (this.path === back || this.path.startsWith(back + path.sep)) {
        visits.push(this.path);
        if (this.path !== back) return Promise.resolve();
      }
      return read.call(this, options);
    });
    fs.symlinkSync(fullPath("A"), back, type);
    fs.symlinkSync(fullPath("A/closed"), alias, type);
    try {
      const parent = treeView.treeEntryForPath(fullPath("A"));
      await track(parent.expand(true));
      assert.deepEqual(visits, []);
      assert.ok(treeView.treeEntryForPath(alias).isExpanded);
      assert.ok(treeView.treeEntryForPath(fullPath("A/closed")).isExpanded);
      assert.ok(treeView.treeEntryForPath(fullPath("A/B/C")).isExpanded);
      const link = treeView.treeEntryForPath(back);
      assert.ok(link.directory.symlink && !link.isExpanded);
      await track(link.expand());
      assert.ok(link.isExpanded);
      assert.deepEqual(visits, [back]);
    } finally {
      fs.unlinkSync(alias);
      fs.unlinkSync(back);
    }
  });

  function observePresentation(t) {
    const snapshots = [];
    const renderVisibleRows = treeView.renderVisibleRows;
    t.mock.method(treeView, "rebuildVisibleRows");
    t.mock.method(treeView, "renderVisibleRows", function () {
      renderVisibleRows.call(this);
      snapshots.push(mountedPaths());
    });
    return snapshots;
  }

  async function attachLoadedTree(t) {
    await conditionPromise(() => treeView.rootsLoadingView.hidden);
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../../styles/main.css"),
    );
    t.after(() => {
      treeView.element.remove();
      stylesheet.dispose();
    });
    treeView.element.style.cssText =
      "position:fixed;inset:0;width:300px;height:80px;--tree-view-background-color:rgb(24, 25, 26)";
    globalThis.attachToDOM(treeView.element);
    treeView.refreshViewportMetrics();
  }

  it("publishes recursive siblings together while their watchers start in bounded groups", async (t) => {
    await expand(fullPath("A"));
    const parent = treeView.treeEntryForPath(fullPath("A/closed"));
    for (let i = 0; i < 12; i++) {
      fs.mkdirSync(fullPath("A/closed/branch-" + i));
      fs.writeFileSync(fullPath("A/closed/branch-" + i + "/leaf.txt"), "");
    }
    const ready = gate();
    let waiting = 0;
    t.mock.method(Directory.prototype, "watch", async function () {
      if (this.name.startsWith("branch-")) {
        waiting++;
        await ready.promise;
      }
    });
    const callbacks = [];
    const owner = {
      requestAnimationFrame: (fn) => callbacks.push(fn),
      cancelAnimationFrame() {},
    };
    const schedule = treeView.expansionFrame.schedule.bind(treeView.expansionFrame);
    t.mock.method(treeView.expansionFrame, "schedule", (_, callback) => schedule(owner, callback));
    const render = t.mock.method(treeView, "renderVisibleRows");
    const opening = track(parent.expand(true));
    await conditionPromise(() => waiting === 8, "eight pending directory watchers");
    assert.equal(callbacks.length, 1);
    assert.equal(render.mock.callCount(), 0);
    callbacks[0]();
    assert.equal(render.mock.callCount(), 1);
    assert.equal(treeView.visibleRows.filter((row) => row.name === "leaf.txt").length, 8);
    ready.resolve();
    await opening;
    assert.equal(waiting, 12);
    assert.equal(treeView.visibleRows.filter((row) => row.name === "leaf.txt").length, 12);
    assert.equal(render.mock.callCount(), 2);
    callbacks.at(-1)();
    assert.equal(render.mock.callCount(), 2);
  });

  it("keeps the selected row and its screen offset while projects are added and reordered", async (t) => {
    await expand(fullPath("A"));
    await expand(fullPath("A/B"));
    await attachLoadedTree(t);
    if (treeView.measureRowHeights()) treeView.rebuildVisibleRows();
    const target = treeView.treeEntryForPath(fullPath("A/B/one.txt"));
    treeView.selectEntry(target);
    treeView.setScrollTop(target.top - 28);
    const row = treeView.elementForTreeEntry(target);
    const top = row.getBoundingClientRect().top;
    const changes = [];
    const subscription = treeView.onDidChangeSelection((state) => changes.push(state.paths));
    t.after(() => subscription.dispose());
    const update = t.mock.method(treeView, "updateRoots");
    const added = path.join(temporaryPath, "added");
    fs.mkdirSync(added);
    fs.writeFileSync(path.join(added, "new.txt"), "new");
    const delayed = gate();
    holdDirectoryLoads(t, new Map([[added, [delayed]]]));
    const check = () => {
      assert.ok(treeView.selectedEntry() === target, "selection retained");
      assert.ok(treeView.elementForTreeEntry(target) === row && row.isConnected, "row retained");
      assert.ok(Math.abs(row.getBoundingClientRect().top - top) <= 1, "same physical row position");
      assert.equal(treeView.rootsLoadingView.hidden, true);
      assert.deepEqual(changes, []);
    };
    lumine.project.setPaths([added, projectPath, otherProjectPath]);
    await conditionPromise(() => delayed.started);
    check();
    delayed.resolve();
    await update.mock.calls.at(-1).result;
    await new Promise(requestAnimationFrame);
    check();
    lumine.project.setPaths([otherProjectPath, projectPath]);
    await Promise.resolve();
    await update.mock.calls.at(-1).result;
    check();
    assert.deepEqual(
      treeView.roots.map((root) => root.getPath()),
      [otherProjectPath, projectPath],
    );
  });

  it("presents the initial root headers and then a single complete multi-root listing", async (t) => {
    await conditionPromise(() => treeView.rootsLoadingView.hidden);
    const delayed = gate();
    holdDirectoryLoads(t, new Map([[projectPath, [delayed]]]));
    const snapshots = observePresentation(t);
    const restoring = track(
      treeView.updateRoots({
        [projectPath]: { isExpanded: true },
        [otherProjectPath]: { isExpanded: true },
      }),
    );
    await conditionPromise(() => delayed.started);
    await treeView.roots[1].entriesLoadedPromise;
    assert.deepEqual(snapshots, [[projectPath, otherProjectPath]]);
    delayed.resolve();
    await restoring;
    assert.deepEqual(snapshots, [
      [projectPath, otherProjectPath],
      [projectPath, fullPath("A"), otherProjectPath, path.join(otherProjectPath, "other.txt")],
    ]);
  });

  it("can reveal a ready project while another project is still loading", async (t) => {
    const delayed = gate();
    holdDirectoryLoads(t, new Map([[projectPath, [delayed]]]));
    const restoring = track(
      treeView.updateRoots({
        [projectPath]: { isExpanded: true },
        [otherProjectPath]: { isExpanded: true },
      }),
    );
    await conditionPromise(() => delayed.started);
    const target = path.join(otherProjectPath, "other.txt");
    await treeView.revealPath(target, { show: false, focus: false });
    assert.equal(treeView.selectedEntry()?.getPath(), target);
    assert.ok(mountedPaths().includes(target));
    delayed.resolve();
    await restoring;
    assert.equal(treeView.selectedEntry()?.getPath(), target);
    assert.ok(mountedPaths().includes(fullPath("A")));
  });

  it("combines adjacent directory rescans before observers see the refreshed rows", async (t) => {
    await expand(otherProjectPath);
    const snapshots = observePresentation(t);
    const read = gate();
    let waiting = 0;
    const oldRead = fs.promises.readdir.bind(fs.promises);
    t.mock.method(fs.promises, "readdir", (directory, ...args) => {
      if (directory !== projectPath && directory !== otherProjectPath)
        return oldRead(directory, ...args);
      waiting++;
      return read.promise;
    });
    const refreshing = track(
      Promise.all(treeView.roots.map(({ directory }) => directory.reloadAsync({ rescan: true }))),
    );
    await conditionPromise(() => waiting === 2);
    read.resolve([]);
    await refreshing;
    assert.deepEqual(snapshots, [[projectPath, otherProjectPath]]);
    assert.deepEqual(mountedPaths(), [projectPath, otherProjectPath]);
  });

  it("swaps a fast result without exposing the loading indicator", async (t) => {
    await attachLoadedTree(t);
    const stats = await fs.promises.stat(otherProjectPath);
    const stat = fs.promises.stat.bind(fs.promises);
    t.mock.method(fs.promises, "stat", (filePath, ...args) =>
      filePath === otherProjectPath ? Promise.resolve(stats) : stat(filePath, ...args),
    );
    lumine.project.setPaths([otherProjectPath]);
    const restoring = track(treeView.updateRoots());
    const status = treeView.rootsLoadingView;
    assert.equal(getComputedStyle(status).opacity, "0");
    assert.ok(treeView.viewport.querySelector(".tree-view-previous"));
    await restoring;
    assert.equal(status.hidden, true);
    assert.equal(treeView.viewport.querySelector(".tree-view-previous"), null);
    assert.deepEqual(mountedPaths(), [otherProjectPath]);
  });

  it("keeps a noninteractive view of the last complete rows through superseded project loads", async (t) => {
    await expand(fullPath("A"));
    await attachLoadedTree(t);
    treeView.setScrollTop(25);
    const row = treeView.elementForTreeEntry(treeView.treeEntryForPath(fullPath("A")));
    const top = row.getBoundingClientRect().top;
    const oldText = treeView.list.textContent;
    const first = gate();
    const next = gate();
    holdDirectoryLoads(
      t,
      new Map([
        [otherProjectPath, [first]],
        [projectPath, [next]],
      ]),
    );

    lumine.project.setPaths([otherProjectPath]);
    const switching = track(treeView.updateRoots({ [otherProjectPath]: { isExpanded: true } }));
    const previous = treeView.viewport.querySelector(".tree-view-previous");
    assert.ok(previous.inert);
    assert.equal(previous.getAttribute("aria-hidden"), "true");
    assert.equal(previous.querySelector(".tree-view-root").textContent, oldText);
    assert.equal(row.isConnected, false);
    const copy = previous.querySelector("[data-name=A]");
    assert.equal(treeView.treeEntryForElement(copy), null);
    assert.equal(getComputedStyle(copy).visibility, "visible");
    assert.equal(copy.closest(".entry").getBoundingClientRect().top, top);
    assert.equal(getComputedStyle(treeView.list).visibility, "hidden");
    await conditionPromise(() => first.started);
    const status = treeView.rootsLoadingView;
    for (const animation of status.getAnimations()) animation.finish();
    assert.equal(getComputedStyle(status).opacity, "1");
    assert.equal(getComputedStyle(status).backgroundColor, "rgb(24, 25, 26)");

    lumine.project.setPaths([projectPath]);
    const latest = track(treeView.updateRoots());
    await conditionPromise(() => next.started);
    first.resolve();
    await switching;
    assert.ok(previous.isConnected);
    assert.equal(treeView.viewport.querySelectorAll(".tree-view-previous").length, 1);
    assert.equal(treeView.rootsLoadingView.hidden, false);
    assert.equal(getComputedStyle(status).opacity, "1");
    next.resolve();
    await latest;
    assert.equal(previous.isConnected, false);
    assert.equal(treeView.rootsLoadingView.hidden, true);
    assert.equal(getComputedStyle(treeView.list).visibility, "visible");
    assert.deepEqual(mountedPaths(), [projectPath, fullPath("A")]);
  });

  it("releases the previous frame on teardown while a listing is pending", async (t) => {
    await attachLoadedTree(t);
    const listing = gate();
    holdDirectoryLoads(t, new Map([[projectPath, [listing]]]));
    const restoring = track(treeView.updateRoots());
    await conditionPromise(() => listing.started);
    const previous = treeView.viewport.querySelector(".tree-view-previous");
    assert.ok(previous);
    await treeView.destroy();
    assert.equal(previous.isConnected, false);
    listing.resolve();
    await restoring;
    assert.equal(treeView.rootsLoadingView.hidden, true);
  });

  it("keeps keyboard selection away from unvalidated rows while replacing roots", async (t) => {
    await attachLoadedTree(t);
    const read = gate();
    holdDirectoryLoads(t, new Map([[otherProjectPath, [read]]]));
    const target = path.join(otherProjectPath, "other.txt");
    lumine.project.setPaths([otherProjectPath]);
    const replacement = track(
      treeView.updateRoots(
        { [otherProjectPath]: { isExpanded: true } },
        { selectedPaths: [target], focusedPath: target },
      ),
    );
    await conditionPromise(() => read.started);
    assert.ok(treeView.previousRows?.inert);
    for (const command of [
      "core:move-down",
      "core:select-up",
      "core:move-to-bottom",
      "core:select-all",
    ]) {
      await lumine.commands.dispatch(treeView.element, command);
      assert.deepEqual(treeView.getSelectedEntries(), []);
    }
    read.resolve();
    await replacement;
    assert.equal(treeView.selectedEntry()?.getPath(), target);
    await lumine.commands.dispatch(treeView.element, "core:move-up");
    assert.equal(treeView.selectedEntry()?.getPath(), otherProjectPath);
  });

  for (const mode of ["publishes", "filters", "discards", "cancels"]) {
    it(`${mode} the exact offscreen width together with a wide directory`, async (t) => {
      await attachLoadedTree(t);
      await expand(fullPath("A"));
      const directory = fullPath("A/closed");
      const parent = treeView.treeEntryForPath(directory);
      const oldRows = visiblePaths();
      const oldWidth = treeView.scroller.scrollWidth;
      const read = gate();
      const longName = "Żółć 檔案 e\u0301 fi \u{1f4a1}".repeat(12) + ".txt";
      const names = Array.from({ length: 1200 }, (_, i) => `file-${i}.txt`);
      names.push(longName);
      const visibleCount = names.length;
      if (mode === "filters") {
        // Hide complete runs inside one partially visible width probe.
        const previous = lumine.config.get("core.ignoredNames");
        t.after(() => lumine.config.set("core.ignoredNames", previous));
        lumine.config.set("core.ignoredNames", ["*.wide-hidden"]);
        for (let i = 0; i < 256; i++) names.push(`0-${i}-${"W".repeat(220)}.wide-hidden`);
      }
      const stat = fs.statSync(fullPath("A/B/one.txt"));
      const { readdir, lstat } = fs.promises;
      t.mock.method(fs.promises, "readdir", async (target, ...args) =>
        target === directory ? names : readdir(target, ...args),
      );
      t.mock.method(fs.promises, "lstat", async (target, ...args) =>
        typeof target === "string" && path.dirname(target) === directory
          ? stat
          : lstat(target, ...args),
      );
      t.mock.method(parent.directory, "watch", async () => {});
      const prepare = TreeRowWindow.prototype.prepareWidths;
      t.mock.method(TreeRowWindow.prototype, "prepareWidths", async function (...args) {
        const discard = await prepare.apply(this, args);
        read.started = true;
        await read.promise;
        return discard;
      });

      treeView.selectEntry(parent);
      const loading = track(parent.expand());
      await conditionPromise(() => read.started);
      assert.deepEqual(visiblePaths(), oldRows);
      assert.equal(parent.children.length, 0);
      assert.equal(parent.directory.entries.size, 0);
      assert.equal(treeView.scroller.scrollWidth, oldWidth);
      const probe = treeView.list.querySelector(".tree-view-widths");
      assert.equal(probe.getAttribute("aria-hidden"), "true");
      assert.equal(probe.getAttribute("data-scrollbar"), "none");
      treeView.expandDirectory(false);
      assert.equal(treeView.selectedEntry(), parent);
      if (mode === "discards") {
        parent.collapse();
        await loading;
        assert.equal(probe.isConnected, false);
        assert.deepEqual(visiblePaths(), oldRows);
        assert.equal(treeView.scroller.scrollWidth, oldWidth);
        read.resolve();
        return;
      }

      if (mode === "cancels") {
        // The models have been committed. A collapse before the next
        // projection must also invalidate any pending width probes.
        const presentation = gate();
        t.mock.method(listingBudget, "pauseIfNeeded", () => {
          presentation.started = true;
          return presentation.promise;
        });
        read.resolve();
        await conditionPromise(() => presentation.started);
        assert.equal(parent.children.length, visibleCount);
        assert.equal(parent.directory.entries.size, visibleCount);
        assert.deepEqual(visiblePaths(), oldRows);
        assert.equal(treeView.scroller.scrollWidth, oldWidth);
        parent.collapse();
        await loading;
        assert.equal(probe.isConnected, false);
        assert.equal(parent.children.length, 0);
        presentation.resolve();
        await new Promise(setImmediate);
        assert.deepEqual(visiblePaths(), oldRows);
        assert.equal(treeView.scroller.scrollWidth, oldWidth);
        assert.equal(treeView.selectedEntry(), parent);
        return;
      }

      const publishedWidths = [];
      if (mode === "filters") {
        lumine.config.set("tree-view.hideIgnoredNames", true);
        const render = treeView.renderVisibleRows;
        t.mock.method(treeView, "renderVisibleRows", function (...args) {
          render.apply(this, args);
          if (this.rowWindow) publishedWidths.push(probe.getBoundingClientRect().width);
        });
      }
      read.resolve();
      await loading;
      const wide = parent.children.find((entry) => entry.name === longName);
      assert.ok(wide);
      assert.equal(treeView.elementForTreeEntry(wide), null);
      const reference = document.createElement("div");
      reference.className = "tree-view-widths";
      const text = document.createElement("div");
      text.style.setProperty("--tree-view-depth", wide.depth);
      text.textContent = longName;
      reference.appendChild(text);
      treeView.list.appendChild(reference);
      assert.equal(probe.getBoundingClientRect().width, reference.getBoundingClientRect().width);
      if (mode === "filters") {
        assert.ok(!probe.textContent.includes(".wide-hidden"));
        assert.ok(publishedWidths.length > 0);
        for (const width of publishedWidths)
          assert.equal(width, reference.getBoundingClientRect().width);
      }
      reference.remove();
      assert.ok(treeView.scroller.scrollWidth > oldWidth);
      treeView.scrollToEntry(wide, false);
      const row = treeView.elementForTreeEntry(wide);
      assert.equal(row.fileName.textContent, longName);
      assert.equal(row.ariaPosInSet, String(wide.positionInSet));
      assert.equal(row.ariaSetSize, String(visibleCount));
      parent.collapse();
      assert.equal(probe.isConnected, false);
      assert.equal(treeView.scroller.scrollWidth, oldWidth);
    });
  }

  it("offers the existing add-folders action if all project roots vanished", async (t) => {
    await attachLoadedTree(t);
    const stat = fs.promises.stat.bind(fs.promises);
    t.mock.method(fs.promises, "stat", (filePath, ...args) => {
      if (filePath !== projectPath && filePath !== otherProjectPath) return stat(filePath, ...args);
      return Promise.reject(Object.assign(new Error("Missing root"), { code: "ENOENT" }));
    });
    await treeView.updateRoots({
      [projectPath]: { isExpanded: false },
      [otherProjectPath]: { isExpanded: false },
    });
    assert.equal(treeView.rootsLoadingView.hidden, true);
    assert.equal(treeView.viewport.querySelector(".tree-view-previous"), null);
    assert.equal(treeView.viewport.hidden, true);
    assert.ok(treeView.addProjectsView.addProjectsButton.isConnected);
  });

  it("presents a project loading status before exposing restored rows and selection", async (t) => {
    const rootLoad = gate();
    holdDirectoryLoads(t, new Map([[projectPath, [rootLoad]]]));
    const rootFile = fullPath("A/B/two.txt");
    const restoring = track(
      treeView.restoreState({
        directoryExpansionStates: {
          [projectPath]: { isExpanded: true },
          [otherProjectPath]: { isExpanded: false },
        },
        selectedPaths: [rootFile],
      }),
    );

    assert.equal(treeView.rootsLoadingView.hidden, false);
    assert.equal(treeView.element.classList.contains("tree-view-loading"), true);
    await conditionPromise(() => rootLoad.started);
    rootLoad.resolve();
    await restoring;

    assert.equal(treeView.rootsLoadingView.hidden, true);
    assert.equal(treeView.treeEntryForPath(rootFile), treeView.selectedEntry());
  });

  it("withdraws a missing project root before revealing the remaining tree", async (t) => {
    const missingCheck = gate();
    const stat = fs.promises.stat.bind(fs.promises);
    t.mock.method(fs.promises, "stat", (filePath, ...args) => {
      if (filePath !== projectPath) return stat(filePath, ...args);
      return missingCheck.promise.then(() => {
        throw Object.assign(new Error("Missing project root"), { code: "ENOENT" });
      });
    });

    const restoring = track(
      treeView.restoreState({
        directoryExpansionStates: {
          [projectPath]: { isExpanded: false },
          [otherProjectPath]: { isExpanded: false },
        },
      }),
    );
    assert.equal(treeView.rootsLoadingView.hidden, false);
    missingCheck.resolve();
    await restoring;

    assert.equal(treeView.rootsLoadingView.hidden, true);
    assert.deepEqual(
      treeView.roots.map((root) => root.getPath()),
      [otherProjectPath],
    );
    assert.equal(treeView.selectedEntry()?.getPath(), otherProjectPath);
  });

  it("publishes A, remembered-open B and its files in one update", async (t) => {
    const { parent, expandedRows, collapsedRows } = await prepareExpandedTree(["A/B"]);
    const childLoad = gate();
    const readPaths = holdDirectoryLoads(t, new Map([[fullPath("A/B"), [childLoad]]]));
    const snapshots = observePresentation(t);

    const reopening = track(parent.expand());
    await conditionPromise(() => childLoad.started, "remembered B load started");

    assert.deepEqual(visiblePaths(), collapsedRows);
    assert.deepEqual(mountedPaths(), collapsedRows);
    assert.equal(treeView.rebuildVisibleRows.mock.callCount(), 0);
    assert.ok(!readPaths.includes(fullPath("A/closed")));
    assert.ok(!readPaths.includes(fullPath("A/B/C")));

    childLoad.resolve();
    await parent.entriesLoadedPromise;
    await reopening;
    await conditionPromise(() => visiblePaths().includes(fullPath("A/B/two.txt")));
    await flushMicrotasks();

    assert.deepEqual(visiblePaths(), expandedRows);
    assert.deepEqual(mountedPaths(), expandedRows);
    assert.deepEqual(snapshots, [expandedRows]);
    assert.equal(treeView.rebuildVisibleRows.mock.callCount(), 1);
    assert.ok(!readPaths.includes(fullPath("A/closed")));
    assert.ok(!readPaths.includes(fullPath("A/B/C")));
  });

  it("waits for both deeper and sibling remembered-open directories before publishing", async (t) => {
    const { parent, expandedRows, collapsedRows } = await prepareExpandedTree([
      "A/B",
      "A/B/C",
      "A/S",
    ]);
    const deepLoad = gate();
    const siblingLoad = gate();
    holdDirectoryLoads(
      t,
      new Map([
        [fullPath("A/B/C"), [deepLoad]],
        [fullPath("A/S"), [siblingLoad]],
      ]),
    );
    const snapshots = observePresentation(t);

    const reopening = track(parent.expand());
    await conditionPromise(() => deepLoad.started && siblingLoad.started);
    deepLoad.resolve();
    await deepLoad.loading;
    await flushMicrotasks();

    assert.deepEqual(visiblePaths(), collapsedRows);
    assert.deepEqual(mountedPaths(), collapsedRows);
    assert.equal(treeView.rebuildVisibleRows.mock.callCount(), 0);

    siblingLoad.resolve();
    await parent.entriesLoadedPromise;
    await reopening;
    await conditionPromise(() => visiblePaths().includes(fullPath("A/S/sibling.txt")));
    await flushMicrotasks();

    assert.deepEqual(snapshots, [expandedRows]);
    assert.equal(treeView.rebuildVisibleRows.mock.callCount(), 1);
  });

  it("discards a pending restoration when A is collapsed and reopened again", async (t) => {
    const { parent, expandedRows, collapsedRows } = await prepareExpandedTree(["A/B"]);
    const oldLoad = gate();
    const newLoad = gate();
    holdDirectoryLoads(t, new Map([[fullPath("A/B"), [oldLoad, newLoad]]]));
    const snapshots = observePresentation(t);

    track(parent.expand());
    await conditionPromise(() => oldLoad.started);
    const oldChild = treeView.treeEntryForPath(fullPath("A/B"));
    parent.collapse();
    const reopening = track(parent.expand());
    await conditionPromise(() => newLoad.started);
    const newChild = treeView.treeEntryForPath(fullPath("A/B"));
    const rebuildCount = treeView.rebuildVisibleRows.mock.callCount();
    const snapshotCount = snapshots.length;

    oldLoad.resolve();
    await oldLoad.loading;
    await flushMicrotasks();

    assert.notEqual(oldChild, newChild);
    assert.equal(oldChild.directory.destroyed, true);
    assert.equal(treeView.treeEntries.has(oldChild), false);
    assert.equal(treeView.treeEntryForPath(fullPath("A/B")), newChild);
    assert.deepEqual(visiblePaths(), collapsedRows);
    assert.deepEqual(mountedPaths(), collapsedRows);
    assert.equal(treeView.rebuildVisibleRows.mock.callCount(), rebuildCount);

    newLoad.resolve();
    await parent.entriesLoadedPromise;
    await reopening;
    await conditionPromise(() => visiblePaths().includes(fullPath("A/B/two.txt")));
    await flushMicrotasks();

    assert.deepEqual(snapshots.slice(snapshotCount), [expandedRows]);
    assert.equal(treeView.rebuildVisibleRows.mock.callCount(), rebuildCount + 1);
  });

  it("lets another project expand without publishing A's pending descendants", async (t) => {
    const { parent, expandedRows } = await prepareExpandedTree(["A/B"]);
    const childLoad = gate();
    holdDirectoryLoads(t, new Map([[fullPath("A/B"), [childLoad]]]));
    const snapshots = observePresentation(t);

    const reopening = track(parent.expand());
    await conditionPromise(() => childLoad.started);
    await expand(otherProjectPath);

    const otherFile = path.join(otherProjectPath, "other.txt");
    assert.ok(visiblePaths().includes(otherFile));
    assert.ok(mountedPaths().includes(otherFile));
    assert.ok(!visiblePaths().includes(fullPath("A/B")));
    assert.ok(!mountedPaths().includes(fullPath("A/B")));
    assert.equal(
      snapshots.some((rows) => rows.includes(otherFile)),
      true,
    );
    assert.equal(
      snapshots.every((rows) => !rows.includes(fullPath("A/B"))),
      true,
    );

    childLoad.resolve();
    await parent.entriesLoadedPromise;
    await reopening;
    await conditionPromise(() => visiblePaths().includes(fullPath("A/B/two.txt")));

    assert.deepEqual(visiblePaths(), [...expandedRows, otherFile]);
    assert.deepEqual(mountedPaths(), [...expandedRows, otherFile]);
  });

  it("keeps Right-arrow selection on A until its remembered descendants are presented", async (t) => {
    const { parent } = await prepareExpandedTree(["A/B"]);
    const childLoad = gate();
    holdDirectoryLoads(t, new Map([[fullPath("A/B"), [childLoad]]]));
    treeView.selectEntry(parent);

    const reopening = track(parent.expand());
    await conditionPromise(() => childLoad.started);
    assert.ok(parent.children.length > 0);
    assert.ok(!visiblePaths().includes(fullPath("A/B")));

    treeView.expandDirectory(false);

    assert.equal(treeView.selectedEntry(), parent);

    childLoad.resolve();
    await parent.entriesLoadedPromise;
    await reopening;
    treeView.expandDirectory(false);

    assert.equal(treeView.selectedEntry(), treeView.treeEntryForPath(fullPath("A/B")));
    assert.ok(mountedPaths().includes(treeView.selectedEntry().getPath()));
  });

  it("settles restoration when a parent refresh removes a remembered-open child", async (t) => {
    const { parent, expandedRows } = await prepareExpandedTree(["A/B"]);
    const childLoad = gate();
    holdDirectoryLoads(t, new Map([[fullPath("A/B"), [childLoad]]]));
    const snapshots = observePresentation(t);

    const reopening = track(parent.expand());
    await conditionPromise(() => childLoad.started);
    const removedChild = treeView.treeEntryForPath(fullPath("A/B"));
    fs.rmSync(fullPath("A/B"), { recursive: true, force: true });
    await track(parent.directory.reloadAsync({ rescan: true }));
    await parent.entriesLoadedPromise;
    await reopening;

    const remainingRows = expandedRows.filter(
      (entryPath) =>
        entryPath !== fullPath("A/B") && !entryPath.startsWith(fullPath("A/B") + path.sep),
    );
    assert.equal(removedChild.directory.destroyed, true);
    assert.equal(treeView.treeEntries.has(removedChild), false);
    assert.notEqual(treeView.treeEntryForPath(fullPath("A/B"))?.getPath(), fullPath("A/B"));
    assert.equal(parent.isExpanded, true);
    assert.deepEqual(visiblePaths(), remainingRows);
    assert.deepEqual(mountedPaths(), remainingRows);
    assert.equal(
      snapshots.every((rows) => !rows.includes(fullPath("A/B"))),
      true,
    );
    const snapshotsBeforeStaleLoad = snapshots.length;

    childLoad.resolve();
    await childLoad.loading;
    await flushMicrotasks();

    assert.deepEqual(visiblePaths(), remainingRows);
    assert.deepEqual(mountedPaths(), remainingRows);
    assert.equal(snapshots.length, snapshotsBeforeStaleLoad);
  });

  it("presents the whole restored subtree before its watchers are ready", async (t) => {
    const { parent, expandedRows } = await prepareExpandedTree(["A/B"]);
    const watcherReady = gate();
    const watch = Directory.prototype.watch;
    const watchedPaths = [];
    t.mock.method(Directory.prototype, "watch", function () {
      if (this.path === fullPath("A") || this.path === fullPath("A/B")) {
        watchedPaths.push(this.path);
        return watcherReady.promise;
      }
      return watch.call(this);
    });
    const snapshots = observePresentation(t);
    const settled = t.mock.fn();

    const reopening = track(parent.expand());
    reopening.then(settled, settled);
    await parent.entriesLoadedPromise;
    await conditionPromise(() => visiblePaths().includes(fullPath("A/B/two.txt")));
    await flushMicrotasks();

    assert.ok(watchedPaths.includes(fullPath("A")));
    assert.ok(watchedPaths.includes(fullPath("A/B")));
    assert.deepEqual(mountedPaths(), expandedRows);
    assert.deepEqual(snapshots, [expandedRows]);
    assert.equal(settled.mock.callCount(), 0);

    watcherReady.resolve();
    await reopening;
    await flushMicrotasks();
    assert.equal(settled.mock.callCount(), 1);
    assert.equal(treeView.rebuildVisibleRows.mock.callCount(), 1);
  });

  it("waits for restored rows to be presented before scrolling to a revealed file", async (t) => {
    await prepareExpandedTree(["A/B", "A/S"]);
    const siblingLoad = gate();
    holdDirectoryLoads(t, new Map([[fullPath("A/S"), [siblingLoad]]]));
    const scrollSnapshots = [];
    t.mock.method(treeView, "scrollToEntry", (entry) => {
      scrollSnapshots.push({
        path: entry.getPath(),
        visible: treeView.visibleRows.includes(entry),
        mounted: treeView.rowViews.has(entry),
        index: entry.index,
      });
    });
    const target = fullPath("A/B/one.txt");

    const revealing = track(treeView.revealPath(target, { show: false, focus: false }));
    await conditionPromise(
      () => siblingLoad.started && treeView.treeEntryForPath(target)?.getPath() === target,
      "target model loaded while remembered sibling is still pending",
    );
    await flushMicrotasks();

    assert.notEqual(treeView.treeEntryForPath(target), undefined);
    assert.equal(treeView.scrollToEntry.mock.callCount(), 0);
    assert.notEqual(treeView.selectedEntry()?.getPath(), target);

    siblingLoad.resolve();
    await revealing;

    const targetEntry = treeView.treeEntryForPath(target);
    assert.equal(treeView.selectedEntry(), targetEntry);
    assert.deepEqual(scrollSnapshots, [
      { path: target, visible: true, mounted: true, index: targetEntry.index },
    ]);
    assert.ok(targetEntry.index > -1);
  });
});

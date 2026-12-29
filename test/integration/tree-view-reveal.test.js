const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Emitter } = require("lumine");
const Directory = require("../../lib/entries/directory");
const useProjectTree = require("./helpers/project-tree");

describe("TreeView construction", () => {
  const createTree = useProjectTree();

  describe("revealing a path", () => {
    it("mounts the whole collapsed path once before its directory watchers settle", async (t) => {
      const treeView = createTree();
      const target = __filename;
      const projectPath = path.resolve(__dirname, "../..");
      await treeView.roots[0].expand();
      treeView.roots[0].collapse(true);

      let releaseWatch;
      const watchGate = new Promise((resolve) => {
        releaseWatch = resolve;
      });
      const watchedPaths = [];
      t.mock.method(Directory.prototype, "watch", function () {
        watchedPaths.push(this.path);
        return watchGate;
      });
      const render = t.mock.method(treeView, "renderVisibleRows");
      let revealedRow;
      const scroll = t.mock.method(treeView, "scrollToEntry", (entry) => {
        revealedRow = treeView.elementForTreeEntry(entry);
      });

      const revealPromise = treeView.revealPath(target, { show: false, focus: false });
      const settled = t.mock.fn();
      revealPromise.then(settled, settled);

      try {
        await conditionPromise(
          () => scroll.mock.callCount() > 0,
          "the selected path to be revealed",
        );

        assert.deepEqual(watchedPaths, [projectPath, path.dirname(__dirname), __dirname]);
        assert.equal(render.mock.callCount(), 1);
        assert.ok(revealedRow);
        assert.equal(revealedRow, treeView.entryForPath(target));
        assert.equal(treeView.selectedEntry()?.getPath(), target);
        assert.deepEqual(globalThis.callArgs(scroll), [[treeView.selectedEntry(), true]]);
        assert.equal(settled.mock.callCount(), 0);
      } finally {
        releaseWatch();
        await Promise.allSettled([revealPromise]);
      }
      assert.equal(await revealPromise, "revealed");

      assert.notEqual(settled.mock.callCount(), 0);
    });

    it("leaves the last reveal selected when two watcher sets settle in reverse order", async (t) => {
      const treeView = createTree();
      await treeView.roots[0].expand();

      const firstDirectoryPath = __dirname;
      const firstTarget = path.join(firstDirectoryPath, path.basename(__filename));
      const secondDirectoryPath = path.resolve(__dirname, "../..", "lib");
      const secondTarget = path.join(secondDirectoryPath, "tree-view.js");
      let releaseFirstWatch;
      let releaseSecondWatch;
      const firstWatchGate = new Promise((resolve) => {
        releaseFirstWatch = resolve;
      });
      const secondWatchGate = new Promise((resolve) => {
        releaseSecondWatch = resolve;
      });
      const watchedPaths = [];
      t.mock.method(Directory.prototype, "watch", function () {
        watchedPaths.push(this.path);
        if (this.path === firstDirectoryPath) return firstWatchGate;
        if (this.path === secondDirectoryPath) return secondWatchGate;
        return Promise.resolve();
      });
      t.mock.method(treeView, "scrollToEntry", () => {});

      const firstReveal = treeView.revealPath(firstTarget, { show: false, focus: false });
      await conditionPromise(
        () =>
          watchedPaths.includes(firstDirectoryPath) &&
          treeView.selectedEntry()?.getPath() === firstTarget,
      );
      const secondReveal = treeView.revealPath(secondTarget, { show: false, focus: false });
      const firstSettled = t.mock.fn();
      const secondSettled = t.mock.fn();
      firstReveal.then(firstSettled, firstSettled);
      secondReveal.then(secondSettled, secondSettled);

      try {
        await conditionPromise(
          () =>
            watchedPaths.includes(secondDirectoryPath) &&
            treeView.selectedEntry()?.getPath() === secondTarget,
        );

        assert.deepEqual(watchedPaths, [
          path.dirname(firstDirectoryPath),
          firstDirectoryPath,
          secondDirectoryPath,
        ]);
        assert.equal(treeView.selectedEntry()?.getPath(), secondTarget);
        assert.equal(firstSettled.mock.callCount(), 0);
        assert.equal(secondSettled.mock.callCount(), 0);

        releaseSecondWatch();
        await flushMicrotasks();

        assert.notEqual(secondSettled.mock.callCount(), 0);
        assert.equal(firstSettled.mock.callCount(), 0);
        assert.equal(treeView.selectedEntry()?.getPath(), secondTarget);
      } finally {
        releaseSecondWatch();
        releaseFirstWatch();
        await Promise.allSettled([firstReveal, secondReveal]);
      }
      assert.deepEqual(await Promise.all([firstReveal, secondReveal]), ["cancelled", "revealed"]);

      assert.equal(treeView.selectedEntry()?.getPath(), secondTarget);
      assert.equal(treeView.scrollToEntry.mock.calls.at(-1).arguments[0].getPath(), secondTarget);
    });

    it("reveals another file under the same root while an older reveal is still loading", async (t) => {
      const treeView = createTree();
      await treeView.roots[0].expand();
      treeView.roots[0].collapse(true);
      treeView.selectEntry(treeView.roots[0]);
      const firstTarget = __filename;
      const secondTarget = path.resolve(__dirname, "../..", "lib", "tree-view.js");
      let releaseLoad;
      const loadGate = new Promise((resolve) => {
        releaseLoad = resolve;
      });
      const reloadAsync = Directory.prototype.reloadAsync;
      t.mock.method(Directory.prototype, "reloadAsync", function (options) {
        if (this.path === __dirname) return loadGate.then(() => reloadAsync.call(this, options));
        return reloadAsync.call(this, options);
      });
      t.mock.method(treeView, "scrollToEntry", () => {});
      const firstReveal = treeView.revealPath(firstTarget, { show: false, focus: false });
      try {
        await conditionPromise(() => treeView.treeEntryForPath(__dirname)?.isExpanded);
        assert.equal(treeView.entryForPath(__dirname), undefined);
        treeView.expandDirectory();
        treeView.moveDown();
        assert.equal(treeView.selectedEntry(), treeView.roots[0]);
        assert.equal(
          await treeView.revealPath(secondTarget, { show: false, focus: false }),
          "revealed",
        );
        assert.equal(treeView.selectedEntry()?.getPath(), secondTarget);
        assert.notEqual(treeView.entryForPath(secondTarget), undefined);
      } finally {
        releaseLoad();
        assert.equal(await firstReveal, "cancelled");
      }
      assert.notEqual(treeView.entryForPath(firstTarget), undefined);
      assert.equal(treeView.selectedEntry()?.getPath(), secondTarget);
      assert.equal(treeView.scrollToEntry.mock.calls.at(-1).arguments[0].getPath(), secondTarget);
    });

    it("selects a directory it reveals rather than only expanding it", async () => {
      const treeView = createTree();

      await treeView.revealPath(__dirname);

      assert.equal(treeView.selectedEntry()?.getPath(), __dirname);
      assert.equal(treeView.selectedEntry()?.isExpanded, true);
    });

    it("preserves a click made while a revealed directory is loading", async (t) => {
      const treeView = createTree();
      await treeView.roots[0].expand();
      let releaseLoad;
      const loadGate = new Promise((resolve) => {
        releaseLoad = resolve;
      });
      const reloadAsync = Directory.prototype.reloadAsync;
      t.mock.method(Directory.prototype, "reloadAsync", function (options) {
        if (this.path === __dirname) return loadGate.then(() => reloadAsync.call(this, options));
        return reloadAsync.call(this, options);
      });
      const revealing = treeView.revealPath(__filename, { show: false, focus: false });
      const clicked = treeView.treeEntryForPath(path.resolve(__dirname, "../..", "lib"));
      try {
        await conditionPromise(() => treeView.treeEntryForPath(__dirname)?.isExpanded);
        treeView.selectEntry(clicked);
      } finally {
        releaseLoad();
        assert.equal(await revealing, "cancelled");
      }
      assert.equal(treeView.selectedEntry(), clicked);
    });

    it("leaves a newly created directory closed when revealing it", async () => {
      const treeView = createTree();
      await treeView.roots[0].expand();
      treeView.roots[0].collapse(true);

      await treeView.revealCreatedPath(__dirname);

      assert.equal(treeView.roots[0].isExpanded, true);
      assert.equal(treeView.selectedEntry()?.getPath(), __dirname);
      assert.equal(treeView.selectedEntry()?.isExpanded, false);
    });

    it("centres the row when a reveal was asked for", async (t) => {
      const treeView = createTree();
      t.mock.method(treeView, "scrollToEntry", () => {});

      await treeView.revealPath(__filename);

      assert.equal(treeView.scrollToEntry.mock.calls.at(-1).arguments[1], true);
    });

    it("scrolls to the nearest edge when the caller says so", async (t) => {
      const treeView = createTree();
      t.mock.method(treeView, "scrollToEntry", () => {});

      await treeView.revealPath(__filename, { center: false });

      assert.equal(treeView.scrollToEntry.mock.calls.at(-1).arguments[1], false);
    });
  });

  describe("revealing on its own, because auto reveal is on", () => {
    for (const mode of ["dock", "tab"]) {
      it(`defers automatic expansion while the ${mode} is hidden and follows only the latest tab`, async (t) => {
        globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
        const tree = createTree();
        await tree.show();
        const dock = lumine.workspace.paneContainerForItem(tree);
        const pane = lumine.workspace.paneForItem(tree);
        if (mode === "dock") dock.hide();
        else
          pane.activateItem({
            element: document.createElement("div"),
            getTitle: () => "Other",
            getAllowedLocations: () => ["left", "right"],
          });
        const paths = [];
        t.mock.method(tree, "revealActiveFile", () => paths.push(tree.getActivePath()));
        lumine.config.set("tree-view.autoReveal", true);
        await lumine.workspace.open(__filename);
        const latest = path.resolve(__dirname, "tree-view-selection.test.js");
        await lumine.workspace.open(latest);
        assert.deepEqual(paths, []);
        await tree.show();
        await waitForFrames(() => paths.length > 0, {
          description: "the active file to be revealed after the tree is shown",
        });
        assert.deepEqual(paths, [latest]);
        assert.equal(lumine.workspace.getCenter().getActivePaneItem().getPath(), latest);
      });
    }

    it("respects a newer selection while waiting for a hidden dock", async (t) => {
      globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
      const tree = createTree();
      await tree.show();
      tree.hide();
      const reveal = t.mock.method(tree, "revealActiveFile", () => {});
      lumine.config.set("tree-view.autoReveal", true);
      await lumine.workspace.open(__filename);
      tree.selectEntry(tree.roots[0]);
      await tree.show();
      await new Promise((resolve) => lumine.views.updateDocument(resolve));
      assert.equal(reveal.mock.callCount(), 0);
      assert.equal(tree.selectedEntry(), tree.roots[0]);
    });

    // The reveal follows the active pane item, so it runs on every tab switch
    // rather than on a request. Centring there hauls the tree around behind a
    // user who never asked it to move.
    it("scrolls no further than it takes to bring the row into view", async (t) => {
      const treeView = createTree();
      await treeView.show();
      t.mock.method(treeView, "revealActiveFile", () => {});
      lumine.config.set("tree-view.autoReveal", true);

      await lumine.workspace.open(__filename);

      globalThis.assertCalledWith(treeView.revealActiveFile, {
        show: false,
        focus: false,
        center: false,
      });
    });

    it("reveals the replacement resource without changing the active item", async (t) => {
      const treeView = createTree();
      await treeView.show();
      const emitter = new Emitter();
      let filePath = __filename;
      const item = {
        element: document.createElement("div"),
        canCopy: () => false,
        getPath: () => filePath,
        getURI: () => filePath,
        onDidChangeURI: (callback) => emitter.on("did-change-uri", callback),
      };
      await lumine.workspace.open(item, { pending: true });
      t.mock.method(treeView, "selectActiveFile", () => {});
      t.mock.method(treeView, "revealActiveFile", () => {});
      lumine.config.set("tree-view.autoReveal", true);

      const oldURI = filePath;
      filePath = path.join(path.dirname(__filename), "replacement.png");
      emitter.emit("did-change-uri", { oldURI, newURI: filePath });

      assert.equal(lumine.workspace.getCenter().getActivePaneItem(), item);
      assert.notEqual(treeView.selectActiveFile.mock.callCount(), 0);
      globalThis.assertCalledWith(treeView.revealActiveFile, {
        show: false,
        focus: false,
        center: false,
      });
      emitter.dispose();
    });
  });
});

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { Disposable } = require("lumine");
const TreeView = require("../../lib/tree-view");
const repositoryStatusObserver = require("../../lib/status/repository-status-observer");

describe("TreeView root updates", () => {
  it("replaces the empty start screen before painting the initial project paths", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "../..");
    lumine.project.setPaths([]);
    const treeView = new TreeView({});

    try {
      assert.notEqual(treeView.element.querySelector("#add-projects-view"), null);

      lumine.project.setPaths([projectPath]);
      await Promise.resolve();

      // A microtask must suffice: waiting for a timer paints the obsolete
      // no-project screen when startup reveals the default dock.
      assert.equal(treeView.element.querySelector("#add-projects-view"), null);
      assert.deepEqual(
        treeView.roots.map((root) => root.getPath()),
        [projectPath],
      );
      assert.notEqual(treeView.list.querySelector(".project-root"), null);
      assert.equal(treeView.viewport.hidden, false);
    } finally {
      await treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("shows the empty start screen before painting the last project root's removal", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    lumine.project.setPaths([path.resolve(__dirname, "../..")]);
    const treeView = new TreeView({});

    try {
      lumine.project.setPaths([]);
      await Promise.resolve();

      assert.deepEqual(treeView.roots, []);
      assert.notEqual(treeView.element.querySelector("#add-projects-view"), null);
      assert.equal(treeView.viewport.hidden, true);
    } finally {
      await treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("preserves selection when several project roots are added in one turn", async (t) => {
    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "../..");
    const selectedPath = __filename;
    const extraRoots = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-root-batch-")));
    const addedPaths = ["first", "second"].map((name) => path.join(extraRoots, name));
    for (const addedPath of addedPaths) fs.mkdirSync(addedPath);
    lumine.project.setPaths([projectPath]);
    const treeView = new TreeView({});

    try {
      await treeView.revealPath(selectedPath);
      t.mock.method(treeView, "updateRoots");

      for (const addedPath of addedPaths) lumine.project.addPath(addedPath);
      await Promise.resolve();
      await treeView.updateRoots.mock.calls.at(-1).result;

      assert.equal(treeView.updateRoots.mock.callCount(), 1);
      assert.deepEqual(
        treeView.roots.map((root) => root.getPath()),
        [projectPath, ...addedPaths],
      );
      assert.equal(treeView.selectedEntry()?.getPath(), selectedPath);
    } finally {
      await treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(extraRoots, { recursive: true, force: true });
    }
  });

  it("consumes a queued root refresh when workspace state is restored explicitly", async (t) => {
    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "../..");
    lumine.project.setPaths([]);
    const treeView = new TreeView({});

    try {
      t.mock.method(treeView, "updateRoots");
      lumine.project.setPaths([projectPath]);
      const restored = treeView.restoreState({
        directoryExpansionStates: { [projectPath]: { isExpanded: false } },
        selectedPaths: [projectPath],
      });
      await Promise.resolve();
      await restored;

      assert.equal(treeView.updateRoots.mock.callCount(), 1);
      assert.equal(treeView.roots[0].isExpanded, false);
      assert.equal(treeView.selectedEntry()?.getPath(), projectPath);
    } finally {
      await treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("cancels a queued root refresh when the tree is destroyed", async (t) => {
    const originalProjectPaths = lumine.project.getPaths();
    lumine.project.setPaths([]);
    const treeView = new TreeView({});

    try {
      t.mock.method(treeView, "updateRoots");
      lumine.project.setPaths([path.resolve(__dirname, "../..")]);
      await treeView.destroy();
      await Promise.resolve();

      assert.equal(treeView.updateRoots.mock.callCount(), 0);
    } finally {
      await treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("ignores updates after the project has been cleared during teardown", (t) => {
    const project = lumine.project;
    const treeView = { selectedPaths: t.mock.fn() };

    try {
      lumine.project = null;
      assert.doesNotThrow(() => TreeView.prototype.updateRoots.call(treeView));
      assert.equal(treeView.selectedPaths.mock.callCount(), 0);
    } finally {
      lumine.project = project;
    }
  });

  it("restores a nested selection after rebuilding the project roots", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "../..");
    const selectedPath = __filename;
    lumine.project.setPaths([projectPath]);
    const treeView = new TreeView({});

    try {
      await treeView.revealPath(selectedPath);
      await treeView.updateRoots();

      assert.equal(treeView.selectedEntry()?.getPath(), selectedPath);
    } finally {
      treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("restores multiple selections and focus across separate project roots", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    const firstProjectPath = path.resolve(__dirname, "../..");
    // The second root has to be a directory the first one does not contain, and
    // the only thing guaranteed on disk is this checkout — CI clones this
    // repository on its own, with no siblings beside it. Build the root instead
    // of reaching for one. Realpath it: macOS hands out a symlinked tmpdir and
    // the project reports roots resolved.
    const secondProjectPath = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-root-")),
    );
    const firstSelectedPath = path.join(firstProjectPath, "package.json");
    const secondSelectedPath = path.join(secondProjectPath, "package.json");
    fs.writeFileSync(secondSelectedPath, "{}\n");
    lumine.project.setPaths([firstProjectPath, secondProjectPath]);
    const treeView = new TreeView({});

    try {
      await treeView.revealPath(firstSelectedPath);
      const firstEntry = treeView.selectedEntry();
      await treeView.revealPath(secondSelectedPath);
      treeView.selectMultipleEntries(firstEntry);

      await treeView.updateRoots();

      assert.deepEqual(
        treeView.selectedPaths().sort(),
        [firstSelectedPath, secondSelectedPath].sort(),
      );
      assert.equal(treeView.selectedEntry()?.getPath(), firstSelectedPath);
    } finally {
      await treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(secondProjectPath, { recursive: true, force: true });
    }
  });

  it("keeps the nearest visible ancestor when an ignore toggle hides the selection", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    const originalIgnoredNames = lumine.config.get("core.ignoredNames");
    const originalHideIgnoredNames = lumine.config.get("tree-view.hideIgnoredNames");
    const projectPath = path.resolve(__dirname, "../..");
    const selectedPath = __filename;
    lumine.project.setPaths([projectPath]);
    lumine.config.set("core.ignoredNames", [path.basename(__filename)]);
    lumine.config.set("tree-view.hideIgnoredNames", false);
    const treeView = new TreeView({});

    try {
      await treeView.revealPath(selectedPath);
      const root = treeView.roots[0];
      lumine.config.set("tree-view.hideIgnoredNames", true);

      assert.equal(treeView.selectedEntry()?.getPath(), __dirname);
      assert.equal(treeView.roots[0], root);
    } finally {
      treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
      lumine.config.set("core.ignoredNames", originalIgnoredNames);
      lumine.config.set("tree-view.hideIgnoredNames", originalHideIgnoredNames);
    }
  });
});

describe("TreeView repository changes", () => {
  // The registry scans each project root for nested checkouts after startup and
  // emits one event per checkout it finds. Answering those with `updateRoots`
  // threw the tree back to the top once per debounce window: a rebuilt root
  // loads its children asynchronously, so the content collapses to a couple of
  // rows in between and the scroller clamps the offset away before they arrive.
  it("queues repository rerouting instead of rebuilding the roots", async (t) => {
    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "../..");
    lumine.project.setPaths([projectPath]);
    const treeView = new TreeView({});

    try {
      await treeView.revealPath(__filename);
      const rootDirectory = treeView.roots[0].directory;
      const rowsBefore = treeView.visibleRows.slice();
      treeView.scrollPosition.top = 240;
      t.mock.method(treeView, "updateRoots");
      t.mock.method(repositoryStatusObserver, "repositoriesChanged");
      const refreshIconSpies = Array.from(treeView.rowViews.values()).map((view) =>
        t.mock.method(view, "refreshIcon"),
      );

      treeView.repositoriesChanged();

      assert.equal(treeView.updateRoots.mock.callCount(), 0);
      assert.notEqual(repositoryStatusObserver.repositoriesChanged.mock.callCount(), 0);
      for (const refreshIcon of refreshIconSpies) assert.equal(refreshIcon.mock.callCount(), 0);
      // The same objects, not equal ones: nothing was torn down, so nothing had
      // to be rebuilt and no offset had to be restored.
      assert.equal(treeView.roots[0].directory, rootDirectory);
      assert.deepEqual(treeView.visibleRows, rowsBefore);
      assert.equal(treeView.scrollPosition.top, 240);
    } finally {
      treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  // Repository discovery is asynchronous, so a row can bind before its path is
  // known as a checkout. The central icon registry must repaint that existing
  // row without tree-view rebuilding or explicitly refreshing it.
  it("centrally repaints repository and submodule rows bound before routing changed", async (t) => {
    // Start real timers before discovery can queue an icon invalidation.

    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "../..");
    const submodulePath = __dirname;
    lumine.project.setPaths([projectPath]);
    // Rows bound while the registry is still scanning see no repository.
    const originalGetForPath = lumine.repositories.getForPath;
    const getForPath = t.mock.method(lumine.repositories, "getForPath", () => null);
    const treeView = new TreeView({});

    try {
      await treeView.revealPath(__filename);
      const rootEntry = treeView.roots[0];
      const submoduleEntry = treeView.treeEntryForPath(submodulePath);
      const file = treeView.treeEntryForPath(__filename).file;
      const updateFileStatus = t.mock.method(file, "updateStatus");
      const rootView = treeView.rowViews.get(rootEntry);
      const submoduleView = treeView.rowViews.get(submoduleEntry);
      const rootName = rootView.name;
      const submoduleName = submoduleView.name;
      assert.equal(rootName.classList.contains("icon-repo"), false);
      assert.equal(submoduleName.classList.contains("icon-file-submodule"), false);
      t.mock.method(rootView, "refreshIcon");
      t.mock.method(submoduleView, "refreshIcon");

      // The scan has registered a checkout at the project root. A fake stands
      // in for it because the suite must hold wherever it runs from — the
      // installed copy under node_modules is not a repository root.
      const rootPath = rootEntry.getPath();
      const mockResult = {
        getWorkingDirectory: () => rootPath,
        getStatusSnapshot: () => ({ initialized: true, includesIgnored: true, files: [] }),
        isDestroyed: () => false,
        isSubmodule: (somePath) => somePath === submodulePath,
        isPathIgnoredCached: () => false,
        getDirectoryStatusSummary: () => null,
        getPathStatusSummary: () => null,
        relativize: (somePath) => path.relative(rootPath, somePath),
        onDidChangeStatusSnapshot: () => new Disposable(),
      };
      getForPath.mock.mockImplementation(() => mockResult);
      lumine.repositories.emitter.emit("did-change", {
        version: 1,
        added: [],
        removed: [],
        updated: [],
        rootsAdded: [],
        rootsRemoved: [],
        routingChangedPrefixes: [rootPath],
      });
      await conditionPromise(
        () =>
          rootName.classList.contains("icon-repo") &&
          submoduleName.classList.contains("icon-file-submodule") &&
          updateFileStatus.mock.callCount() > 0,
        "central repository icon repaint",
      );
      assert.equal(file.status, null);
      assert.equal(rootView.refreshIcon.mock.callCount(), 0);
      assert.equal(submoduleView.refreshIcon.mock.callCount(), 0);
    } finally {
      // Restored by hand before teardown: resetting the project paths asks the
      // registry for repositories again, and it must not be handed the fake.
      getForPath.mock.mockImplementation(originalGetForPath);
      treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("routes a registered repository to repositoriesChanged, never to updateRoots", (t) => {
    const originalProjectPaths = lumine.project.getPaths();
    lumine.project.setPaths([path.resolve(__dirname, "../..")]);
    t.mock.method(lumine.repositories, "onDidChange");
    const treeView = new TreeView({});

    try {
      t.mock.method(treeView, "updateRoots");
      t.mock.method(treeView, "repositoriesChanged");
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const notified = lumine.repositories.onDidChange.mock.calls.map((call) => call.arguments[0]);
      for (const notify of notified) notify({ added: [], removed: [], updated: [] });
      t.mock.timers.tick(50);

      assert.notEqual(treeView.repositoriesChanged.mock.callCount(), 0);
      assert.equal(treeView.updateRoots.mock.callCount(), 0);
    } finally {
      treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });
});

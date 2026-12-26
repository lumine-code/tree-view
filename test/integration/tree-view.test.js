const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { webUtils } = require("electron");
const { AnimationFrame, Disposable, Emitter } = require("lumine");
const Directory = require("../../lib/directory");
const TreeView = require("../../lib/tree-view");
const TreeEntry = require("../../lib/tree-entry");
const TreeRowView = require("../../lib/tree-row-view");
const TreeViewPackage = require("../../lib/tree-view-package");
const repositoryStatusObserver = require("../../lib/repository-status-observer");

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

    assert.ok(treeView.pauseOperationQueue.mock.callCount() > 0);
    assert.ok(treeView.resumeOperationQueue.mock.callCount() > 0);
    assert.ok(treeView.clearOperationQueue.mock.callCount() > 0);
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

describe("TreeView.entryForPath", () => {
  function makeEntry(entryPath, { realPath = entryPath, containedPaths = [] } = {}) {
    const entry = document.createElement("li");
    entry.classList.add("entry");
    entry.getPath = () => entryPath;
    entry.isPathEqual = (pathToCompare) =>
      pathToCompare === entryPath || pathToCompare === realPath;
    if (containedPaths.length > 0) {
      entry.directory = { contains: (p) => containedPaths.includes(p) };
    }
    return entry;
  }

  function entryForPath(entries, entryPath) {
    const list = document.createElement("ol");
    for (const entry of entries) list.appendChild(entry);
    return TreeView.prototype.entryForPath.call({ list }, entryPath);
  }

  it("prefers an exact path match over an earlier symlink whose realpath matches", () => {
    const symlink = makeEntry("/root/AGENTS.md", { realPath: "/root/CLAUDE.md" });
    const target = makeEntry("/root/CLAUDE.md");

    assert.equal(entryForPath([symlink, target], "/root/CLAUDE.md"), target);
    assert.equal(entryForPath([symlink, target], "/root/AGENTS.md"), symlink);
  });

  it("resolves a realpath alias when no exact entry exists", () => {
    const symlink = makeEntry("/root/AGENTS.md", { realPath: "/elsewhere/CLAUDE.md" });
    const other = makeEntry("/root/README.md");

    assert.equal(entryForPath([symlink, other], "/elsewhere/CLAUDE.md"), symlink);
  });

  it("falls back to the deepest directory containing the path", () => {
    const shallow = makeEntry("/root", { containedPaths: ["/root/sub/missing.md"] });
    const deep = makeEntry("/root/sub", { containedPaths: ["/root/sub/missing.md"] });

    assert.equal(entryForPath([shallow, deep], "/root/sub/missing.md"), deep);
    assert.equal(entryForPath([shallow], "/nowhere/missing.md"), null);
  });

  it("returns the mounted row for a logical entry", (t) => {
    const logicalEntry = { getPath: () => "/root/file.js" };
    const element = document.createElement("li");
    const treeView = {
      treeEntries: new Set([logicalEntry]),
      treeEntryForPath: t.mock.fn(
        ((value) => () => {
          return value;
        })(logicalEntry),
      ),
      elementForTreeEntry: t.mock.fn(
        ((value) => () => {
          return value;
        })(element),
      ),
    };

    assert.equal(TreeView.prototype.entryForPath.call(treeView, "/root/file.js"), element);
    assert.ok(
      treeView.elementForTreeEntry.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [logicalEntry]),
      ),
    );
  });
});

describe("TreeView.treeEntryForPath", () => {
  it("filters only path candidates and falls back past an ignored ancestor", (t) => {
    function directory(entryPath) {
      return {
        getPath: () => entryPath,
        isPathEqual: (candidate) => candidate === entryPath,
        contains: (candidate) => candidate.startsWith(`${entryPath}/`),
      };
    }

    const root = directory("/root");
    const ignored = directory("/root/ignored");
    const unrelated = directory("/another-root");
    const entries = new Set([unrelated, root, ignored]);
    const tree = {
      treeEntries: entries,
      projectEntries: entries,
      isEntryFiltered: t.mock.fn((entry) => entry === ignored),
    };

    assert.equal(TreeView.prototype.treeEntryForPath.call(tree, "/root/ignored/file.dat"), root);
    assert.deepEqual(
      tree.isEntryFiltered.mock.calls.map((call) => call.arguments),
      [[root], [ignored]],
    );
  });
});

describe("TreeView directory disclosure clicks", () => {
  let previousDoubleClick;

  beforeEach(() => {
    previousDoubleClick = lumine.config.get("tree-view.dirDoubleClick");
    lumine.config.set("tree-view.dirDoubleClick", true);
  });

  afterEach(() => {
    lumine.config.set("tree-view.dirDoubleClick", previousDoubleClick);
  });

  function fixture(t) {
    const entry = {
      kind: "directory",
      getPath: () => "/root/src",
      toggleExpansion: t.mock.fn(),
    };
    const row = document.createElement("li");
    row.classList.add("entry", "directory");
    row.treeEntry = entry;
    const disclosure = document.createElement("span");
    disclosure.classList.add("tree-view-disclosure");
    const name = document.createElement("span");
    name.classList.add("name");
    row.append(disclosure, name);

    const treeView = {
      treeEntryForElement: TreeView.prototype.treeEntryForElement,
      selectEntry: t.mock.fn(),
    };
    return { treeView, entry, disclosure, name };
  }

  function click(treeView, target, detail) {
    TreeView.prototype.entryClicked.call(treeView, {
      target,
      detail,
      altKey: false,
      offsetX: 999,
    });
  }

  it("toggles an explicit disclosure on its first click regardless of coordinates", (t) => {
    const { treeView, entry, disclosure } = fixture(t);

    click(treeView, disclosure, 1);
    click(treeView, disclosure, 2);

    assert.deepEqual(
      treeView.selectEntry.mock.calls.map((call) => call.arguments),
      [[entry]],
    );
    assert.deepEqual(
      entry.toggleExpansion.mock.calls.map((call) => call.arguments),
      [[false]],
    );
  });

  it("keeps ordinary directory names on double-click behavior", (t) => {
    const { treeView, entry, name } = fixture(t);

    click(treeView, name, 1);
    assert.deepEqual(
      treeView.selectEntry.mock.calls.map((call) => call.arguments),
      [[entry]],
    );
    assert.equal(entry.toggleExpansion.mock.callCount(), 0);

    click(treeView, name, 2);
    assert.deepEqual(
      entry.toggleExpansion.mock.calls.map((call) => call.arguments),
      [[false]],
    );
  });
});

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
      assert.ok(repositoryStatusObserver.repositoriesChanged.mock.callCount() > 0);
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

      assert.ok(treeView.repositoriesChanged.mock.callCount() > 0);
      assert.equal(treeView.updateRoots.mock.callCount(), 0);
    } finally {
      treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });
});

describe("TreeView OS file drops", () => {
  let originalProjectPaths, temporaryPath, projectPath, folderPath, filePath, treeView;
  let nativePaths;

  beforeEach((t) => {
    originalProjectPaths = lumine.project.getPaths();
    temporaryPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-os-drop-")));
    projectPath = path.join(temporaryPath, "project");
    folderPath = path.join(temporaryPath, "incoming-folder");
    filePath = path.join(temporaryPath, "incoming.txt");
    fs.mkdirSync(projectPath);
    fs.mkdirSync(folderPath);
    fs.writeFileSync(filePath, "incoming\n");
    fs.writeFileSync(path.join(projectPath, "existing.txt"), "existing\n");
    lumine.project.setPaths([projectPath]);
    nativePaths = new Map();
    t.mock.method(webUtils, "getPathForFile", (file) => nativePaths.get(file) || "");
  });

  afterEach(async () => {
    await treeView?.destroy();
    treeView = null;
    lumine.project.setPaths(originalProjectPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(temporaryPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function transferFor(paths) {
    const files = paths.map((entryPath) => {
      const file = {};
      nativePaths.set(file, entryPath);
      return file;
    });
    return {
      types: ["Files"],
      files,
      items: paths.map((entryPath) => ({
        kind: "file",
        webkitGetAsEntry: () => ({
          isDirectory: fs.statSync(entryPath).isDirectory(),
          isFile: fs.statSync(entryPath).isFile(),
        }),
      })),
      getData: () => "",
      effectAllowed: "all",
      dropEffect: "none",
    };
  }

  function dispatchDrag(t, type, target, dataTransfer) {
    const event = new CustomEvent(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    t.mock.method(event, "stopPropagation");
    target.dispatchEvent(event);
    return event;
  }

  async function showTree(t) {
    globalThis.attachToDOM(lumine.workspace.getElement());
    treeView = new TreeView({});
    await treeView.show();
    t.mock.method(treeView, "pastePaths", async () => {});
    t.mock.method(treeView, "onDrop");
  }

  for (const surface of [
    "empty tree",
    "blank tree",
    "directory row",
    "file row",
    "sticky header",
    "special header",
  ]) {
    it(`adds an OS folder as a project root when dropped on the ${surface}`, async (t) => {
      if (surface === "empty tree") lumine.project.setPaths([]);
      await showTree(t);
      let target = treeView.scroller;
      let sectionDrop;
      if (surface === "directory row") {
        target = treeView.elementForTreeEntry(treeView.roots[0]).querySelector(".name");
      } else if (surface === "file row") {
        await treeView.revealPath(path.join(projectPath, "existing.txt"));
        target = treeView.elementForTreeEntry(treeView.selectedEntry()).querySelector(".name");
      } else if (surface === "sticky header") {
        treeView.renderStickyHeaderEntries([treeView.roots[0]]);
        target = treeView.stickyHeaderList.querySelector(".name");
      } else if (surface === "special header") {
        sectionDrop = t.mock.fn();
        const section = treeView.addSpecialRoot({
          name: "Recent",
          className: "recent",
          entryClassName: "recent-entry",
          getEntries: () => [path.join(projectPath, "existing.txt")],
          onDrop: sectionDrop,
        });
        treeView.rebuildVisibleRows();
        target = treeView.elementForTreeEntry(section.root).querySelector(".name");
      }
      const dataTransfer = transferFor([folderPath]);
      const files = dataTransfer.files;
      // FileList is protected before drop; available entry types guide its preview.
      dataTransfer.files = [];
      const over = dispatchDrag(t, "dragover", target, dataTransfer);

      assert.equal(over.defaultPrevented, true);
      assert.ok(over.stopPropagation.mock.callCount() > 0);
      assert.equal(dataTransfer.dropEffect, "copy");
      dataTransfer.files = files;
      const drop = dispatchDrag(t, "drop", target, dataTransfer);
      dataTransfer.files = [];
      assert.ok(treeView.onDrop.mock.callCount() > 0);
      await treeView.onDrop.mock.calls.at(-1).result;

      assert.equal(drop.defaultPrevented, true);
      assert.ok(drop.stopPropagation.mock.callCount() > 0);
      assert.deepEqual(
        lumine.project.getPaths(),
        surface === "empty tree" ? [folderPath] : [projectPath, folderPath],
      );
      assert.equal(treeView.pastePaths.mock.callCount(), 0);
      if (sectionDrop) assert.equal(sectionDrop.mock.callCount(), 0);
      assert.equal(fs.existsSync(folderPath), true);
      assert.equal(fs.existsSync(path.join(projectPath, "incoming-folder")), false);
    });
  }

  it("accepts Files-only protected metadata over blank tree space", async (t) => {
    await showTree(t);
    const dataTransfer = transferFor([folderPath]);
    const files = dataTransfer.files;
    dataTransfer.files = [];
    dataTransfer.items = [];

    const over = dispatchDrag(t, "dragover", treeView.scroller, dataTransfer);

    assert.equal(over.defaultPrevented, true);
    assert.ok(over.stopPropagation.mock.callCount() > 0);
    assert.equal(dataTransfer.dropEffect, "copy");
    dataTransfer.files = files;
    dispatchDrag(t, "drop", treeView.scroller, dataTransfer);
    dataTransfer.files = [];
    assert.ok(treeView.onDrop.mock.callCount() > 0);
    await treeView.onDrop.mock.calls.at(-1).result;
    assert.deepEqual(lumine.project.getPaths(), [projectPath, folderPath]);
    assert.equal(treeView.pastePaths.mock.callCount(), 0);
  });

  it("ignores unresolved paths and ordinary files dropped on blank tree space", async (t) => {
    await showTree(t);
    const dataTransfer = transferFor([filePath]);
    dataTransfer.files.push({});
    t.mock.method(lumine.project, "addPaths");

    dispatchDrag(t, "drop", treeView.scroller, dataTransfer);
    assert.ok(treeView.onDrop.mock.callCount() > 0);
    await treeView.onDrop.mock.calls.at(-1).result;

    assert.equal(lumine.project.addPaths.mock.callCount(), 0);
    assert.deepEqual(lumine.project.getPaths(), [projectPath]);
    assert.equal(treeView.pastePaths.mock.callCount(), 0);
  });

  it("adds all directories from a mixed native drop in one project change and pastes the file", async (t) => {
    const secondFolderPath = path.join(temporaryPath, "another-folder");
    fs.mkdirSync(secondFolderPath);
    await showTree(t);
    const dataTransfer = transferFor([folderPath, filePath, secondFolderPath]);
    const target = treeView.elementForTreeEntry(treeView.roots[0]);
    const didChangePaths = t.mock.fn();
    const subscription = lumine.project.onDidChangePaths(didChangePaths);

    try {
      dispatchDrag(t, "drop", target, dataTransfer);
      dataTransfer.files = [];
      assert.ok(treeView.onDrop.mock.callCount() > 0);
      await treeView.onDrop.mock.calls.at(-1).result;
    } finally {
      subscription.dispose();
    }

    const expectedPaths = [projectPath, folderPath, secondFolderPath];
    assert.deepEqual(lumine.project.getPaths(), expectedPaths);
    assert.deepEqual(
      didChangePaths.mock.calls.map((call) => call.arguments),
      [[expectedPaths]],
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.pastePaths.mock.calls,
        [[filePath], "cut", projectPath],
      ),
    );
  });

  for (const contents of ["files", "files and folders"]) {
    it(`shows move or copy consistently with the native modifier for ${contents} on a directory`, async (t) => {
      await showTree(t);
      const dataTransfer = transferFor(contents === "files" ? [filePath] : [filePath, folderPath]);
      const target = treeView.elementForTreeEntry(treeView.roots[0]);
      dataTransfer.files = [];

      for (const copy of [false, true]) {
        const event = new CustomEvent("dragover", { bubbles: true, cancelable: true });
        Object.defineProperties(event, {
          dataTransfer: { value: dataTransfer },
          ctrlKey: { value: process.platform !== "darwin" && copy },
          altKey: { value: process.platform === "darwin" && copy },
        });
        t.mock.method(event, "stopPropagation");
        target.dispatchEvent(event);

        assert.equal(event.defaultPrevented, true);
        assert.ok(event.stopPropagation.mock.callCount() > 0);
        assert.equal(dataTransfer.dropEffect, copy ? "copy" : "move");
      }
    });
  }
});

describe("TreeView native copy-drag modifiers", () => {
  for (const source of ["tree", "os"]) {
    for (const platform of ["win32", "linux", "darwin"]) {
      it(`uses the native copy modifier for ${source} drops on ${platform}`, async (t) => {
        const destination = path.resolve(__dirname, "../../spec", "destination");
        const sourcePath = __filename;
        const entryElement = document.createElement("li");
        entryElement.className = "entry directory";
        const treeView = {
          setDropTargetRow: TreeView.prototype.setDropTargetRow,
          rootDragAndDrop: { isDragging: () => false },
          isLumineTreeViewEvent: () => true,
          treeEntryForElement: () => ({ getPath: () => destination }),
          treeEntryForPath: () => null,
          pastePaths: t.mock.fn(async () => {}),
        };
        if (source === "os")
          t.mock.method(
            webUtils,
            "getPathForFile",
            ((value) => () => {
              return value;
            })(sourcePath),
          );
        const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
        Object.defineProperty(process, "platform", { ...descriptor, value: platform });
        try {
          for (let modifiers = 0; modifiers < 8; modifiers++) {
            const event = {
              target: entryElement,
              ctrlKey: Boolean(modifiers & 1),
              metaKey: Boolean(modifiers & 2),
              altKey: Boolean(modifiers & 4),
              dataTransfer: {
                getData: () => (source === "tree" ? JSON.stringify([sourcePath]) : ""),
                files: source === "os" ? [{}] : [],
              },
              preventDefault() {},
              stopPropagation() {},
            };
            await TreeView.prototype.onDrop.call(treeView, event);
            const copied = platform === "darwin" ? event.altKey : event.ctrlKey;
            assert.deepEqual(treeView.pastePaths.mock.calls.at(-1).arguments, [
              [sourcePath],
              copied ? "copy" : "cut",
              destination,
            ]);
          }
        } finally {
          Object.defineProperty(process, "platform", descriptor);
        }
      });
    }
  }
});

describe("TreeView workspace file drags", () => {
  function dragEntries(t, entries) {
    const rows = new Map();
    const container = document.createElement("ol");
    for (const entry of entries) {
      const row = document.createElement("li");
      row.classList.add("entry", entry.kind);
      row.textContent = path.basename(entry.getPath());
      rows.set(entry, row);
      container.appendChild(row);
    }
    globalThis.attachToDOM(container);

    const data = {};
    const dataTransfer = {
      effectAllowed: "uninitialized",
      setData(key, value) {
        data[key] = `${value}`;
      },
      getData(key) {
        return data[key] ?? "";
      },
      setDragImage: t.mock.fn(),
    };
    const selectedEntries = new Set(entries);
    const treeView = {
      dragImageFrame: new AnimationFrame(),
      setDropTargetRow: TreeView.prototype.setDropTargetRow,
      rootDragAndDrop: { canDragStart: () => false },
      treeEntryForElement: () => entries[0],
      getSelectedEntries: () => entries,
      selectedEntries,
      elementForTreeEntry: (entry) => rows.get(entry),
    };
    const event = {
      target: rows.get(entries[0]),
      dataTransfer,
      stopPropagation: t.mock.fn(),
    };

    TreeView.prototype.onDragStart.call(treeView, event);
    return { dataTransfer, event, treeView };
  }

  it("removes the previous drag image when a second drag starts before paint", (t) => {
    const callbacks = [];
    t.mock.method(window, "requestAnimationFrame", (callback) => callbacks.push(callback));
    const { dataTransfer, event, treeView } = dragEntries(t, [
      { kind: "file", parent: null, getPath: () => __filename },
    ]);
    const first = dataTransfer.setDragImage.mock.calls.at(-1).arguments[0];
    assert.equal(first.isConnected, true);
    TreeView.prototype.onDragStart.call(treeView, event);
    const second = dataTransfer.setDragImage.mock.calls.at(-1).arguments[0];
    assert.equal(first.isConnected, false);
    assert.equal(second.isConnected, true);
    assert.equal(callbacks.length, 1);
    callbacks[0]();
    assert.equal(second.isConnected, false);
    assert.equal(treeView.dragImage, null);
  });

  it("publishes selected files through the workspace drop protocol", (t) => {
    const firstPath = path.join(__dirname, "tree-view.test.js");
    const secondPath = path.resolve(__dirname, "../..", "package.json");
    const directoryPath = __dirname;
    const windowId = lumine.window.getId();
    const write = t.mock.method(lumine.workspaceDrops, "write");
    const entries = [
      { kind: "file", parent: null, getPath: () => firstPath },
      { kind: "directory", parent: null, getPath: () => directoryPath },
      { kind: "file", parent: null, getPath: () => secondPath },
    ];

    const { dataTransfer, event } = dragEntries(t, entries);

    assert.deepEqual(JSON.parse(dataTransfer.getData("initialPaths")), [
      firstPath,
      directoryPath,
      secondPath,
    ]);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        write.mock.calls,
        [
          dataTransfer,
          {
            kind: "tree-entries",
            effect: "copyMove",
            allowedLocations: ["center"],
            source: { windowId },
            items: [
              { type: "file", path: firstPath },
              { type: "directory", path: directoryPath },
              { type: "file", path: secondPath },
            ],
          },
        ],
      ),
    );
    assert.equal(dataTransfer.effectAllowed, "copyMove");
    assert.equal(dataTransfer.getData("text/plain"), [firstPath, secondPath].join("\n"));
    const uriList = dataTransfer.getData("text/uri-list").split("\r\n");
    assert.deepEqual(uriList, [pathToFileURL(firstPath).href, pathToFileURL(secondPath).href]);
    assert.ok(dataTransfer.setDragImage.mock.callCount() > 0);
    assert.ok(event.stopPropagation.mock.callCount() > 0);
  });

  it("keeps directory-only drags internal to the tree view", (t) => {
    const directoryPath = __dirname;
    const write = t.mock.method(lumine.workspaceDrops, "write");
    const { dataTransfer } = dragEntries(t, [
      { kind: "directory", parent: null, getPath: () => directoryPath },
    ]);

    assert.deepEqual(JSON.parse(dataTransfer.getData("initialPaths")), [directoryPath]);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        write.mock.calls,
        [
          dataTransfer,
          {
            kind: "tree-entries",
            effect: "copyMove",
            allowedLocations: ["center"],
            source: { windowId: lumine.window.getId() },
            items: [{ type: "directory", path: directoryPath }],
          },
        ],
      ),
    );
    assert.equal(dataTransfer.getData("text/plain"), "");
    assert.equal(dataTransfer.getData("text/uri-list"), "");
  });
});

describe("TreeView construction", () => {
  let originalProjectPaths;
  let treeView;

  beforeEach(() => {
    originalProjectPaths = lumine.project.getPaths();
    lumine.project.setPaths([path.resolve(__dirname, "../..")]);
  });

  afterEach(() => {
    treeView?.destroy();
    lumine.project.setPaths(originalProjectPaths);
  });

  it("mounts project rows inside the scroller and keeps stickies outside it", () => {
    treeView = new TreeView({});

    assert.equal(treeView.roots.length, 1);
    assert.equal(treeView.visibleRows[0], treeView.roots[0]);
    assert.equal(treeView.rowViews.has(treeView.roots[0]), true);
    assert.equal(treeView.scroller.contains(treeView.elementForTreeEntry(treeView.roots[0])), true);
    assert.equal(treeView.scroller.contains(treeView.stickyHeaderLayer), false);
    assert.equal(treeView.stickyHeaderLayer.parentElement, treeView.viewport);
    assert.equal(treeView.operationStatus.parentElement, treeView.element);
    assert.equal(treeView.operationStatus.hidden, true);
    assert.equal(treeView.fileOperationProcess.childProcess, undefined);
  });

  it("retires the empty project's deferred focus check on destruction", (t) => {
    lumine.project.setPaths([]);
    treeView = new TreeView({});
    const clear = t.mock.method(treeView.addProjectsView, "clearSelection", () => {});
    const callbacks = [];
    t.mock.method(window, "requestAnimationFrame", (callback) => callbacks.push(callback));
    t.mock.method(window, "cancelAnimationFrame", () => {});
    treeView.element.dispatchEvent(new FocusEvent("focusout"));
    treeView.element.dispatchEvent(new FocusEvent("focusout"));
    assert.equal(callbacks.length, 1);
    assert.equal(treeView.focusOutFrame.pending, true);
    treeView.destroy();
    assert.equal(treeView.focusOutFrame.pending, false);
    callbacks[0]();
    assert.equal(clear.mock.callCount(), 0);
  });

  it("defaults to sliding headers and observes exit behavior changes without recreating the tree", async (t) => {
    const key = "tree-view.stickyHeaderExitBehavior";
    const original = lumine.config.get(key);
    try {
      lumine.config.unset(key);
      treeView = new TreeView({});
      assert.equal(treeView.stickyHeaderExitBehavior, "slide");
      t.mock.method(treeView, "updateStickyHeaderOverlay");

      lumine.config.set(key, "unpin");
      assert.equal(treeView.stickyHeaderExitBehavior, "unpin");
      await conditionPromise(
        () => treeView.updateStickyHeaderOverlay.mock.callCount() > 0,
        "sticky header exit behavior update",
      );

      treeView.updateStickyHeaderOverlay.mock.resetCalls();
      lumine.config.set(key, "slide");
      assert.equal(treeView.stickyHeaderExitBehavior, "slide");
      await conditionPromise(
        () => treeView.updateStickyHeaderOverlay.mock.callCount() > 0,
        "restored sticky header exit behavior",
      );
    } finally {
      await treeView?.destroy();
      treeView = null;
      if (original === undefined) lumine.config.unset(key);
      else lumine.config.set(key, original);
    }
  });

  it("restores the expansion state of project roots and their folders from JSON", async () => {
    const projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-state-")));
    const openPath = path.join(projectPath, "open");
    const nestedPath = path.join(openPath, "nested");
    const closedPath = path.join(projectPath, "closed");
    fs.mkdirSync(nestedPath, { recursive: true });
    fs.mkdirSync(closedPath);
    lumine.project.setPaths([projectPath]);
    treeView = new TreeView({});

    try {
      const root = treeView.roots[0];
      await root.expand();
      await treeView.treeEntryForPath(openPath).expand();
      await treeView.treeEntryForPath(nestedPath).expand();
      root.collapse();

      const state = JSON.parse(JSON.stringify(treeView.serialize()));
      assert.equal(state.directoryExpansionStates[projectPath].isExpanded, false);
      assert.equal(Array.isArray(state.directoryExpansionStates[projectPath].entries), true);

      await treeView.destroy();
      treeView = new TreeView(state);
      assert.equal(treeView.roots[0].isExpanded, false);

      await treeView.roots[0].expand();
      await conditionPromise(
        () =>
          treeView.treeEntryForPath(openPath)?.isExpanded === true &&
          treeView.treeEntryForPath(nestedPath)?.isExpanded === true,
        "serialized tree expansion state",
      );
      assert.equal(treeView.treeEntryForPath(closedPath).isExpanded, false);
    } finally {
      await treeView?.destroy();
      treeView = null;
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("lets pane drops fall through the tree boundary to create a dock split", (t) => {
    const addTarget = t.mock.method(lumine.workspaceDrops, "addTarget");
    treeView = new TreeView({});

    const registration = addTarget.mock.calls.find(
      (call) => call.arguments[0] === treeView.element,
    );
    assert.partialDeepStrictEqual(registration?.arguments[1], {
      surface: "tree-view",
      allowPaneFallback: true,
    });
  });

  it("selects every visible row when Select All is used in the tree", () => {
    treeView = new TreeView({});
    treeView.addSpecialRoot({
      name: "Recent",
      className: "recent",
      entryClassName: "recent-entry",
      iconClass: "icon-history",
      getEntries: () => [__filename],
    });
    const previouslyFocused = treeView.visibleRows.at(-1);
    treeView.selectEntry(previouslyFocused);

    lumine.commands.dispatch(treeView.element, "core:select-all");

    assert.deepEqual(treeView.getSelectedEntries(), treeView.visibleRows);
    assert.equal(treeView.selectedEntry(), previouslyFocused);
    assert.ok(treeView.list.classList.contains("multi-select"));
  });

  it("binds the platform Select All shortcut in the tree", () => {
    treeView = new TreeView({});
    const keymapPath = path.join(__dirname, "../..", "keymaps", "main.json");
    lumine.keymaps.loadKeymap(keymapPath);

    try {
      const bindings = lumine.keymaps.findKeyBindings({
        target: treeView.element,
        command: "core:select-all",
      });
      const keystroke = process.platform === "darwin" ? "cmd-a" : "ctrl-a";
      assert.ok(bindings.map((binding) => binding.keystrokes).includes(keystroke));
    } finally {
      lumine.keymaps.removeBindingsFromSource(keymapPath);
    }
  });

  it("reports long-running cross-volume moves through the busy service", (t) => {
    treeView = new TreeView({});
    const provider = {
      add: t.mock.fn(),
      changeTitle: t.mock.fn(),
      dispose: t.mock.fn(),
    };
    treeView.setBusySignal({ create: () => provider });
    const sourcePath = path.join("root", "large.bin");

    treeView.beginOperationStatus({ id: 7, operation: "move", sourcePath });
    assert.ok(
      provider.add.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["tree-view: Moving large.bin"]),
      ),
    );

    treeView.updateOperationStatus({ id: 7, phase: "copying-to-move" });
    assert.ok(
      provider.changeTitle.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "tree-view: Copying to move large.bin",
          "tree-view: Moving large.bin",
        ]),
      ),
    );

    treeView.finishOperationStatus();
    assert.ok(provider.dispose.mock.callCount() > 0);
  });

  it("uses one visibility delay across every job in a queue", (t) => {
    treeView = new TreeView({});
    const first = {
      id: 1,
      operation: "copy",
      sourcePath: path.join("root", "first.bin"),
      destinationPath: path.join("target", "first.bin"),
      state: "running",
    };
    const second = {
      id: 2,
      operation: "copy",
      sourcePath: path.join("root", "second.bin"),
      destinationPath: path.join("target", "second.bin"),
      state: "queued",
    };
    let operations = [first, second];
    t.mock.method(treeView.fileOperationProcess, "getOperations", () => operations);

    t.mock.timers.enable({ apis: ["setTimeout"] });
    treeView.beginOperationStatus(first);
    treeView.fileOperationQueueChanged(operations);
    t.mock.timers.tick(100);
    assert.equal(treeView.operationStatus.hidden, true);

    operations = [second];
    treeView.finishOperationStatus();
    second.state = "running";
    treeView.beginOperationStatus(second);
    treeView.fileOperationQueueChanged(operations);

    t.mock.timers.tick(149);
    assert.equal(treeView.operationStatus.hidden, true);
    t.mock.timers.tick(1);
    assert.equal(treeView.operationStatus.hidden, false);
    assert.ok(treeView.operationStatus.textContent.includes("second.bin"));
    assert.ok(!treeView.operationStatus.textContent.includes("Copying"));
  });

  it("never shows the panel when the whole queue finishes within its delay", (t) => {
    treeView = new TreeView({});
    const first = { id: 1, operation: "copy", sourcePath: path.join("root", "first.bin") };
    const second = { id: 2, operation: "copy", sourcePath: path.join("root", "second.bin") };
    let operations = [first, second];
    t.mock.method(treeView.fileOperationProcess, "getOperations", () => operations);

    t.mock.timers.enable({ apis: ["setTimeout"] });
    treeView.beginOperationStatus(first);
    treeView.fileOperationQueueChanged(operations);
    t.mock.timers.tick(100);
    operations = [second];
    treeView.finishOperationStatus();
    treeView.beginOperationStatus(second);
    t.mock.timers.tick(100);
    operations = [];
    treeView.finishOperationStatus();
    t.mock.timers.tick(100);

    assert.equal(treeView.operationStatus.hidden, true);
    assert.ok(treeView.operationList.childElementCount === 0);
  });

  it("renders the current operation and queue with cancel buttons", (t) => {
    treeView = new TreeView({});
    const sourcePath = path.join("root", "large.bin");
    const nextPath = path.join("root", "next.bin");
    treeView.currentFileOperation = {
      id: 1,
      operation: "copy",
      sourcePath,
      phase: "copying",
      startedAt: Date.now(),
    };
    const getOperationsResult = [
      {
        id: 1,
        operation: "copy",
        sourcePath,
        destinationPath: sourcePath + ".copy",
        state: "running",
      },
      {
        id: 2,
        operation: "move",
        sourcePath: nextPath,
        destinationPath: nextPath + ".copy",
        state: "queued",
      },
    ];
    t.mock.method(treeView.fileOperationProcess, "getOperations", () => getOperationsResult);
    const getQueueProgressResult = {
      completed: 0,
      total: 2,
    };
    t.mock.method(treeView.fileOperationProcess, "getQueueProgress", () => getQueueProgressResult);
    t.mock.method(treeView.fileOperationProcess, "cancel", () => true);
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});

    treeView.showOperationStatus();

    const rows = treeView.operationStatus.querySelectorAll(".tree-view-operation-row");
    assert.equal(rows.length, 2);
    assert.ok(rows[0].textContent.includes("large.bin"));
    assert.ok(!rows[0].textContent.includes("Copying"));
    assert.ok(
      rows[0]
        .querySelector(".tree-view-operation-indicator")
        .classList.contains("loading-spinner-tiny"),
    );
    assert.ok(rows[0].lastElementChild.classList.contains("tree-view-operation-indicator"));
    assert.ok(rows[0].querySelector(".tree-view-operation-kind").classList.contains("icon-clippy"));
    assert.equal(rows[1].textContent, "next.bin");
    assert.equal(rows[1].querySelector(".tree-view-operation-indicator"), null);
    assert.ok(
      rows[1].querySelector(".tree-view-operation-kind").classList.contains("icon-diff-renamed"),
    );
    assert.equal(treeView.operationProgressLabel.textContent, "0 / 2");
    assert.equal(treeView.operationProgress.max, 2);
    assert.ok(treeView.operationProgress.value === 0);

    const pauseButton = treeView.operationPauseButton;
    const clearButton = treeView.operationClearButton;
    assert.ok(pauseButton.classList.contains("icon-playback-pause"));
    assert.ok(clearButton.classList.contains("icon-trashcan"));
    pauseButton.click();
    clearButton.click();
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        dispatch.mock.calls,
        [lumine.workspace.getElement(), "tree-view:pause-queue"],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        dispatch.mock.calls,
        [lumine.workspace.getElement(), "tree-view:clear-queue"],
      ),
    );

    assert.equal(treeView.operationStatus.querySelector(".tree-view-operation-cancel"), null);
    assert.ok(rows[0].classList.contains("is-cancellable"));
    assert.equal(rows[0].getAttribute("role"), "button");
    rows[0].click();
    rows[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.ok(
      treeView.fileOperationProcess.cancel.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [1]),
      ),
    );
    assert.ok(
      treeView.fileOperationProcess.cancel.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [2]),
      ),
    );

    treeView.fileOperationProcess.queuePaused = true;
    treeView.renderOperationStatus();
    const resumeButton = treeView.operationPauseButton;
    assert.equal(resumeButton, pauseButton);
    assert.ok(resumeButton.classList.contains("icon-playback-play"));
    resumeButton.click();
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        dispatch.mock.calls,
        [lumine.workspace.getElement(), "tree-view:resume-queue"],
      ),
    );
  });

  it("keeps document retargeting isolated between queued moves", async (t) => {
    treeView = new TreeView({});
    const first = { path: path.resolve("root", "first.txt") };
    const second = { path: path.resolve("root", "second.txt") };
    const firstRename = {
      oldPath: first.path,
      newPath: path.resolve("root", "moved-first.txt"),
      isDirectory: false,
    };
    const secondRename = {
      oldPath: second.path,
      newPath: path.resolve("root", "moved-second.txt"),
      isDirectory: false,
    };
    const registrations = [first, second].map((owner) =>
      lumine.workspace.registerFileDocument({
        owner,
        getPath: () => owner.path,
        setPath: (nextPath) => {
          owner.path = nextPath;
        },
      }),
    );
    const completions = new Map();
    t.mock.method(
      treeView.fileOperationProcess,
      "run",
      (_kind, source) =>
        new Promise((resolve) => {
          completions.set(source, resolve);
        }),
    );
    try {
      const firstMove = treeView.runFileMove(first.path, firstRename.newPath);
      const secondMove = treeView.runFileMove(second.path, secondRename.newPath);
      await conditionPromise(() => completions.has(firstRename.oldPath));
      completions.get(firstRename.oldPath)({ renames: [firstRename] });
      await firstMove;
      assert.equal(first.path, firstRename.newPath);
      assert.equal(second.path, secondRename.oldPath);
      await conditionPromise(() => completions.has(secondRename.oldPath));
      completions.get(secondRename.oldPath)({ renames: [secondRename] });
      await secondMove;
      assert.equal(second.path, secondRename.newPath);
    } finally {
      registrations.forEach((registration) => registration.dispose());
    }
  });

  it("keeps registered root sections before mounted project rows", (t) => {
    treeView = new TreeView({});
    const rebuildVisibleRows = t.mock.method(treeView, "rebuildVisibleRows");
    const section = treeView.addSpecialRoot({
      name: "Recent",
      className: "recent",
      entryClassName: "recent-entry",
      iconClass: "icon-history",
      getEntries: () => [__filename],
    });

    assert.equal(rebuildVisibleRows.mock.callCount(), 1);
    assert.equal(treeView.list.firstElementChild, section.element);
    assert.equal(
      section.element.nextElementSibling,
      treeView.elementForTreeEntry(treeView.roots[0]),
    );
    assert.ok(
      treeView.elementForTreeEntry(section.root).querySelectorAll(".tree-view-indent-guide")
        .length === 0,
    );
    assert.equal(
      treeView.elementForTreeEntry(section.entries[0]).querySelectorAll(".tree-view-indent-guide")
        .length,
      1,
    );
  });

  it("refreshes all registered sections before rebuilding the rows once", (t) => {
    treeView = new TreeView({});
    const sections = ["Recent", "Favourites"].map((name) =>
      treeView.addSpecialRoot({
        name,
        className: name.toLowerCase(),
        getEntries: () => [__filename],
      }),
    );
    const updates = sections.map((section) => t.mock.method(section, "refreshEntries"));
    const render = t.mock.method(treeView, "rebuildVisibleRows");
    treeView.refreshSpecialRoots();
    for (const update of updates) assert.equal(update.mock.callCount(), 1);
    assert.equal(render.mock.callCount(), 1);
    for (const section of sections) {
      const entry = section.entries[0];
      assert.equal(treeView.elementForTreeEntry(entry).parentElement, section.element);
    }
  });

  describe("when a root section stops showing its entries", () => {
    function sectionWithSelectedEntry() {
      treeView = new TreeView({});
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
      });
      treeView.selectEntry(section.entries[0]);
      assert.deepEqual(treeView.getSelectedEntries(), [section.entries[0]]);
      return section;
    }

    // A closed section keeps its entries registered, so nothing drops them out
    // of the selection on its own — the selection would stay on a row that is
    // no longer rendered, and every command reading it would act on that row.
    it("hands the selection to the section root when it collapses", () => {
      const section = sectionWithSelectedEntry();

      section.collapse();

      assert.equal(treeView.selectedEntries.has(section.entries[0]), false);
      assert.deepEqual(treeView.getSelectedEntries(), [section.root]);
      assert.equal(treeView.lastFocusedEntry, section.root);
    });

    it("falls back to a project row when the section itself is hidden", () => {
      const section = sectionWithSelectedEntry();

      section.toggleVisible();

      assert.equal(treeView.selectedEntries.has(section.entries[0]), false);
      assert.deepEqual(treeView.getSelectedEntries(), [treeView.roots[0]]);
    });

    it("leaves a selection outside the section alone", () => {
      const section = sectionWithSelectedEntry();
      treeView.selectEntry(treeView.roots[0]);

      section.collapse();

      assert.deepEqual(treeView.getSelectedEntries(), [treeView.roots[0]]);
    });
  });

  describe("a folder pinned in a root section", () => {
    const specDirectory = __dirname;
    let entries, config;

    function register(overrides = {}) {
      treeView = new TreeView({});
      entries = [specDirectory];
      config = {
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => entries,
        ...overrides,
      };
      return treeView.addSpecialRoot(config);
    }

    it("is backed by a real directory, so it expands like a project folder", async () => {
      const section = register();
      const pinned = section.entries[0];

      assert.equal(pinned.kind, "directory");
      assert.equal(pinned.special, true);
      assert.equal(pinned.section, section);

      await pinned.expand();

      assert.equal(pinned.isExpanded, true);
      assert.ok(pinned.children.length > 0);
      const child = pinned.children.find((entry) => entry.name === path.basename(__filename));
      assert.notEqual(child, undefined);
      // Only the pinned row is virtual — everything under it is an ordinary
      // entry that renames and deletes like any other.
      assert.equal(child.special, false);
      assert.equal(child.section, section);
      assert.equal(child.entryClassName, "recent-entry");
    });

    it("leaves the project copy of a pinned path as the one to reveal", async () => {
      const section = register();
      await section.entries[0].expand();

      const found = treeView.treeEntryForPath(specDirectory);

      assert.notEqual(found, section.entries[0]);
      assert.equal(found.section, null);
    });

    it("renders the rows it reveals inside the section's own list", async () => {
      const section = register();
      await section.entries[0].expand();
      treeView.rebuildVisibleRows();

      const child = section.entries[0].children[0];
      assert.equal(treeView.elementForTreeEntry(child).parentElement, section.element);
    });

    it("stays open across a refresh that leaves its path alone", async () => {
      const section = register();
      const pinned = section.entries[0];
      await pinned.expand();

      entries = [specDirectory, __filename];
      section.refresh();

      assert.equal(section.entries[0], pinned);
      assert.equal(pinned.isExpanded, true);
      assert.equal(section.entries[1].kind, "file");
    });

    it("reopens at the same folders after the section is rebuilt", async () => {
      const expansionStates = new Map();
      treeView = new TreeView({});
      entries = [specDirectory];
      config = {
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => entries,
      };
      const section = treeView.addSpecialRoot(config, expansionStates);
      await section.entries[0].expand();
      treeView.removeSpecialRoot(section);

      const rebuilt = treeView.addSpecialRoot(config, expansionStates);

      assert.equal(rebuilt.entries[0].item.expansionState.isExpanded, true);
    });

    it("drops a path that is gone and re-reads one whose kind changed", () => {
      const section = register();
      const first = section.entries[0];

      entries = [path.join(specDirectory, "does-not-exist")];
      section.refresh();

      assert.equal(section.entries.length, 1);
      assert.notEqual(section.entries[0], first);
      assert.equal(section.entries[0].kind, "file");
      assert.equal(section.entries[0].exists, false);
      assert.equal(treeView.treeEntries.has(first), false);
    });
  });

  describe("removing a selection that includes pinned rows", () => {
    let previousConfirmDelete, previousCloseDeletedFileTabs;

    beforeEach(() => {
      previousConfirmDelete = lumine.config.get("tree-view.confirmDelete");
      previousCloseDeletedFileTabs = lumine.config.get("core.closeDeletedFileTabs");
      lumine.config.set("tree-view.confirmDelete", true);
    });

    afterEach(async () => {
      lumine.config.set("tree-view.confirmDelete", previousConfirmDelete);
      lumine.config.set("core.closeDeletedFileTabs", previousCloseDeletedFileTabs);
    });

    const prepareOpenEditorRemoval = async (t) => {
      const editor = await lumine.workspace.open(__filename);
      treeView = new TreeView({});
      const entry = {
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => __filename,
      };
      t.mock.method(treeView, "hasFocus", () => true);
      const selectedPathsResult = [__filename];
      t.mock.method(treeView, "selectedPaths", () => selectedPathsResult);
      const getSelectedEntriesResult = [entry];
      t.mock.method(treeView, "getSelectedEntries", () => getSelectedEntriesResult);
      t.mock.method(treeView, "updateRoots", () => {});
      const confirmResult = Promise.resolve(0);
      t.mock.method(lumine.window, "confirm", () => confirmResult);
      const trashItemResult = Promise.resolve();
      t.mock.method(lumine.shell, "trashItem", () => trashItemResult);
      return editor;
    };

    it("trashes an ordinary entry through the shell service", async (t) => {
      treeView = new TreeView({});
      const entry = {
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => __filename,
      };
      t.mock.method(treeView, "hasFocus", () => true);
      const selectedPathsResult2 = [__filename];
      t.mock.method(treeView, "selectedPaths", () => selectedPathsResult2);
      const getSelectedEntriesResult2 = [entry];
      t.mock.method(treeView, "getSelectedEntries", () => getSelectedEntriesResult2);
      t.mock.method(treeView, "updateRoots", () => {});
      const confirmResult2 = Promise.resolve(0);
      t.mock.method(lumine.window, "confirm", () => confirmResult2);
      const trashItemResult2 = Promise.resolve();
      t.mock.method(lumine.shell, "trashItem", () => trashItemResult2);

      await treeView.removeSelectedEntries();

      assert.ok(lumine.window.confirm.mock.callCount() > 0);
      assert.ok(
        lumine.shell.trashItem.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [__filename]),
        ),
      );
    });

    it("leaves editor closing to the workspace file-state observer", async (t) => {
      lumine.config.set("core.closeDeletedFileTabs", true);
      const editor = await prepareOpenEditorRemoval(t);

      await treeView.removeSelectedEntries();

      assert.equal(editor.isDestroyed(), false);
    });

    it("lists up to five selected paths in the trash confirmation", async (t) => {
      treeView = new TreeView({});
      const selectedPaths = Array.from({ length: 5 }, (_, index) =>
        path.join(__dirname, "../../spec", `selected-${index}`),
      );
      const selectedEntries = selectedPaths.map((selectedPath) => ({
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => selectedPath,
      }));
      t.mock.method(treeView, "hasFocus", () => true);
      const selectedPathsResult3 = selectedPaths;
      t.mock.method(treeView, "selectedPaths", () => selectedPathsResult3);
      const getSelectedEntriesResult3 = selectedEntries;
      t.mock.method(treeView, "getSelectedEntries", () => getSelectedEntriesResult3);
      const confirmResult3 = Promise.resolve(1);
      t.mock.method(lumine.window, "confirm", () => confirmResult3);

      await treeView.removeSelectedEntries();

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          lumine.window.confirm.mock.calls,
          [
            {
              message: "Are you sure you want to delete the selected items?",
              detail: `You are deleting:\n${selectedPaths.join("\n")}`,
              buttons: ["Move to Trash", "Cancel"],
            },
          ],
        ),
      );
    });

    it("shows only the item count above the trash confirmation path limit", async (t) => {
      treeView = new TreeView({});
      const selectedPaths = Array.from({ length: 6 }, (_, index) =>
        path.join(__dirname, "../../spec", `selected-${index}`),
      );
      const selectedEntries = selectedPaths.map((selectedPath) => ({
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => selectedPath,
      }));
      t.mock.method(treeView, "hasFocus", () => true);
      const selectedPathsResult4 = selectedPaths;
      t.mock.method(treeView, "selectedPaths", () => selectedPathsResult4);
      const getSelectedEntriesResult4 = selectedEntries;
      t.mock.method(treeView, "getSelectedEntries", () => getSelectedEntriesResult4);
      const confirmResult4 = Promise.resolve(1);
      t.mock.method(lumine.window, "confirm", () => confirmResult4);

      await treeView.removeSelectedEntries();

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          lumine.window.confirm.mock.calls,
          [
            {
              message: "Are you sure you want to delete 6 items?",
              buttons: ["Move to Trash", "Cancel"],
            },
          ],
        ),
      );
    });

    it("skips the trash confirmation when configured", async (t) => {
      const temporaryPath = fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-confirm-delete-"));
      const selectedPath = path.join(temporaryPath, "selected.txt");
      try {
        // The selected file belongs to this spec, independent of the loaded test program.
        fs.writeFileSync(selectedPath, "selected");
        lumine.config.set("tree-view.confirmDelete", false);
        treeView = new TreeView({});
        const entry = {
          special: false,
          specialRoot: false,
          parent: null,
          getPath: () => selectedPath,
        };
        t.mock.method(treeView, "hasFocus", () => true);
        const selectedPathsResult5 = [selectedPath];
        t.mock.method(treeView, "selectedPaths", () => selectedPathsResult5);
        const getSelectedEntriesResult5 = [entry];
        t.mock.method(treeView, "getSelectedEntries", () => getSelectedEntriesResult5);
        t.mock.method(treeView, "updateRoots", () => {});
        t.mock.method(lumine.window, "confirm", () => {});
        const trashItemResult3 = Promise.resolve();
        t.mock.method(lumine.shell, "trashItem", () => trashItemResult3);

        await treeView.removeSelectedEntries();

        assert.equal(lumine.window.confirm.mock.callCount(), 0);
        assert.ok(
          lumine.shell.trashItem.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [selectedPath]),
          ),
        );
      } finally {
        fs.rmSync(temporaryPath, { recursive: true, force: true });
      }
    });

    it("does not trash a replacement that appears while delete is being prepared", async (t) => {
      lumine.config.set("tree-view.confirmDelete", false);
      const temporaryPath = fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-delete-"));
      const selectedPath = path.join(temporaryPath, "selected");
      fs.writeFileSync(selectedPath, "original");
      treeView = new TreeView({});
      const entry = {
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => selectedPath,
      };
      t.mock.method(treeView, "hasFocus", () => true);
      const selectedPathsResult6 = [selectedPath];
      t.mock.method(treeView, "selectedPaths", () => selectedPathsResult6);
      const getSelectedEntriesResult6 = [entry];
      t.mock.method(treeView, "getSelectedEntries", () => getSelectedEntriesResult6);
      const trashItemResult4 = Promise.resolve();
      t.mock.method(lumine.shell, "trashItem", () => trashItemResult4);
      treeView.fileOperationEvents = {
        will: t.mock.fn(() => {
          fs.rmSync(selectedPath);
          fs.mkdirSync(selectedPath);
          return true;
        }),
        did: t.mock.fn(),
      };

      await treeView.removeSelectedEntries();

      assert.equal(lumine.shell.trashItem.mock.callCount(), 0);
      assert.equal(fs.statSync(selectedPath).isDirectory(), true);
      assert.equal(treeView.fileOperationEvents.did.mock.callCount(), 0);
      fs.rmSync(temporaryPath, { recursive: true, force: true });
    });

    it("reports successful deletions once after every selected path settles", async (t) => {
      lumine.config.set("tree-view.confirmDelete", false);
      const temporaryPath = fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-delete-"));
      const paths = ["deleted.txt", "failed.txt"].map((name) => {
        const filePath = path.join(temporaryPath, name);
        fs.writeFileSync(filePath, name);
        return filePath;
      });
      treeView = new TreeView({});
      const entries = paths.map((selectedPath) => ({
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => selectedPath,
      }));
      t.mock.method(treeView, "hasFocus", () => true);
      const selectedPathsResult7 = paths;
      t.mock.method(treeView, "selectedPaths", () => selectedPathsResult7);
      const getSelectedEntriesResult7 = entries;
      t.mock.method(treeView, "getSelectedEntries", () => getSelectedEntriesResult7);
      t.mock.method(lumine.shell, "trashItem", (selectedPath) =>
        selectedPath === paths[0] ? Promise.resolve() : Promise.reject(new Error("failed")),
      );
      treeView.fileOperationEvents = {
        will: t.mock.fn(async () => true),
        did: t.mock.fn(async () => {}),
      };

      await treeView.removeSelectedEntries();

      assert.equal(treeView.fileOperationEvents.did.mock.callCount(), 1);
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          treeView.fileOperationEvents.did.mock.calls,
          [
            "didDelete",
            {
              paths: [paths[0]],
              entries: [{ path: paths[0], isDirectory: false }],
            },
          ],
        ),
      );
      fs.rmSync(temporaryPath, { recursive: true, force: true });
    });

    it("retains each path and cause when synchronous and asynchronous trash operations fail", async (t) => {
      lumine.config.set("tree-view.confirmDelete", false);
      const temporaryPath = fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-trash-errors-"));
      try {
        const paths = ["[a] locked.txt", "[b] full.txt"].map((name) => {
          const filePath = path.join(temporaryPath, name);
          fs.writeFileSync(filePath, name);
          return filePath;
        });
        const errors = [
          new Error(`EACCES: cannot move '${paths[0]}'`),
          new Error(`ENOSPC: no space left on device for '${paths[1]}'`),
        ];
        treeView = new TreeView({});
        const entries = paths.map((selectedPath) => ({
          special: false,
          specialRoot: false,
          parent: null,
          getPath: () => selectedPath,
        }));
        t.mock.method(treeView, "hasFocus", () => true);
        const selectedPathsResult8 = paths;
        t.mock.method(treeView, "selectedPaths", () => selectedPathsResult8);
        const getSelectedEntriesResult8 = entries;
        t.mock.method(treeView, "getSelectedEntries", () => getSelectedEntriesResult8);
        t.mock.method(treeView.emitter, "emit");
        t.mock.method(lumine.notifications, "addError", () => {});
        t.mock.method(lumine.shell, "trashItem", (selectedPath) => {
          if (selectedPath === paths[0]) throw errors[0];
          return Promise.reject(errors[1]);
        });

        await treeView.removeSelectedEntries();

        assert.deepEqual(
          lumine.notifications.addError.mock.calls.map((call) => call.arguments),
          [
            [
              "Failed to move 2 entries to Trash",
              {
                description: treeView.formatTrashEnabledMessage(),
                detailCollapsed: true,
                detail: `Path: ${paths[0]}\n${errors[0].message}\n\nPath: ${paths[1]}\n${errors[1].message}`,
                dismissable: true,
              },
            ],
          ],
        );
        for (const selectedPath of paths) {
          assert.ok(
            ((calls, expected) =>
              calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
              treeView.emitter.emit.mock.calls,
              [
                "delete-entry-failed",
                {
                  pathToDelete: selectedPath,
                },
              ],
            ),
          );
          assert.equal(fs.existsSync(selectedPath), true);
        }
      } finally {
        fs.rmSync(temporaryPath, { recursive: true, force: true });
      }
    });

    it("hands the pinned paths to the section instead of deleting them", async (t) => {
      const onRemove = t.mock.fn();
      treeView = new TreeView({});
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
        onRemove,
      });
      t.mock.method(treeView, "hasFocus", () => true);
      t.mock.method(lumine.window, "confirm", () => {});
      treeView.selectEntry(section.entries[0]);

      await treeView.removeSelectedEntries();

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          onRemove.mock.calls,
          [[__filename]],
        ),
      );
      // The path itself is never handed to the delete machinery.
      assert.equal(lumine.window.confirm.mock.callCount(), 0);
    });

    it("does nothing for the section header, which is not a path", async (t) => {
      const onRemove = t.mock.fn();
      treeView = new TreeView({});
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
        onRemove,
      });
      t.mock.method(treeView, "hasFocus", () => true);
      t.mock.method(lumine.window, "confirm", () => {});
      treeView.selectEntry(section.root);

      await treeView.removeSelectedEntries();

      assert.equal(onRemove.mock.callCount(), 0);
      assert.equal(lumine.window.confirm.mock.callCount(), 0);
    });
  });

  describe("dropping onto a root section", () => {
    it("hands the dropped paths to the section that owns the header", async (t) => {
      const onDrop = t.mock.fn();
      treeView = new TreeView({});
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
        onDrop,
      });
      treeView.rebuildVisibleRows();
      const header = treeView.elementForTreeEntry(section.root);
      const data = {};
      const dataTransfer = {
        get items() {
          return Object.keys(data).map((type) => ({ kind: "string", type }));
        },
        setData(type, value) {
          data[type] = `${value}`;
        },
        getData(type) {
          return data[type] ?? "";
        },
        clearData(type) {
          delete data[type];
        },
      };
      lumine.workspaceDrops.write(dataTransfer, {
        kind: "tree-entries",
        effect: "copyMove",
        allowedLocations: ["center"],
        source: { windowId: lumine.window.getId() },
        items: [{ type: "file", path: "/dropped.js" }],
      });
      dataTransfer.setData("initialPaths", JSON.stringify(["/dropped.js"]));
      const event = {
        target: header,
        preventDefault() {},
        stopPropagation() {},
        dataTransfer,
      };

      await treeView.onDrop(event);

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          onDrop.mock.calls,
          [["/dropped.js"]],
        ),
      );
    });
  });

  describe("revealing a path", () => {
    it("mounts the whole collapsed path once before its directory watchers settle", async (t) => {
      treeView = new TreeView({});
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
        assert.deepEqual(
          scroll.mock.calls.map((call) => call.arguments),
          [[treeView.selectedEntry(), true]],
        );
        assert.equal(settled.mock.callCount(), 0);
      } finally {
        releaseWatch();
        await Promise.allSettled([revealPromise]);
      }
      assert.equal(await revealPromise, "revealed");

      assert.ok(settled.mock.callCount() > 0);
    });

    it("leaves the last reveal selected when two watcher sets settle in reverse order", async (t) => {
      treeView = new TreeView({});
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

        assert.ok(secondSettled.mock.callCount() > 0);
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
      treeView = new TreeView({});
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
      treeView = new TreeView({});

      await treeView.revealPath(__dirname);

      assert.equal(treeView.selectedEntry()?.getPath(), __dirname);
      assert.equal(treeView.selectedEntry()?.isExpanded, true);
    });

    it("preserves a click made while a revealed directory is loading", async (t) => {
      treeView = new TreeView({});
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
      treeView = new TreeView({});
      await treeView.roots[0].expand();
      treeView.roots[0].collapse(true);

      await treeView.revealCreatedPath(__dirname);

      assert.equal(treeView.roots[0].isExpanded, true);
      assert.equal(treeView.selectedEntry()?.getPath(), __dirname);
      assert.equal(treeView.selectedEntry()?.isExpanded, false);
    });

    it("centres the row when a reveal was asked for", async (t) => {
      treeView = new TreeView({});
      t.mock.method(treeView, "scrollToEntry", () => {});

      await treeView.revealPath(__filename);

      assert.equal(treeView.scrollToEntry.mock.calls.at(-1).arguments[1], true);
    });

    it("scrolls to the nearest edge when the caller says so", async (t) => {
      treeView = new TreeView({});
      t.mock.method(treeView, "scrollToEntry", () => {});

      await treeView.revealPath(__filename, { center: false });

      assert.equal(treeView.scrollToEntry.mock.calls.at(-1).arguments[1], false);
    });
  });

  describe("revealing on its own, because auto reveal is on", () => {
    // The reveal follows the active pane item, so it runs on every tab switch
    // rather than on a request. Centring there hauls the tree around behind a
    // user who never asked it to move.
    it("scrolls no further than it takes to bring the row into view", async (t) => {
      treeView = new TreeView({});
      t.mock.method(treeView, "revealActiveFile", () => {});
      lumine.config.set("tree-view.autoReveal", true);

      await lumine.workspace.open(__filename);

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          treeView.revealActiveFile.mock.calls,
          [
            {
              show: false,
              focus: false,
              center: false,
            },
          ],
        ),
      );
    });

    it("reveals the replacement resource without changing the active item", async (t) => {
      treeView = new TreeView({});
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
      assert.ok(treeView.selectActiveFile.mock.callCount() > 0);
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          treeView.revealActiveFile.mock.calls,
          [
            {
              show: false,
              focus: false,
              center: false,
            },
          ],
        ),
      );
      emitter.dispose();
    });
  });

  describe("the selection a package reads", () => {
    it("leaves out the section header, which is a label rather than a path", () => {
      treeView = new TreeView({});
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
      });

      treeView.selectEntry(section.root);
      treeView.selectMultipleEntries(section.entries[0]);

      assert.deepEqual(treeView.selectedPaths(), [__filename]);
    });
  });

  describe("copying the selected entry's path", () => {
    beforeEach((t) => {
      t.mock.method(lumine.clipboard, "write", () => {});
    });

    it("copies the path the first time an entry is selected", () => {
      treeView = new TreeView({});
      const root = treeView.roots[0];

      treeView.selectEntry(root);
      treeView.copySelectedEntryPath();

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          lumine.clipboard.write.mock.calls,
          [root.getPath()],
        ),
      );
    });

    it("copies every selected path, one per line and in row order", async () => {
      treeView = new TreeView({});
      await treeView.revealPath(__filename);
      const file = treeView.selectedEntry();
      const root = treeView.roots[0];

      treeView.selectEntry(root);
      treeView.selectMultipleEntries(file);
      treeView.copySelectedEntryPath();

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          lumine.clipboard.write.mock.calls,
          [`${root.getPath()}\n${__filename}`],
        ),
      );
    });

    it("leaves out the rows a relative path cannot be made of", async () => {
      treeView = new TreeView({});
      await treeView.revealPath(__filename);
      const file = treeView.selectedEntry();

      // The project folder relativizes to nothing, so the line it would
      // contribute is empty — it drops out rather than copying a blank line.
      treeView.selectEntry(treeView.roots[0]);
      treeView.selectMultipleEntries(file);
      treeView.copySelectedEntryPath(true);

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          lumine.clipboard.write.mock.calls,
          [path.relative(path.resolve(__dirname, "../.."), __filename)],
        ),
      );
    });

    it("copies a path on screen twice only once", async () => {
      treeView = new TreeView({});
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
      });
      await treeView.revealPath(__filename);
      const projectRow = treeView.selectedEntry();

      // A pinned row and the project row stand for the same file, and the
      // header for no file at all.
      treeView.selectEntry(section.root);
      treeView.selectMultipleEntries(section.entries[0]);
      treeView.selectMultipleEntries(projectRow);
      treeView.copySelectedEntryPath();

      assert.ok(
        lumine.clipboard.write.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [__filename]),
        ),
      );
    });

    it("copies a path relative to the project folder holding it", async () => {
      treeView = new TreeView({});
      await treeView.revealPath(__filename);

      treeView.copySelectedEntryPath(true);

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          lumine.clipboard.write.mock.calls,
          [path.relative(path.resolve(__dirname, "../.."), __filename)],
        ),
      );
    });

    it("leaves the clipboard alone for a project folder, which relativizes to nothing", () => {
      treeView = new TreeView({});

      treeView.selectEntry(treeView.roots[0]);
      treeView.copySelectedEntryPath(true);

      assert.equal(lumine.clipboard.write.mock.callCount(), 0);
    });

    it("leaves the clipboard alone for a section header, which owns no path", () => {
      treeView = new TreeView({});
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
      });

      treeView.selectEntry(section.root);
      treeView.copySelectedEntryPath();

      assert.equal(lumine.clipboard.write.mock.callCount(), 0);
    });
  });

  describe("expanding the selected entry", () => {
    beforeEach((t) => {
      const openResult = Promise.resolve();
      t.mock.method(lumine.workspace, "open", () => openResult);
    });

    it("leaves a selected file closed", async () => {
      treeView = new TreeView({});
      await treeView.revealPath(__filename);
      const selectedFile = treeView.selectedEntry();

      lumine.commands.dispatch(treeView.element, "tree-view:expand-item");

      assert.equal(treeView.selectedEntry(), selectedFile);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("still delegates a selected directory to its expand behavior", (t) => {
      treeView = new TreeView({});
      const root = treeView.roots[0];
      treeView.selectEntry(root);
      t.mock.method(treeView, "expandDirectory");

      lumine.commands.dispatch(treeView.element, "tree-view:expand-item");

      assert.ok(treeView.expandDirectory.mock.callCount() > 0);
    });
  });

  describe("the context menu of a project folder", () => {
    let pack, disposable;

    const openMenu = () => {
      const packagePath = path.resolve(__dirname, "../..");
      pack = lumine.packages.loadPackage(packagePath);
      assert.equal(pack.path, packagePath);
      const [, menu] = pack.menus.find(([menuPath]) => menuPath.endsWith("main.jsonc"));
      disposable = lumine.contextMenu.add(menu["context-menu"]);

      treeView = new TreeView({});
      lumine.workspace.getLeftDock().getActivePane().getElement().appendChild(treeView.element);
      globalThis.attachToDOM(lumine.workspace.getElement());
      return treeView.elementForTreeEntry(treeView.roots[0]).querySelector(":scope > .header");
    };

    const labels = (element) =>
      lumine.contextMenu
        .templateForElement(element)
        .filter((item) => item.visible !== false)
        .map((item) => item.label);

    afterEach(async () => {
      disposable?.dispose();
      if (pack) await lumine.packages.unloadPackage(pack.name);
      disposable = pack = null;
    });

    it("claims the project-relative path item so the whole-tree menu cannot offer it", () => {
      const rootHeader = openMenu();

      assert.ok(labels(rootHeader).includes("Copy Full Path"));
      assert.ok(!labels(rootHeader).includes("Copy Project Path"));
      assert.ok(labels(treeView.list).includes("Copy Project Path"));
    });

    // Project management stays together after file operations and path copying.
    it("keeps the items that act on the project in one run", () => {
      const rootHeader = openMenu();
      const shown = labels(rootHeader);
      const at = (label) => shown.indexOf(label);

      const project = [
        "Add Project Folder…",
        "Remove Project Folder",
        "Collapse All Project Folders",
      ];
      for (const label of project) assert.ok(at(label) > -1);
      assert.deepEqual(
        project.map(at),
        project.map((_, i) => at(project[0]) + i),
      );

      assert.ok(!shown.includes("Open in New Window"));
      assert.ok(!shown.includes("Open in Detached Window"));
      assert.ok(!shown.includes("Open in This Window"));
      assert.ok(at("Add Project Folder…") > at("Paste"));
      assert.ok(at("Copy Full Path") < at("Add Project Folder…"));
    });

    it("keeps path items before project actions without old window actions", () => {
      openMenu();
      const shown = labels(treeView.list);
      const at = (label) => shown.indexOf(label);

      assert.ok(!shown.includes("Open in New Window"));
      assert.ok(!shown.includes("Open in Detached Window"));
      assert.ok(!shown.includes("Open in This Window"));
      assert.ok(at("Add Project Folder…") > at("Paste"));
      assert.ok(at("Copy Full Path") < at("Add Project Folder…"));
      assert.equal(at("Copy Project Path"), at("Copy Full Path") + 1);
    });

    // The same four rows core writes flat in the pane menu, spelled the same
    // way. Core's block is scoped away from dock panes so it never reaches the
    // tree, which means there is nothing here to collide with and no reason to
    // hide them behind a submenu the user would have to hunt for.
    it("writes core's flat split rows, on files only", async () => {
      openMenu();
      await treeView.revealPath(__filename);
      treeView.showFullMenu();
      const splits = (element) =>
        lumine.contextMenu
          .templateForElement(element)
          .filter((item) => item.label?.startsWith("Split"));

      const fileRow = treeView.elementForTreeEntry(treeView.selectedEntry());
      const fileLabels = labels(fileRow);
      assert.ok(!fileLabels.includes("Open in New Window"));
      assert.ok(!fileLabels.includes("Open in Detached Window"));
      assert.ok(!fileLabels.includes("Open in This Window"));
      assert.ok(
        !labels(treeView.elementForTreeEntry(treeView.roots[0])).includes(
          "Open in Detached Window",
        ),
      );
      assert.deepEqual(
        splits(fileRow).map((item) => item.label),
        ["Split Up", "Split Down", "Split Left", "Split Right"],
      );
      assert.equal(
        splits(fileRow).every((item) => item.submenu == null),
        true,
      );

      // A folder cannot be opened into a pane, so it is offered nothing.
      assert.deepEqual(splits(treeView.elementForTreeEntry(treeView.roots[0])), []);
    });

    // The commands read the whole selection, so the menu that only appears
    // for a whole selection has to offer them.
    it("offers both path items to a multiple selection", () => {
      openMenu();
      treeView.showMultiSelectMenu();
      const shown = labels(treeView.list);

      assert.ok(shown.includes("Copy Full Path"));
      assert.equal(shown.indexOf("Copy Project Path"), shown.indexOf("Copy Full Path") + 1);
      // Still the multi-select menu, not the single-entry one.
      assert.ok(!shown.includes("Rename"));
    });
  });

  describe("the context menu marker for a virtual selection", () => {
    it("marks the list only while every selected row is virtual", () => {
      treeView = new TreeView({});
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
      });

      treeView.selectEntry(section.entries[0]);
      treeView.showFullMenu();
      assert.ok(treeView.list.classList.contains("special-select"));

      treeView.selectEntry(treeView.roots[0]);
      treeView.showFullMenu();
      assert.ok(!treeView.list.classList.contains("special-select"));
    });
  });
});

describe("TreeView row model and sticky headers", () => {
  function item(name) {
    const entryPath = path.join("/root", name);
    return {
      name,
      path: entryPath,
      status: null,
      isPathEqual: (candidate) => candidate === entryPath,
      contains: () => false,
    };
  }

  function entry(treeView, name, kind, parent = null, options = {}) {
    const result = new TreeEntry(treeView, {
      item: item(name),
      kind,
      parent,
      ...options,
    });
    if (parent) parent.children.push(result);
    result.isExpanded = kind === "directory";
    return result;
  }

  function layout(treeView, roots, regularHeight = 24, rootHeight = 32) {
    const rows = [];
    const tops = [0];
    const append = (current, depth) => {
      current.depth = depth;
      current.index = rows.length;
      current.top = tops[tops.length - 1];
      current.height = current.projectRoot || current.specialRoot ? rootHeight : regularHeight;
      rows.push(current);
      tops.push(current.top + current.height);
      if (current.kind === "directory" && current.isExpanded && !current.restoringExpansion) {
        for (const child of current.children) append(child, depth + 1);
      }
      current.subtreeEndIndex = rows.length;
    };
    for (const root of roots) append(root, 0);
    treeView.visibleRows = rows;
    treeView.rowTops = tops;
  }

  function stickyHarness() {
    const treeView = Object.create(TreeView.prototype);
    treeView.element = document.createElement("div");
    treeView.stickyHeaderUpdateFrame = new AnimationFrame();
    treeView.stickyHeaderMode = "directories";
    treeView.stickyHeaderExitBehavior = "slide";
    treeView.scroller = document.createElement("div");
    // The sticky pipeline reads the cached scroll position, never the element,
    // so scrolling the harness means writing here.
    treeView.scrollPosition = { top: 0, left: 0 };
    treeView.list = document.createElement("ol");
    treeView.list.style.width = "300px";
    treeView.selectedEntries = new Set();
    return treeView;
  }

  it("updates row heights only when the metric probes change", (t) => {
    const treeView = stickyHarness();
    treeView.rowMetrics = { isConnected: true };
    treeView.regularRowHeight = 24;
    treeView.rootRowHeight = 32;
    treeView.regularRowMetricsProbe = {
      getBoundingClientRect: t.mock.fn(
        ((value) => () => {
          return value;
        })({ height: 24 }),
      ),
    };
    treeView.rootHeaderMetricsProbe = {
      getBoundingClientRect: t.mock.fn(
        ((value) => () => {
          return value;
        })({ height: 32 }),
      ),
    };

    assert.equal(treeView.measureRowHeights(), false);

    const mockResult2 = { height: 28 };
    treeView.regularRowMetricsProbe.getBoundingClientRect.mock.mockImplementation(
      () => mockResult2,
    );
    const mockResult3 = { height: 36 };
    treeView.rootHeaderMetricsProbe.getBoundingClientRect.mock.mockImplementation(
      () => mockResult3,
    );
    assert.equal(treeView.measureRowHeights(), true);
    assert.equal(treeView.regularRowHeight, 28);
    assert.equal(treeView.rootRowHeight, 36);
  });

  it("ends a nested guide column before the ancestor's next sibling", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    entry(treeView, "nested.js", "file", source);
    entry(treeView, "sibling.js", "file", root);
    layout(treeView, [root]);

    const views = treeView.visibleRows.map((row) => {
      const view = new TreeRowView(treeView, row.kind);
      view.bind(row);
      return view;
    });

    assert.deepEqual(
      views.map((view) => view.indentGuides.children.length),
      [0, 1, 2, 1],
    );
    for (const view of views) view.destroy();
  });

  it("pins directories only after scrolling past the root's original position", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    const components = entry(treeView, "components", "directory", source);
    entry(treeView, "button.js", "file", components);
    layout(treeView, [root]);

    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);

    treeView.scrollPosition.top = 1;
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["root", "source", "components"],
    );

    treeView.scrollPosition.top = 0;
    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);
  });

  it("unpins a directory exactly when its final descendant leaves its sticky slot", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const directory = entry(treeView, "source", "directory", root);
    entry(treeView, "last.js", "file", directory);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 47;
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["root", "source"],
    );

    treeView.scrollPosition.top = 48;
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["root"],
    );
  });

  it("unpins a nested header whole before it would start sliding under its parent", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderExitBehavior = "unpin";
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const directory = entry(treeView, "source", "directory", root);
    entry(treeView, "last.js", "file", directory);
    entry(treeView, "following.js", "file", root);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 23;
    const before = treeView.getStickyHeaderLayout();
    assert.deepEqual(
      before.rows.map(({ entry, top }) => [entry.name, top]),
      [
        ["root", 0],
        ["source", 32],
      ],
    );
    assert.equal(before.height, 56);

    treeView.scrollPosition.top = 24;
    assert.deepEqual(treeView.collectStickyHeaderEntries(), [root]);
    assert.equal(treeView.getStickyHeaderLayout().height, 32);
  });

  it("unpins ending project roots whole in both sticky header modes", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderExitBehavior = "unpin";
    const first = entry(treeView, "first", "directory", null, { projectRoot: true });
    entry(treeView, "last.js", "file", first);
    const second = entry(treeView, "second", "directory", null, { projectRoot: true });
    entry(treeView, "next.js", "file", second);
    layout(treeView, [first, second]);

    for (const mode of ["roots", "directories"]) {
      treeView.stickyHeaderMode = mode;
      treeView.scrollPosition.top = 0;
      assert.deepEqual(treeView.collectStickyHeaderEntries(), [], mode);
      treeView.scrollPosition.top = 23;
      assert.deepEqual(treeView.collectStickyHeaderEntries(), [first], mode);
      assert.ok(treeView.getStickyHeaderLayout().rows[0].top === 0);

      treeView.scrollPosition.top = 24;
      assert.deepEqual(treeView.collectStickyHeaderEntries(), [], mode);
      treeView.scrollPosition.top = second.top + 1;
      assert.deepEqual(treeView.collectStickyHeaderEntries(), [second], mode);
    }
  });

  it("refreshes the sticky boundary when switching exit behaviors and preserves the common prefix", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderEntries = [];
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const documents = entry(treeView, "documents", "directory", root);
    entry(treeView, "a.txt", "file", documents);
    entry(treeView, "b.txt", "file", documents);
    const sibling = entry(treeView, "next", "directory", root);
    entry(treeView, "main.js", "file", sibling);
    layout(treeView, [root]);
    treeView.scrollPosition.top = 60;

    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    const rootElement = treeView.stickyHeaderList.firstElementChild;
    assert.deepEqual(treeView.stickyHeaderEntries, [root, documents]);
    assert.equal(treeView.stickyHeaderList.style.height, "44px");
    assert.equal(treeView.stickyHeaderList.lastElementChild.style.top, "20px");

    treeView.stickyHeaderExitBehavior = "unpin";
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.deepEqual(treeView.stickyHeaderEntries, [root]);
    assert.equal(treeView.stickyHeaderList.style.height, "32px");
    assert.equal(treeView.stickyHeaderList.firstElementChild, rootElement);

    treeView.stickyHeaderExitBehavior = "slide";
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.deepEqual(treeView.stickyHeaderEntries, [root, documents]);
    assert.equal(treeView.stickyHeaderList.style.height, "44px");
    assert.equal(treeView.stickyHeaderList.firstElementChild, rootElement);
    treeView.clearStickyHeaderViews();
  });

  it("keeps expanded empty directories in the scrolling content in both directions", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const folder = entry(treeView, "bcdr", "directory", root);
    const assets = entry(treeView, "assets", "directory", folder);
    const report = entry(treeView, "report", "directory", folder);
    report.isExpanded = false;
    entry(treeView, "main.ipy", "file", folder);
    entry(treeView, "following.js", "file", root);
    layout(treeView, [root]);

    const offsets = Array.from({ length: treeView.rowTops.at(-1) }, (_, index) => index);
    for (const behavior of ["slide", "unpin"]) {
      treeView.stickyHeaderExitBehavior = behavior;
      for (const top of [...offsets, ...offsets.toReversed()]) {
        treeView.scrollPosition.top = top;
        const pinned = treeView.collectStickyHeaderEntries();
        assert.ok(!pinned.includes(assets), `${behavior}, scrollTop=${top}`);
        assert.ok(!pinned.includes(report), `${behavior}, scrollTop=${top}`);
      }
    }

    treeView.scrollPosition.top = 15;
    assert.deepEqual(treeView.collectStickyHeaderEntries(), [root, folder]);
  });

  it("does not pin roots without visible descendants", () => {
    const treeView = stickyHarness();
    const empty = entry(treeView, "empty", "directory", null, { projectRoot: true });
    const closed = entry(treeView, "closed", "directory", null, { projectRoot: true });
    entry(treeView, "hidden.js", "file", closed);
    closed.isExpanded = false;
    const restoring = entry(treeView, "restoring", "directory", null, { specialRoot: true });
    entry(treeView, "pending.js", "file", restoring);
    restoring.restoringExpansion = Promise.resolve();
    const following = entry(treeView, "following", "directory", null, { projectRoot: true });
    entry(treeView, "visible.js", "file", following);
    layout(treeView, [empty, closed, restoring, following]);

    for (const mode of ["roots", "directories"]) {
      treeView.stickyHeaderMode = mode;
      for (const root of [empty, closed, restoring]) {
        treeView.scrollPosition.top = root.top + 1;
        assert.deepEqual(treeView.collectStickyHeaderEntries(), [], mode);
      }
    }
  });

  it("removes a sticky directory after its last visible child disappears", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderEntries = [];
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const folder = entry(treeView, "bcdr", "directory", root);
    const assets = entry(treeView, "assets", "directory", folder);
    entry(treeView, "image.png", "file", assets);
    entry(treeView, "main.ipy", "file", folder);
    layout(treeView, [root]);
    treeView.scrollPosition.top = 15;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    const rootElement = treeView.stickyHeaderList.firstElementChild;
    assert.deepEqual(treeView.stickyHeaderEntries, [root, folder, assets]);

    assets.children = [];
    layout(treeView, [root]);
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());

    assert.deepEqual(treeView.stickyHeaderEntries, [root, folder]);
    assert.equal(treeView.stickyHeaderList.firstElementChild, rootElement);
    assert.equal(treeView.stickyHeaderList.style.height, "56px");
    assert.ok(assets.views.size === 0);

    entry(treeView, "restored.png", "file", assets);
    layout(treeView, [root]);
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.deepEqual(treeView.stickyHeaderEntries, [root, folder, assets]);

    assets.isExpanded = false;
    layout(treeView, [root]);
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.deepEqual(treeView.stickyHeaderEntries, [root, folder]);
    treeView.clearStickyHeaderViews();
  });

  it("pushes an ending sticky directory upward before its next sibling", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const directory = entry(treeView, "source", "directory", root);
    entry(treeView, "last.js", "file", directory);
    entry(treeView, "next-directory", "directory", root);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 25;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());

    assert.equal(treeView.stickyHeaderList.children.length, 2);
    assert.deepEqual(
      Array.from(
        treeView.stickyHeaderList.children,
        (row) => row.querySelectorAll(".tree-view-indent-guide").length,
      ),
      [0, 1],
    );
    assert.equal(treeView.stickyHeaderList.children[1].style.top, "31px");
    assert.equal(treeView.stickyHeaderList.children[0].style.zIndex, "2");
    assert.equal(treeView.stickyHeaderList.children[1].style.zIndex, "1");

    treeView.scrollPosition.top = 47;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.equal(treeView.stickyHeaderList.children[1].style.top, "9px");

    treeView.scrollPosition.top = 48;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.equal(treeView.stickyHeaderList.children.length, 1);
    treeView.clearStickyHeaderViews();
  });

  it("shrinks the sticky list with a departing header instead of covering the reveal", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const documents = entry(treeView, "documents", "directory", root);
    entry(treeView, "a.txt", "file", documents);
    entry(treeView, "b.txt", "file", documents);
    const sibling = entry(treeView, "bcdr", "directory", root);
    entry(treeView, "main.ipy", "file", sibling);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 60;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());

    assert.equal(treeView.stickyHeaderList.children.length, 2);
    assert.equal(treeView.stickyHeaderList.children[1].style.top, "20px");
    // The departing header's subtree ends 44px below the viewport top, so the
    // opaque list must end there too. At the summed 56px, a dead band below
    // the pushed header blankets the top of the sibling row sliding in — one
    // band per simultaneously departing header.
    assert.equal(treeView.stickyHeaderList.style.height, "44px");
    treeView.clearStickyHeaderViews();
  });

  it("uses the visible sticky boundary when keeping a following row in view", (t) => {
    const treeView = stickyHarness();
    treeView.scrollportHeight = 80;
    treeView.updateStickyHeaderOverlay = t.mock.fn();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const documents = entry(treeView, "documents", "directory", root);
    entry(treeView, "a.txt", "file", documents);
    entry(treeView, "b.txt", "file", documents);
    const sibling = entry(treeView, "bcdr", "directory", root);
    entry(treeView, "main.ipy", "file", sibling);
    layout(treeView, [root]);
    treeView.scrollPosition.top = 60;
    treeView.scroller.scrollTop = 60;

    treeView.scrollToEntry(sibling, false);

    assert.equal(treeView.scrollPosition.top, 60);
  });

  it("switches roots from logical row boundaries without reading layout geometry", () => {
    const treeView = stickyHarness();
    const first = entry(treeView, "first", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", first);
    const second = entry(treeView, "second", "directory", null, { projectRoot: true });
    entry(treeView, "two.js", "file", second);
    layout(treeView, [first, second]);

    treeView.scrollPosition.top = second.top;
    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);

    treeView.scrollPosition.top++;
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["second"],
    );
  });

  it("hides sticky rows at the top and when the whole tree fits in the viewport", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];
    treeView.contentWidth = 300;
    treeView.scrollportWidth = 300;

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", root);
    layout(treeView, [root]);

    treeView.scrollportHeight = 24;
    treeView.scrollPosition.top = 1;
    treeView.updateStickyHeaderOverlay();
    assert.deepEqual(treeView.stickyHeaderEntries, [root]);
    assert.equal(treeView.stickyHeaderLayer.hidden, false);

    treeView.scrollPosition.top = 0;
    treeView.updateStickyHeaderOverlay();
    assert.deepEqual(treeView.stickyHeaderEntries, []);
    assert.ok(treeView.stickyHeaderList.children.length === 0);
    assert.equal(treeView.stickyHeaderLayer.hidden, true);

    treeView.scrollPosition.top = 1;
    treeView.scrollportHeight = treeView.rowTops.at(-1);
    treeView.updateStickyHeaderOverlay();
    assert.deepEqual(treeView.stickyHeaderEntries, []);
    assert.ok(treeView.stickyHeaderList.children.length === 0);
    assert.equal(treeView.stickyHeaderLayer.hidden, true);
  });

  it("joins a selected sticky header to the selected list row below it", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];
    treeView.contentWidth = 300;
    treeView.scrollportWidth = 300;
    treeView.scrollportHeight = 40;

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    entry(treeView, "one.js", "file", source);
    const readme = entry(treeView, "readme.md", "file", root);
    layout(treeView, [root]);
    treeView.scrollPosition.top = 33;
    treeView.selectedEntries.add(source);
    treeView.selectedEntries.add(readme);

    treeView.updateStickyHeaderOverlay();
    assert.deepEqual(treeView.stickyHeaderEntries, [root, source]);
    assert.ok(treeView.stickyHeaderList.classList.contains("selection-continues-below"));

    treeView.selectedEntries.delete(readme);
    treeView.updateStickyHeaderOverlay();
    assert.ok(!treeView.stickyHeaderList.classList.contains("selection-continues-below"));
  });

  it("keeps the cached offset inside the range the scroller can reach", () => {
    const treeView = stickyHarness();
    const first = entry(treeView, "first", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", first);
    const second = entry(treeView, "second", "directory", null, { projectRoot: true });
    entry(treeView, "two.js", "file", second);
    layout(treeView, [first, second]);
    treeView.scrollportHeight = 24;

    // Paging down at the end asks for more than there is. The element stops
    // where it already was and reports no scroll, so an unclamped cache would
    // keep the overshoot and name a row the tree is nowhere near.
    treeView.setScrollTop(1000);

    assert.equal(treeView.scrollPosition.top, 88);
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["second"],
    );
  });

  it("reveals the last row and pages within the content area above a horizontal overlay", (t) => {
    const treeView = stickyHarness();
    treeView.stickyHeaderMode = "none";
    treeView.scrollportHeight = 80;
    treeView.scrollEndInset = 10;
    treeView.updateStickyHeaderOverlay = t.mock.fn();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    for (let index = 0; index < 10; index++) entry(treeView, `${index}.txt`, "file", root);
    layout(treeView, [root]);
    const last = treeView.visibleRows.at(-1);

    treeView.pageDown();
    assert.equal(treeView.scrollPosition.top, 70);
    treeView.pageUp();
    assert.ok(treeView.scrollPosition.top === 0);

    treeView.scrollToEntry(last, false);
    assert.equal(treeView.scrollPosition.top + 70, last.top + last.height);
    assert.equal(treeView.maxScrollTop(), treeView.rowTops.at(-1) + 10 - 80);
    treeView.setScrollTop(Infinity);
    assert.equal(treeView.scrollPosition.top, treeView.maxScrollTop());

    // Gutter geometry reports no extra inset: clientHeight already excludes
    // its native reservation, so the model must not reserve it twice.
    treeView.scrollportHeight = 70;
    treeView.scrollEndInset = 0;
    assert.equal(treeView.getContentViewportHeight(), 70);
    assert.equal(treeView.maxScrollTop(), treeView.rowTops.at(-1) - 70);

    // The scroll range still includes the whole physical inset when a tiny
    // scrollport is shorter than the rail itself.
    treeView.scrollportHeight = 5;
    treeView.scrollEndInset = 10;
    assert.ok(treeView.getContentViewportHeight() === 0);
    assert.equal(treeView.maxScrollTop(), treeView.rowTops.at(-1) + 5);
  });

  it("keeps sticky context when only the overlay end inset makes the last row scrollable", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", root);
    layout(treeView, [root]);
    treeView.scrollportHeight = 60;
    treeView.scrollEndInset = 10;
    treeView.scrollPosition.top = 1;

    assert.equal(treeView.maxScrollTop(), 6);
    assert.deepEqual(treeView.collectStickyHeaderEntries(), [root]);
    treeView.scrollEndInset = 0;
    assert.ok(treeView.maxScrollTop() === 0);
    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);
  });

  it("does not retain an anchor whose former position was underneath the horizontal overlay", (t) => {
    const treeView = stickyHarness();
    treeView.scrollportHeight = 80;
    treeView.scrollEndInset = 10;
    treeView.stickyHeaderMode = "none";
    treeView.regularRowHeight = 24;
    treeView.rootRowHeight = 32;
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    for (let index = 0; index < 10; index++) entry(treeView, `${index}.txt`, "file", root);
    layout(treeView, [root]);
    treeView.treeEntries = new Set(treeView.visibleRows);
    treeView.roots = [root];
    treeView.specialRoots = [];
    treeView.viewport = document.createElement("div");
    treeView.visibleChildren = (directory) => directory.children;
    treeView.reconcileFilteredSelection = t.mock.fn();
    treeView.renderVisibleRows = t.mock.fn();
    treeView.updateSelectionSnapshot = t.mock.fn();
    treeView.updateStickyHeaderOverlay = t.mock.fn();
    treeView.scrollPosition.top = root.height;
    const survivor = root.children[3];
    assert.equal(survivor.top - treeView.scrollPosition.top, 72);

    root.children.splice(0, 3);
    treeView.rebuildVisibleRows();

    assert.equal(treeView.scrollPosition.top, survivor.top);
    assert.equal(treeView.scrollPosition.top, 32);
  });

  it("takes the offset back from the scroller once the scrollport is real again", (t) => {
    const treeView = stickyHarness();
    const first = entry(treeView, "first", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", first);
    const second = entry(treeView, "second", "directory", null, { projectRoot: true });
    entry(treeView, "two.js", "file", second);
    layout(treeView, [first, second]);
    treeView.updateStickyHeaderOverlay = t.mock.fn();

    // What a dock hiding its item leaves behind: the scroll box was destroyed
    // and rebuilt at the top, and no scroll event announced it.
    treeView.scrollPosition = { top: second.top, left: 0 };
    let scrollportHeight = 0;
    Object.defineProperty(treeView.scroller, "clientHeight", {
      configurable: true,
      get: () => scrollportHeight,
    });
    treeView.refreshViewportMetrics();

    assert.equal(treeView.scrollPosition.top, second.top);

    scrollportHeight = 80;
    treeView.refreshViewportMetrics();

    assert.ok(treeView.scrollPosition.top === 0);
    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);
  });

  it("updates immediately on scroll instead of waiting for another animation frame", (t) => {
    const treeView = stickyHarness();
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.visibleRows = [];
    const render = t.mock.method(treeView, "renderStickyHeaderEntries", () => {});
    const request = t.mock.method(window, "requestAnimationFrame", () => 42);
    t.mock.method(window, "cancelAnimationFrame", () => {});

    treeView.scheduleStickyHeadersUpdate();
    treeView.scheduleStickyHeadersUpdate();
    assert.equal(request.mock.callCount(), 1);
    treeView.updateStickyHeadersOnScroll();

    assert.ok(
      window.cancelAnimationFrame.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [42]),
      ),
    );
    assert.equal(treeView.stickyHeaderUpdateFrame.pending, false);
    request.mock.calls.at(0).arguments[0]();
    assert.equal(render.mock.callCount(), 1);
  });

  it("clips sticky paint to the scrollport before the scrollbar", (t) => {
    const treeView = stickyHarness();
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.contentWidth = 300;
    treeView.scrollportWidth = 284;
    treeView.renderStickyHeaderEntries = t.mock.fn();
    treeView.collectStickyHeaderEntries = t.mock.fn(
      ((value) => () => {
        return value;
      })([]),
    );

    treeView.updateStickyHeaderOverlay();

    assert.equal(treeView.stickyHeaderList.style.left, "0px");
    assert.equal(treeView.stickyHeaderList.style.width, "300px");
    assert.equal(treeView.stickyHeaderList.style.clipPath, "inset(0px 16px 0px 0px)");

    treeView.contentWidth = 400;
    treeView.scrollPosition.left = 30;
    treeView.updateStickyHeaderOverlay();

    assert.equal(treeView.stickyHeaderList.style.left, "-30px");
    assert.equal(treeView.stickyHeaderList.style.width, "400px");
    assert.equal(treeView.stickyHeaderList.style.clipPath, "inset(0px 86px 0px 30px)");
  });

  it("renders sticky rows from the same logical entry without source-row handoffs", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    root.height = 32;
    root.depth = 0;

    treeView.renderStickyHeaderEntries([root]);
    const stickyElement = treeView.stickyHeaderList.firstElementChild;
    assert.equal(stickyElement.treeEntry, root);
    assert.equal(stickyElement.classList.contains("tree-view-sticky-header"), true);
    assert.equal(treeView.treeEntryForElement(stickyElement.firstElementChild), root);

    treeView.selectedEntries.add(root);
    root.item.status = "modified";
    treeView.renderStickyHeaderEntries([root]);
    assert.equal(treeView.stickyHeaderList.firstElementChild, stickyElement);
    assert.equal(stickyElement.classList.contains("selected"), true);
    assert.equal(stickyElement.classList.contains("status-modified"), true);

    treeView.renderStickyHeaderEntries([]);
    assert.equal(treeView.stickyHeaderLayer.hidden, true);
    assert.ok(root.views.size === 0);
  });

  it("refreshes a reused sticky row when the measured row grid changes", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    root.height = 32;
    root.depth = 0;

    treeView.renderStickyHeaderEntries([root]);
    const stickyElement = treeView.stickyHeaderList.firstElementChild;
    assert.equal(stickyElement.style.height, "32px");
    assert.equal(treeView.stickyHeaderList.style.height, "32px");

    // A stylesheet arriving after the sticky mounted re-measured the rows.
    // The copy is in the stable prefix, so it is reused, not recreated — it
    // must follow the new grid the way renderVisibleRows refreshes real rows.
    root.height = 24;
    treeView.renderStickyHeaderEntries([root]);

    assert.equal(treeView.stickyHeaderList.firstElementChild, stickyElement);
    assert.equal(stickyElement.style.height, "24px");
    assert.equal(treeView.stickyHeaderList.style.height, "24px");
    treeView.clearStickyHeaderViews();
  });

  it("keeps the stable sticky prefix mounted when a nested directory joins the stack", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    root.height = 32;
    source.height = 24;

    treeView.renderStickyHeaderEntries([root]);
    const rootElement = treeView.stickyHeaderList.firstElementChild;
    treeView.renderStickyHeaderEntries([root, source]);

    assert.equal(treeView.stickyHeaderList.firstElementChild, rootElement);
    assert.equal(treeView.stickyHeaderList.lastElementChild.treeEntry, source);
    treeView.clearStickyHeaderViews();
  });

  it("keeps every visible row mounted while scrolling", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderMode = "none";
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];
    treeView.rowViews = new Map();
    treeView.specialRoots = [];
    treeView.contentWidth = 0;
    treeView.regularRowHeight = 24;
    treeView.list = document.createElement("ol");
    Object.defineProperty(treeView.scroller, "clientWidth", { value: 300 });

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    for (let index = 0; index < 100; index++) {
      entry(treeView, `file-${index}.js`, "file", root);
    }
    layout(treeView, [root]);

    treeView.renderVisibleRows();
    const initialElements = new Map(
      Array.from(treeView.rowViews, ([row, view]) => [row, view.element]),
    );
    assert.equal(treeView.rowViews.size, treeView.visibleRows.length);

    treeView.scrollPosition.top = 12000;
    treeView.updateStickyHeaderOverlay();
    assert.equal(treeView.rowViews.size, treeView.visibleRows.length);
    for (const [row, element] of initialElements) {
      assert.equal(treeView.rowViews.get(row).element, element);
    }
    treeView.destroyRowViews();
  });

  it("leaves unchanged row layout styles untouched and applies changed heights and depths", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderMode = "none";
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderEntries = [];
    treeView.rowViews = new Map();
    treeView.specialRoots = [];
    treeView.contentWidth = 0;
    treeView.regularRowHeight = 24;
    treeView.list = document.createElement("ol");
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const child = entry(treeView, "file.js", "file", root);
    layout(treeView, [root]);
    treeView.renderVisibleRows();
    const observer = new MutationObserver(() => {});
    observer.observe(treeView.list, { attributes: true, subtree: true });
    try {
      treeView.renderVisibleRows();
      assert.deepEqual(observer.takeRecords(), []);
      const element = treeView.rowViews.get(child).element;
      element.style.height = "99px";
      element.style.setProperty("--tree-view-depth", "99");
      treeView.renderVisibleRows();
      assert.equal(element.style.height, `${child.height}px`);
      assert.equal(element.style.getPropertyValue("--tree-view-depth"), `${child.depth}`);
      child.height = 28;
      child.depth = 2;
      treeView.renderVisibleRows();
      assert.equal(element.style.height, "28px");
      assert.equal(element.style.getPropertyValue("--tree-view-depth"), "2");
    } finally {
      observer.disconnect();
      treeView.destroyRowViews();
    }
  });

  it("keeps the package-owned state and clears the overlay when disabled", (t) => {
    const treeView = stickyHarness();
    t.mock.method(treeView, "renderStickyHeaderEntries", () => {});
    treeView.setStickyHeaderMode("directories");
    assert.equal(treeView.element.classList.contains("sticky-headers"), true);
    assert.equal(treeView.stickyHeaderUpdateFrame.pending, true);

    treeView.setStickyHeaderMode("roots");
    assert.equal(treeView.element.classList.contains("sticky-headers"), true);

    treeView.setStickyHeaderMode("none");
    assert.equal(treeView.stickyHeaderUpdateFrame.pending, false);
    assert.equal(treeView.element.classList.contains("sticky-headers"), false);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.renderStickyHeaderEntries.mock.calls,
        [[]],
      ),
    );
  });

  it("pins only the project root in the roots mode", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    entry(treeView, "button.js", "file", source);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 1;
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["root", "source"],
    );

    treeView.stickyHeaderMode = "roots";
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["root"],
    );

    treeView.stickyHeaderMode = "none";
    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);
  });

  it("switches between guide and classic appearances without rebuilding rows", () => {
    const treeView = { element: document.createElement("div") };

    TreeView.prototype.setTreeAppearance.call(treeView, "classic");
    assert.equal(treeView.element.classList.contains("tree-view-classic"), true);

    TreeView.prototype.setTreeAppearance.call(treeView, "guides");
    assert.equal(treeView.element.classList.contains("tree-view-classic"), false);
  });

  it("keeps scrolling and sticky paint in separate surfaces", () => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../..", "styles", "main.css"),
    );
    const tree = document.createElement("div");
    tree.classList.add("tree-view");
    tree.tabIndex = -1;
    tree.style.cssText = `
      --tree-view-background-color: rgb(242, 242, 242);
      --tree-view-sticky-background: rgb(242, 242, 242);
      --background-color-selected: rgb(220, 225, 235);
      --tree-view-selection-background-color: rgb(90, 138, 233);
      --ui-row-height: 24px;
      --ui-tab-height: 32px;
      --ui-unit: 12px;
      --ui-spacing: 8px;
      --ui-icon-spacing: 5px;
      --ui-disclosure-size: 12px;
      --base-border-color: rgb(180, 180, 180);
      --text-color-faded: rgb(100, 100, 100);
      --tree-view-row-inset: 4px;
      --tree-view-row-border-radius: 6px;
    `;

    const indentGuides = (depth) => {
      const guides = document.createElement("span");
      guides.classList.add("tree-view-indent-guides");
      for (let index = 0; index < depth; index++) {
        const guide = document.createElement("span");
        guide.classList.add("tree-view-indent-guide");
        guides.appendChild(guide);
      }
      return guides;
    };

    const disclosure = (depth, root = false) => {
      const element = document.createElement("span");
      element.classList.add("tree-view-disclosure");
      element.style.setProperty("--tree-view-disclosure-depth", Math.max(depth - 1, 0));
      if (root) element.classList.add("tree-view-root-disclosure");
      return element;
    };

    const viewport = document.createElement("div");
    viewport.classList.add("tree-view-viewport");
    const scroller = document.createElement("div");
    scroller.classList.add("tree-view-scroller");
    const list = document.createElement("ol");
    list.classList.add("tree-view-root", "list-tree");
    const file = document.createElement("li");
    file.classList.add("file", "entry", "list-item", "tree-view-row", "selected");
    file.style.setProperty("--tree-view-depth", "1");
    const fileGuides = indentGuides(1);
    const fileName = document.createElement("span");
    fileName.classList.add("name");
    fileName.textContent = "styles.css";
    file.append(fileGuides, fileName);

    const directory = document.createElement("li");
    directory.classList.add("directory", "entry", "list-nested-item", "tree-view-row", "expanded");
    directory.style.setProperty("--tree-view-depth", "1");
    const directoryGuides = indentGuides(1);
    const directoryDisclosure = disclosure(1);
    const directoryRow = document.createElement("div");
    directoryRow.classList.add("header", "list-item");
    const directoryName = document.createElement("span");
    directoryName.classList.add("name");
    directoryName.textContent = "Source";
    directoryRow.append(directoryName);
    directory.append(directoryGuides, directoryDisclosure, directoryRow);

    const root = document.createElement("li");
    root.classList.add(
      "directory",
      "entry",
      "list-nested-item",
      "tree-view-row",
      "project-root",
      "expanded",
      "selected",
    );
    root.style.setProperty("--tree-view-depth", "0");
    const rootGuides = indentGuides(0);
    const rootDisclosure = disclosure(0, true);
    const rootHeader = document.createElement("div");
    rootHeader.classList.add("header", "list-item", "project-root-header");
    const rootName = document.createElement("span");
    rootName.classList.add("name");
    rootName.textContent = "project";
    rootHeader.append(rootName);
    root.append(rootGuides, rootDisclosure, rootHeader);

    list.append(root, file, directory);
    scroller.appendChild(list);

    const stickyLayer = document.createElement("div");
    stickyLayer.classList.add("tree-view-sticky-header-layer");
    const stickyList = document.createElement("ol");
    stickyList.classList.add("tree-view-sticky-header-list", "list-tree");
    stickyList.style.height = "24px";
    const stickyRootEntry = document.createElement("li");
    stickyRootEntry.classList.add(
      "tree-view-sticky-header",
      "directory",
      "list-nested-item",
      "expanded",
    );
    stickyRootEntry.style.setProperty("--tree-view-depth", "0");
    const stickyRootGuides = indentGuides(0);
    const stickyRootDisclosure = disclosure(0, true);
    const stickyRootRow = document.createElement("div");
    stickyRootRow.classList.add("tree-view-sticky-header-row", "header", "list-item");
    const stickyRootName = document.createElement("span");
    stickyRootName.classList.add("name");
    stickyRootName.textContent = "project";
    stickyRootRow.append(stickyRootName);
    stickyRootEntry.append(stickyRootGuides, stickyRootDisclosure, stickyRootRow);
    const stickyEntry = document.createElement("li");
    stickyEntry.classList.add(
      "tree-view-sticky-header",
      "directory",
      "list-nested-item",
      "selected",
    );
    stickyEntry.style.setProperty("--tree-view-depth", "1");
    const stickyGuides = indentGuides(1);
    const stickyDisclosure = disclosure(1);
    const stickyRow = document.createElement("div");
    stickyRow.classList.add("tree-view-sticky-header-row", "header", "list-item");
    const stickyName = document.createElement("span");
    stickyName.classList.add("name");
    stickyName.textContent = "Source";
    stickyRow.append(stickyName);
    stickyEntry.append(stickyGuides, stickyDisclosure, stickyRow);
    stickyList.append(stickyRootEntry, stickyEntry);
    stickyLayer.appendChild(stickyList);
    viewport.append(scroller, stickyLayer);
    tree.appendChild(viewport);
    globalThis.attachToDOM(tree);

    try {
      assert.equal(getComputedStyle(tree).overflow, "hidden");
      assert.equal(getComputedStyle(scroller).overflow, "auto");
      assert.equal(getComputedStyle(file).marginLeft, "0px");
      assert.equal(getComputedStyle(fileName).position, "relative");
      assert.equal(getComputedStyle(file, "::before").backgroundColor, "rgb(220, 225, 235)");
      assert.equal(getComputedStyle(stickyLayer).position, "absolute");
      assert.equal(getComputedStyle(stickyLayer).height, "0px");
      assert.equal(getComputedStyle(stickyList).overflow, "hidden");
      assert.equal(getComputedStyle(stickyList).contain, "paint");
      assert.equal(getComputedStyle(stickyList).transform, "none");
      assert.equal(getComputedStyle(stickyList).backgroundColor, "rgb(242, 242, 242)");
      assert.equal(getComputedStyle(stickyList).borderBottomWidth, "1px");
      assert.ok(getComputedStyle(stickyList).backgroundImage.includes("rgb(180, 180, 180)"));
      assert.equal(getComputedStyle(stickyList).backgroundSize, "calc(100% - 8px) 1px");
      assert.equal(stickyList.getBoundingClientRect().height, 24);
      assert.equal(getComputedStyle(stickyRow).backgroundColor, "rgb(220, 225, 235)");
      assert.equal(getComputedStyle(stickyGuides).display, "flex");
      const directoryRowStyle = getComputedStyle(directoryRow);
      const directoryDisclosureLeft = directoryDisclosure.getBoundingClientRect().left;
      const stickyDisclosureLeft = stickyDisclosure.getBoundingClientRect().left;
      // The indent lives on the row `li` as padding, not on the header — the
      // header itself starts at the li's content edge.
      assert.equal(getComputedStyle(directory).paddingLeft, "43px");
      assert.equal(directoryRowStyle.marginLeft, "0px");
      assert.equal(getComputedStyle(rootHeader).paddingLeft, "0px");
      assert.equal(getComputedStyle(rootDisclosure).left, "5px");
      assert.equal(
        stickyRootName.getBoundingClientRect().left,
        rootName.getBoundingClientRect().left,
      );
      assert.equal(stickyDisclosureLeft, directoryDisclosureLeft);
      assert.equal(
        stickyName.getBoundingClientRect().left,
        directoryName.getBoundingClientRect().left,
      );
      assert.ok(rootGuides.children.length === 0);
      assert.equal(directoryGuides.children.length, 1);
      assert.equal(stickyGuides.children.length, 1);
      assert.equal(getComputedStyle(directoryGuides).left, "26px");
      assert.equal(getComputedStyle(directoryGuides.firstElementChild).width, "21px");
      assert.equal(getComputedStyle(directoryGuides.firstElementChild).borderLeftWidth, "0px");
      assert.notEqual(getComputedStyle(directoryGuides.firstElementChild).backgroundImage, "none");
      assert.equal(getComputedStyle(stickyGuides.firstElementChild).borderLeftWidth, "0px");
      assert.notEqual(getComputedStyle(stickyGuides.firstElementChild).backgroundImage, "none");
      assert.equal(
        fileName.getBoundingClientRect().left,
        directoryName.getBoundingClientRect().left,
      );
      assert.equal(
        directoryName.getBoundingClientRect().left - rootName.getBoundingClientRect().left,
        21,
      );
      assert.equal(getComputedStyle(directoryDisclosure, "::after").content, '""');
      assert.equal(getComputedStyle(directoryDisclosure, "::before").height, "1px");
      assert.equal(
        getComputedStyle(directoryDisclosure, "::before").backgroundColor,
        "rgb(100, 100, 100)",
      );
      assert.equal(
        getComputedStyle(fileGuides.firstElementChild).borderLeftColor,
        "rgb(100, 100, 100)",
      );
      assert.equal(getComputedStyle(fileGuides).zIndex, "1");
      directory.classList.replace("expanded", "collapsed");
      assert.equal(getComputedStyle(directoryGuides.firstElementChild).borderLeftWidth, "0px");
      assert.notEqual(getComputedStyle(directoryGuides.firstElementChild).backgroundImage, "none");
      assert.equal(getComputedStyle(directoryDisclosure, "::after").content, "none");
      assert.equal(getComputedStyle(directoryDisclosure, "::before").height, "8px");
      assert.notEqual(getComputedStyle(directoryDisclosure, "::before").clipPath, "none");
      const expandedRootContent = getComputedStyle(rootDisclosure, "::before").content;
      assert.ok(
        getComputedStyle(rootDisclosure, "::before").fontFamily.includes("Octicons Regular"),
      );
      root.classList.replace("expanded", "collapsed");
      assert.notEqual(getComputedStyle(rootDisclosure, "::before").content, expandedRootContent);

      tree.classList.add("tree-view-classic");
      assert.equal(getComputedStyle(directory).paddingLeft, "39px");
      assert.equal(getComputedStyle(directoryGuides).display, "none");
      assert.equal(getComputedStyle(fileGuides).display, "none");
      assert.equal(getComputedStyle(directoryDisclosure).left, "22px");
      assert.ok(
        getComputedStyle(directoryDisclosure, "::before").fontFamily.includes("Octicons Regular"),
      );
      assert.equal(
        getComputedStyle(directoryDisclosure, "::before").content,
        getComputedStyle(rootDisclosure, "::before").content,
      );
      assert.equal(getComputedStyle(directoryDisclosure, "::before").clipPath, "none");
      assert.equal(
        stickyRootName.getBoundingClientRect().left,
        rootName.getBoundingClientRect().left,
      );
      assert.equal(
        stickyName.getBoundingClientRect().left,
        directoryName.getBoundingClientRect().left,
      );
      assert.equal(
        directoryName.getBoundingClientRect().left - rootName.getBoundingClientRect().left,
        17,
      );
      const collapsedClassicContent = getComputedStyle(directoryDisclosure, "::before").content;
      directory.classList.replace("collapsed", "expanded");
      assert.notEqual(
        getComputedStyle(directoryDisclosure, "::before").content,
        collapsedClassicContent,
      );
      assert.equal(getComputedStyle(directoryDisclosure, "::after").content, "none");
      // The root header takes its height from --tree-view-root-header-height
      // (tab height here), not from the generic list line-height — the rule
      // reading the variable loses that fight without the :not(.project-root)
      // exclusion, and the variable is silently dead.
      assert.equal(getComputedStyle(rootHeader).lineHeight, "32px");
      assert.equal(rootHeader.getBoundingClientRect().height, 32);
      assert.equal(getComputedStyle(directoryRow).lineHeight, "24px");
      // The selection layer is as tall as the row it paints, whichever height
      // that row happens to be, because it takes it from the row rather than
      // restating it from a variable. The rule that named --ui-row-height used
      // to win the tie against the one naming --tree-view-root-header-height,
      // leaving a selected root's highlight 8px short of its own row.
      assert.equal(getComputedStyle(root, "::before").height, "32px");
      assert.equal(root.getBoundingClientRect().height, 32);
      assert.equal(getComputedStyle(file, "::before").height, "24px");
      assert.equal(file.getBoundingClientRect().height, 24);
      assert.equal(
        stickyName.getBoundingClientRect().top - stickyEntry.getBoundingClientRect().top,
        directoryName.getBoundingClientRect().top - directory.getBoundingClientRect().top,
      );
      assert.equal(
        stickyRow.getBoundingClientRect().height,
        directoryRow.getBoundingClientRect().height,
      );

      tree.focus();
      assert.equal(getComputedStyle(stickyRow).backgroundColor, "rgb(90, 138, 233)");
      assert.equal(
        getComputedStyle(fileGuides.firstElementChild).borderLeftColor,
        "rgb(100, 100, 100)",
      );
    } finally {
      stylesheet.dispose();
    }
  });

  it("joins adjacent rounded selections into continuous areas", () => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../..", "styles", "main.css"),
    );
    const tree = document.createElement("div");
    tree.classList.add("tree-view");
    tree.style.cssText = `
      --tree-view-row-border-radius: 6px;
      --tree-view-row-inset: 4px;
      --ui-row-height: 24px;
    `;
    const list = document.createElement("ol");
    list.classList.add("tree-view-root", "list-tree");

    const row = (...classNames) => {
      const element = document.createElement("li");
      element.classList.add("entry", "tree-view-row", ...classNames);
      return element;
    };
    const first = row("selected");
    const middle = row("selected");
    const last = row("selected");
    const isolated = row("selected");
    const dragTarget = row("selected", "drag-over");
    const afterDragTarget = row("selected");
    list.append(first, middle, last, row(), isolated, row(), dragTarget, afterDragTarget);

    const stickyList = document.createElement("ol");
    stickyList.classList.add("tree-view-sticky-header-list", "list-tree");
    const sticky = () => {
      const entry = document.createElement("li");
      entry.classList.add("entry", "tree-view-sticky-header", "selected");
      const header = document.createElement("div");
      header.classList.add("tree-view-sticky-header-row");
      entry.appendChild(header);
      return { entry, header };
    };
    const firstSticky = sticky();
    const lastSticky = sticky();
    stickyList.append(firstSticky.entry, lastSticky.entry);
    tree.append(list, stickyList);
    globalThis.attachToDOM(tree);

    try {
      const selectionStyle = (entry) => getComputedStyle(entry, "::before");

      assert.equal(selectionStyle(first).borderTopLeftRadius, "6px");
      assert.equal(selectionStyle(first).borderBottomLeftRadius, "0px");
      assert.equal(selectionStyle(middle).borderTopLeftRadius, "0px");
      assert.equal(selectionStyle(middle).borderBottomLeftRadius, "0px");
      assert.equal(selectionStyle(last).borderTopLeftRadius, "0px");
      assert.equal(selectionStyle(last).borderBottomLeftRadius, "6px");
      assert.equal(selectionStyle(isolated).borderRadius, "6px");
      assert.equal(selectionStyle(dragTarget).borderRadius, "6px");
      assert.equal(selectionStyle(afterDragTarget).borderRadius, "6px");

      assert.equal(getComputedStyle(firstSticky.header).borderTopLeftRadius, "6px");
      assert.equal(getComputedStyle(firstSticky.header).borderBottomLeftRadius, "0px");
      assert.equal(getComputedStyle(lastSticky.header).borderTopLeftRadius, "0px");
      assert.equal(getComputedStyle(lastSticky.header).borderBottomLeftRadius, "6px");

      stickyList.classList.add("selection-continues-below");
      assert.equal(getComputedStyle(lastSticky.header).borderBottomLeftRadius, "0px");
      assert.equal(getComputedStyle(stickyList).borderBottomWidth, "1px");
    } finally {
      tree.remove();
      stylesheet.dispose();
    }
  });

  // The list sizes itself, rather than script writing back the widest row it
  // measured: a row is `min-width: 100%` of the list, so a measured maximum
  // fed back into the list width can only ever grow.
  it("follows a long row's width back down when the row goes away", () => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../..", "styles", "main.css"),
    );
    const tree = document.createElement("div");
    tree.classList.add("tree-view");
    tree.style.cssText = `
      width: 200px;
      height: 300px;
      --ui-row-height: 24px;
      --ui-unit: 12px;
      --ui-spacing: 8px;
      --ui-icon-spacing: 5px;
      --ui-disclosure-size: 12px;
    `;

    const viewport = document.createElement("div");
    viewport.classList.add("tree-view-viewport");
    const scroller = document.createElement("div");
    scroller.classList.add("tree-view-scroller");
    const list = document.createElement("ol");
    list.classList.add("tree-view-root", "list-tree");

    function row(name) {
      const element = document.createElement("li");
      element.classList.add("file", "entry", "list-item", "tree-view-row");
      element.style.setProperty("--tree-view-depth", "0");
      const label = document.createElement("span");
      label.classList.add("name");
      label.textContent = name;
      element.appendChild(label);
      return element;
    }

    // A root section is its own list nested in the tree, and it no longer gets
    // a width written onto it either.
    const section = document.createElement("ol");
    section.classList.add("recent", "tree-view-special", "list-tree");
    const sectionRow = row("b.js");
    section.appendChild(sectionRow);

    const short = row("a.js");
    const long = row(`${"long-".repeat(20)}name.js`);
    list.append(section, short, long);
    scroller.appendChild(list);
    viewport.appendChild(scroller);
    tree.appendChild(viewport);
    globalThis.attachToDOM(tree);

    try {
      const available = scroller.clientWidth;
      const overflowing = list.getBoundingClientRect().width;
      assert.ok(overflowing > available);
      // Short rows still stretch across the whole scrollable width, so hover
      // and selection do not stop at the end of the name.
      assert.equal(short.getBoundingClientRect().width, overflowing);
      assert.equal(section.getBoundingClientRect().width, overflowing);
      assert.equal(sectionRow.getBoundingClientRect().width, overflowing);

      long.remove();

      assert.equal(list.getBoundingClientRect().width, available);
      assert.equal(short.getBoundingClientRect().width, available);
      assert.equal(sectionRow.getBoundingClientRect().width, available);
    } finally {
      stylesheet.dispose();
    }
  });
});

describe("TreeView shift-arrow selection", () => {
  // The rows a range has to cope with: two children inside a folder, and a
  // sibling of that folder for the range to cross into.
  function tree() {
    const treeView = Object.create(TreeView.prototype);
    treeView.stickyHeaderMode = "none";
    treeView.selectedEntries = new Set();
    treeView.lastFocusedEntry = null;
    treeView.list = document.createElement("ol");
    treeView.scroller = document.createElement("div");
    treeView.scroller.appendChild(treeView.list);
    treeView.stickyHeaderList = document.createElement("ol");
    // Scrolling needs a measured scroller; every assertion here is about which
    // rows the selection ends up holding.
    treeView.scrollToEntry = () => {};

    const row = (name, kind, parent) => {
      const entryPath = path.join("/root", name);
      const result = new TreeEntry(treeView, {
        item: {
          name,
          path: entryPath,
          status: null,
          isPathEqual: (candidate) => candidate === entryPath,
          contains: () => false,
        },
        kind,
        parent,
        projectRoot: parent == null,
      });
      result.isExpanded = kind === "directory";
      if (parent) parent.children.push(result);
      return result;
    };

    const root = row("root", "directory", null);
    const source = row("source", "directory", root);
    const rows = [root, source, row("a.js", "file", source), row("b.js", "file", source)];
    rows.push(row("readme.md", "file", root));
    rows.forEach((entry, index) => {
      entry.index = index;
      entry.top = index * 24;
      entry.height = 24;
    });
    treeView.visibleRows = rows;
    treeView.roots = [root];
    return treeView;
  }

  const selected = (treeView) => treeView.getSelectedEntries().map((row) => row.name);

  it("grows the range from the row the last plain move landed on", (t) => {
    const treeView = tree();
    const reveal = t.mock.method(lumine.scrollbars, "reveal");
    const source = treeView.visibleRows[1];
    treeView.selectEntry(source);

    treeView.extendSelection(1);
    assert.deepEqual(selected(treeView), ["source", "a.js"]);
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[treeView.scroller]],
    );
    treeView.extendSelection(1);
    assert.deepEqual(selected(treeView), ["source", "a.js", "b.js"]);
    assert.equal(treeView.lastFocusedEntry, source);
  });

  it("shrinks the range when the direction reverses", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[1]);
    treeView.extendSelection(1);
    treeView.extendSelection(1);

    treeView.extendSelection(-1);
    assert.deepEqual(selected(treeView), ["source", "a.js"]);
    treeView.extendSelection(-1);
    assert.deepEqual(selected(treeView), ["source"]);

    // Past the anchor the range opens up on the other side rather than
    // stopping there.
    treeView.extendSelection(-1);
    assert.deepEqual(selected(treeView), ["root", "source"]);
  });

  it("crosses a folder boundary the way the rows look on screen", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[3]);

    treeView.extendSelection(1);

    assert.deepEqual(selected(treeView), ["b.js", "readme.md"]);
  });

  it("keeps the range as it is at the end of the tree", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[3]);
    treeView.extendSelection(1);

    treeView.extendSelection(1);

    assert.deepEqual(selected(treeView), ["b.js", "readme.md"]);
  });

  it("starts a fresh range after a plain move", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[1]);
    treeView.extendSelection(1);

    treeView.moveDown();
    assert.deepEqual(selected(treeView), ["b.js"]);

    treeView.extendSelection(-1);
    assert.deepEqual(selected(treeView), ["a.js", "b.js"]);
  });

  it("switches the context menu to its multi-select form and back", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[1]);

    treeView.extendSelection(1);
    assert.ok(treeView.list.classList.contains("multi-select"));

    treeView.extendSelection(-1);
    assert.ok(treeView.list.classList.contains("full-menu"));
  });

  it("sweeps from a project root into the rows under it", () => {
    const treeView = tree();
    const [root, source] = treeView.visibleRows;
    // A root has no parent and its children do: the range used to be refused
    // outright, so shift-clicking down from a root selected nothing at all.
    treeView.selectEntry(root);

    treeView.selectContinuousEntries(source);

    assert.deepEqual(selected(treeView), ["root", "source"]);
    assert.equal(treeView.lastFocusedEntry, root);
  });

  it("sweeps back up to the root from a row inside a folder", () => {
    const treeView = tree();
    const [root, , aJs] = treeView.visibleRows;
    treeView.selectEntry(aJs);

    treeView.selectContinuousEntries(root);

    assert.deepEqual(selected(treeView), ["root", "source", "a.js"]);
    assert.equal(treeView.lastFocusedEntry, aJs);
  });

  it("keeps the rest of the selection when the sweep is additive", () => {
    const treeView = tree();
    const rows = treeView.visibleRows;
    treeView.selectEntry(rows.at(-1));
    treeView.selectEntry(rows[1]);
    treeView.selectedEntries.add(rows.at(-1));

    treeView.selectContinuousEntries(rows[0], false);

    assert.deepEqual(selected(treeView), ["root", "source", "readme.md"]);
  });
});

describe("TreeView revealing created paths", () => {
  let originalProjectPaths;
  let projectPath;
  let treeView;

  beforeEach((t) => {
    originalProjectPaths = lumine.project.getPaths();
    // Realpath it: macOS hands out a symlinked tmpdir and the project reports
    // roots resolved.
    projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-add-")));
    lumine.project.setPaths([projectPath]);
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const openResult2 = Promise.resolve();
    t.mock.method(lumine.workspace, "open", () => openResult2);
    treeView = new TreeView({});
  });

  afterEach(async () => {
    await treeView?.destroy();
    lumine.project.setPaths(originalProjectPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  // The dialog is attached to the workspace rather than handed back, so reach
  // it the way a keystroke does: through the element and the command.
  function confirmAddDialog(name, command) {
    treeView.add(true);
    const editor = document.querySelector(".tree-view-dialog lumine-text-editor").getModel();
    editor.setText(name);
    lumine.commands.dispatch(editor.element, command);
    return path.join(projectPath, name);
  }

  it("reveals the new file in the tree and leaves it closed", async () => {
    const createdEvent = new Promise((resolve) => treeView.onFileCreated(resolve));
    const createdPath = confirmAddDialog("created.txt", "tree-view:confirm");
    await createdEvent;

    assert.equal(fs.existsSync(createdPath), true);
    assert.ok(
      !lumine.workspace.open.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [createdPath]),
      ),
    );
    assert.deepEqual(treeView.selectedPaths(), [createdPath]);
  });

  it("expands a collapsed destination to reveal a nested new file", async () => {
    const directoryPath = path.join(projectPath, "nested");
    fs.mkdirSync(directoryPath);
    const createdEvent = new Promise((resolve) => treeView.onFileCreated(resolve));
    const createdPath = confirmAddDialog(path.join("nested", "created.txt"), "tree-view:confirm");
    await createdEvent;

    assert.equal(treeView.treeEntryForPath(directoryPath).isExpanded, true);
    assert.deepEqual(treeView.selectedPaths(), [createdPath]);
  });

  it("reveals and opens the new file when the confirm is the open variant", async () => {
    const createdEvent = new Promise((resolve) => treeView.onFileCreated(resolve));
    const createdPath = confirmAddDialog("opened.txt", "tree-view:confirm-and-open");
    await createdEvent;

    assert.equal(fs.existsSync(createdPath), true);
    assert.deepEqual(treeView.selectedPaths(), [createdPath]);
    assert.ok(
      lumine.workspace.open.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [createdPath]),
      ),
    );
  });

  for (const method of ["moveSelectedEntry", "copySelectedEntry"]) {
    it(`${method} keeps a tree command on its selected file after focus leaves`, async (t) => {
      const sourcePath = path.join(projectPath, "source.txt");
      fs.writeFileSync(sourcePath, "content");
      treeView.treeEntryForPath(sourcePath).reload();
      await treeView.revealPath(sourcePath);
      t.mock.method(treeView, "hasFocus", () => false);
      const getActivePathResult = path.join(projectPath, "unrelated.txt");
      t.mock.method(treeView, "getActivePath", () => getActivePathResult);
      let dialog;
      t.mock.method(treeView, "observeOperationDialog", (value) => {
        dialog = value;
        return true;
      });

      treeView[method]({ target: treeView.element });

      assert.equal(dialog.initialPath, sourcePath);
      dialog.cancel();
    });
  }

  it("renames the clicked tab's file even while the tree retains focus", (t) => {
    const sourcePath = path.join(projectPath, "tab.txt");
    fs.writeFileSync(sourcePath, "content");
    const tab = document.createElement("li");
    tab.className = "tab";
    tab.item = { getPath: () => sourcePath };
    t.mock.method(treeView, "hasFocus", () => true);

    const dialog = treeView.moveSelectedEntry({
      target: tab,
      context: { documentItem: { getPath: () => path.join(projectPath, "unrelated.txt") } },
    });

    assert.equal(dialog.initialPath, sourcePath);
    dialog.cancel();
  });

  it("does not reveal a file duplicated through the copy dialog", async (t) => {
    const sourcePath = path.join(projectPath, "source.txt");
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    t.mock.method(treeView, "hasFocus", () => true);
    t.mock.method(treeView, "revealPath");
    const copiedEvent = new Promise((resolve) => treeView.onEntryCopied(resolve));

    treeView.copySelectedEntry();
    const editor = document.querySelector(".tree-view-dialog lumine-text-editor").getModel();
    editor.setText("copied.txt");
    lumine.commands.dispatch(editor.element, "tree-view:confirm");
    await copiedEvent;

    const copiedPath = path.join(projectPath, "copied.txt");
    assert.equal(fs.existsSync(copiedPath), true);
    assert.equal(treeView.revealPath.mock.callCount(), 0);
  });

  it("does not reveal a file renamed through the move dialog", async (t) => {
    const sourcePath = path.join(projectPath, "source.txt");
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    t.mock.method(treeView, "revealPath");
    t.mock.method(treeView, "hasFocus", () => true);

    const dialog = treeView.moveSelectedEntry();
    dialog.miniEditor.setText("moved.txt");
    await dialog.confirm();

    const movedPath = path.join(projectPath, "moved.txt");
    assert.equal(fs.existsSync(sourcePath), false);
    assert.equal(fs.existsSync(movedPath), true);
    assert.equal(treeView.revealPath.mock.callCount(), 0);
  });

  for (const [command, updateReferences] of [
    ["core:confirm", false],
    ["tree-view:confirm-and-open", false],
    ["tree-view:confirm-and-update-references", true],
  ]) {
    it(`passes the reference-update choice to rename guards (${command})`, async (t) => {
      const sourcePath = path.join(projectPath, "source.py");
      const movedPath = path.join(projectPath, "source.ipy");
      fs.writeFileSync(sourcePath, "content");
      treeView.treeEntryForPath(sourcePath).reload();
      await treeView.revealPath(sourcePath);
      t.mock.method(treeView, "hasFocus", () => true);
      treeView.fileOperationEvents = {
        will: t.mock.fn(async () => true),
        did: t.mock.fn(async () => {}),
      };

      const dialog = treeView.moveSelectedEntry();
      dialog.miniEditor.setText("source.ipy");
      await lumine.commands.dispatch(dialog.miniEditor.element, command);
      await dialog.confirmPromise;

      const files = [{ oldPath: sourcePath, newPath: movedPath, isDirectory: false }];
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          treeView.fileOperationEvents.will.mock.calls,
          [
            "willRename",
            {
              files,
              updateReferences,
              signal: treeView.fileOperationEvents.will.mock.calls.at(-1).arguments[1].signal,
            },
          ],
        ),
      );
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          treeView.fileOperationEvents.did.mock.calls,
          ["didRename", { files }],
        ),
      );
      assert.equal(fs.existsSync(sourcePath), false);
      assert.equal(fs.readFileSync(movedPath, "utf8"), "content");
    });
  }

  it("still lets ordinary rename guards cancel the filesystem operation", async (t) => {
    const sourcePath = path.join(projectPath, "source.py");
    const movedPath = path.join(projectPath, "source.ipy");
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    t.mock.method(treeView, "hasFocus", () => true);
    t.mock.method(treeView.fileOperationProcess, "run");
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => false),
      did: t.mock.fn(async () => {}),
    };
    const dialog = treeView.moveSelectedEntry();
    dialog.miniEditor.setText("source.ipy");

    await lumine.commands.dispatch(dialog.miniEditor.element, "core:confirm");
    await dialog.confirmPromise;

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.fileOperationEvents.will.mock.calls,
        [
          "willRename",
          {
            files: [{ oldPath: sourcePath, newPath: movedPath, isDirectory: false }],
            updateReferences: false,
            signal: treeView.fileOperationEvents.will.mock.calls.at(-1).arguments[1].signal,
          },
        ],
      ),
    );
    assert.equal(treeView.fileOperationProcess.run.mock.callCount(), 0);
    assert.equal(treeView.fileOperationEvents.did.mock.callCount(), 0);
    assert.equal(fs.readFileSync(sourcePath, "utf8"), "content");
    assert.equal(fs.existsSync(movedPath), false);
    dialog.cancel();
  });

  it("cancels pending creation when the owning tree is destroyed before a boolean reply", async (t) => {
    let resolve;
    const gate = new Promise((done) => (resolve = done));
    treeView.fileOperationEvents = {
      will: t.mock.fn(
        ((value) => () => {
          return value;
        })(gate),
      ),
      did: t.mock.fn(),
    };
    treeView.add(true);
    const input = document.querySelector(".tree-view-dialog lumine-text-editor").getModel();
    input.setText("late.txt");
    lumine.commands.dispatch(input.element, "core:confirm");
    await conditionPromise(() => treeView.fileOperationEvents.will.mock.callCount() === 1);
    const events = treeView.fileOperationEvents;
    const signal = events.will.mock.calls.at(-1).arguments[1].signal;

    await treeView.destroy();
    treeView = null;
    resolve(true);
    await flushMicrotasks();

    assert.equal(signal.aborted, true);
    assert.equal(fs.existsSync(path.join(projectPath, "late.txt")), false);
    assert.equal(events.did.mock.callCount(), 0);
  });

  it("notifies a completed dialog rename when document reconciliation fails", async (t) => {
    const sourcePath = path.join(projectPath, "source.py");
    const movedPath = path.join(projectPath, "source.ipy");
    const files = [{ oldPath: sourcePath, newPath: movedPath, isDirectory: false }];
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    t.mock.method(treeView, "hasFocus", () => true);
    const mockFailure = new Error("reconciliation failed");
    const complete = t.mock.fn(() => Promise.reject(mockFailure));
    const beginFileMoveResult = {
      ready: Promise.resolve(),
      complete,
    };
    t.mock.method(lumine.workspace, "beginFileMove", () => beginFileMoveResult);
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => true),
      did: t.mock.fn(async () => {}),
    };
    const dialog = treeView.moveSelectedEntry();
    dialog.miniEditor.setText("source.ipy");

    await dialog.confirm();

    assert.ok(complete.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [files])));
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.fileOperationEvents.did.mock.calls,
        ["didRename", { files }],
      ),
    );
    assert.equal(fs.existsSync(sourcePath), false);
    assert.equal(fs.readFileSync(movedPath, "utf8"), "content");
  });
});

describe("TreeView completed file operations", () => {
  let duplicateCopyNameStyle, temporaryPath;

  beforeEach(() => {
    duplicateCopyNameStyle = lumine.config.get("tree-view.duplicateCopyNameStyle");
    lumine.config.set("tree-view.duplicateCopyNameStyle", "windows");
    temporaryPath = fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-operation-"));
  });

  afterEach(() => {
    lumine.config.set("tree-view.duplicateCopyNameStyle", duplicateCopyNameStyle);
    fs.rmSync(temporaryPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function operationTree(t, result) {
    return Object.assign(Object.create(TreeView.prototype), {
      emitter: { emit: t.mock.fn() },
      fileOperationProcess: {
        run: t.mock.fn(
          ((value) => () => {
            return value;
          })(Promise.resolve(result)),
        ),
      },
      revealCreatedPath: t.mock.fn(
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      ),
      refreshSpecialRoots: t.mock.fn(),
    });
  }

  for (const kind of ["copy", "move", "delete"]) {
    it(`disposes staged ${kind} preparation when a legacy guard changes the source`, async (t) => {
      const source = path.join(temporaryPath, "source.txt");
      const preservedSource = path.join(temporaryPath, "original.txt");
      const destination = path.join(temporaryPath, "destination");
      fs.writeFileSync(source, "original content");
      fs.mkdirSync(destination);
      const preparation = {
        commit: t.mock.fn(async () => true),
        dispose: t.mock.fn(),
      };
      const treeView = operationTree(t);
      treeView.fileOperationEvents = {
        will: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })(preparation),
        ),
        did: t.mock.fn(),
      };
      treeView.emitter.emit.mock.mockImplementation((event) => {
        if (!event.startsWith("will-")) return;
        fs.renameSync(source, preservedSource);
        fs.writeFileSync(source, "changed source");
      });
      const trash = t.mock.method(lumine.shell, "trashItem", async () => {});
      const confirmDelete = lumine.config.get("tree-view.confirmDelete");
      lumine.config.set("tree-view.confirmDelete", false);
      try {
        if (kind === "delete") {
          Object.assign(treeView, {
            roots: [],
            getActivePath: () => null,
            hasFocus: () => true,
            selectedPaths: () => [source],
            getSelectedEntries: () => [{ getPath: () => source, parent: null }],
          });
          await treeView.removeSelectedEntries();
        } else if (kind === "copy") {
          assert.equal(await treeView.copyEntry(source, destination), false);
        } else {
          assert.equal(await treeView.moveEntry(source, destination), false);
        }
      } finally {
        lumine.config.set("tree-view.confirmDelete", confirmDelete);
      }

      assert.equal(preparation.commit.mock.callCount(), 0);
      assert.equal(preparation.dispose.mock.callCount(), 1);
      assert.equal(treeView.fileOperationProcess.run.mock.callCount(), 0);
      assert.equal(trash.mock.callCount(), 0);
      assert.equal(treeView.fileOperationEvents.did.mock.callCount(), 0);
      assert.equal(fs.readFileSync(source, "utf8"), "changed source");
      assert.equal(fs.readFileSync(preservedSource, "utf8"), "original content");
    });
  }

  for (const kind of ["copy", "move"]) {
    it(`commits staged ${kind} preparation before queueing workers and disposes afterward`, async (t) => {
      const source = path.join(temporaryPath, "source.txt");
      const destination = path.join(temporaryPath, "destination");
      fs.writeFileSync(source, "content");
      fs.mkdirSync(destination);
      const order = [];
      const preparation = {
        commit: t.mock.fn(({ isCurrent }) => {
          assert.equal(isCurrent(), true);
          order.push("commit");
          return true;
        }),
        dispose: t.mock.fn(() => order.push("dispose")),
      };
      const treeView = operationTree(t);
      treeView.fileOperationEvents = {
        will: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })(preparation),
        ),
        did: t.mock.fn(async () => {}),
      };
      treeView.fileOperationProcess.run.mock.mockImplementation(
        (_operation, initialPath, newPath) => {
          order.push("disk");
          if (kind === "copy") {
            fs.copyFileSync(initialPath, newPath);
            return Promise.resolve({
              copied: true,
              creates: [{ path: newPath, isDirectory: false }],
            });
          }
          fs.renameSync(initialPath, newPath);
          return Promise.resolve({
            moved: true,
            renames: [{ oldPath: initialPath, newPath, isDirectory: false }],
          });
        },
      );

      assert.equal(
        await (kind === "copy"
          ? treeView.copyEntry(source, destination)
          : treeView.moveEntry(source, destination)),
        true,
      );

      assert.deepEqual(order, ["commit", "disk", "dispose"]);
      assert.equal(preparation.commit.mock.callCount(), 1);
      assert.equal(fs.readFileSync(path.join(destination, "source.txt"), "utf8"), "content");
    });
  }

  it("does not start a worker or replace the original error when move preparation fails", async (t) => {
    const preparationError = new Error("preparation failed");
    const mockFailure2 = preparationError;
    const complete = t.mock.fn(() => Promise.reject(mockFailure2));
    const beginFileMoveResult2 = {
      ready: Promise.reject(preparationError),
      complete,
    };
    t.mock.method(lumine.workspace, "beginFileMove", () => beginFileMoveResult2);
    const treeView = operationTree(t);

    await assert.rejects(
      treeView.runFileMove("source.txt", "destination.txt"),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(preparationError),
    );

    assert.equal(treeView.fileOperationProcess.run.mock.callCount(), 0);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        complete.mock.calls,
        [[]],
      ),
    );
    assert.deepEqual(preparationError.renames, []);
    assert.deepEqual(preparationError.creates, []);
  });

  it("notifies partial disk changes and retains both failures when move reconciliation also fails", async (t) => {
    const sourcePath = path.join(temporaryPath, "source");
    const destinationDirectory = path.join(temporaryPath, "destination");
    const destinationPath = path.join(destinationDirectory, "source");
    const sourceChild = path.join(sourcePath, "moved.txt");
    const destinationChild = path.join(destinationPath, "moved.txt");
    const retainedCopy = path.join(destinationPath, "retained-copy.txt");
    fs.mkdirSync(sourcePath);
    fs.mkdirSync(destinationDirectory);
    fs.writeFileSync(sourceChild, "moved content");
    const renames = [{ oldPath: sourceChild, newPath: destinationChild, isDirectory: false }];
    const creates = [{ path: retainedCopy, isDirectory: false }];
    const workerError = Object.assign(new Error("partial disk failure"), {
      code: "EIO",
      renames,
      creates,
      partial: true,
      cleanupError: "retained copy needs cleanup",
      cleanupPath: retainedCopy,
    });
    const completionError = new Error("reconciliation failed");
    const mockFailure3 = completionError;
    const complete = t.mock.fn(() => Promise.reject(mockFailure3));
    const beginFileMoveResult3 = {
      ready: Promise.resolve(),
      complete,
    };
    t.mock.method(lumine.workspace, "beginFileMove", () => beginFileMoveResult3);
    const treeView = operationTree(t);
    treeView.fileOperationProcess.run.mock.mockImplementation(() => {
      fs.mkdirSync(destinationPath);
      fs.renameSync(sourceChild, destinationChild);
      fs.writeFileSync(retainedCopy, "retained content");
      return Promise.reject(workerError);
    });
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => true),
      did: t.mock.fn(async () => {}),
    };
    t.mock.method(treeView, "runFileMove");

    assert.equal(await treeView.moveEntry(sourcePath, destinationDirectory), false);
    const failure = await treeView.runFileMove.mock.calls.at(-1).result.catch((error) => error);

    assert.ok(failure instanceof AggregateError);
    assert.deepEqual(failure.errors, [workerError, completionError]);
    assert.equal(failure.cause, workerError);
    assert.equal(failure.code, "EIO");
    assert.equal(failure.partial, true);
    assert.deepEqual(failure.renames, renames);
    assert.deepEqual(failure.creates, creates);
    assert.equal(failure.cleanupError, workerError.cleanupError);
    assert.equal(failure.cleanupPath, retainedCopy);
    assert.ok(complete.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [renames])));
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.fileOperationEvents.did.mock.calls,
        ["didRename", { files: renames }],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.fileOperationEvents.did.mock.calls,
        [
          "didCreate",
          {
            paths: [retainedCopy],
            entries: creates,
          },
        ],
      ),
    );
    assert.equal(fs.existsSync(sourceChild), false);
    assert.equal(fs.readFileSync(destinationChild, "utf8"), "moved content");
    assert.equal(fs.readFileSync(retainedCopy, "utf8"), "retained content");
  });

  it("does not reveal the destination after pasting a copied entry", async (t) => {
    const sourcePath = path.join(temporaryPath, "source.txt");
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.writeFileSync(sourcePath, "content");
    fs.mkdirSync(destinationDirectory);
    const treeView = operationTree(t, { copied: true });

    assert.equal(
      await TreeView.prototype.pastePaths.call(
        treeView,
        [sourcePath],
        "copy",
        destinationDirectory,
      ),
      true,
    );

    assert.equal(treeView.revealCreatedPath.mock.callCount(), 0);
  });

  it("does not reveal the destination after pasting a cut entry", async (t) => {
    const sourcePath = path.join(temporaryPath, "source.txt");
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.writeFileSync(sourcePath, "content");
    fs.mkdirSync(destinationDirectory);
    const treeView = operationTree(t, { moved: true });

    assert.equal(
      await TreeView.prototype.pastePaths.call(treeView, [sourcePath], "cut", destinationDirectory),
      true,
    );

    assert.equal(treeView.revealCreatedPath.mock.callCount(), 0);
  });

  it("preflights a copy batch once before enqueueing any entry", async (t) => {
    const firstDirectory = path.join(temporaryPath, "first");
    const secondDirectory = path.join(temporaryPath, "second");
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.mkdirSync(firstDirectory);
    fs.mkdirSync(secondDirectory);
    fs.mkdirSync(destinationDirectory);
    const firstPath = path.join(firstDirectory, "same.txt");
    const secondPath = path.join(secondDirectory, "same.txt");
    fs.writeFileSync(firstPath, "first");
    fs.writeFileSync(secondPath, "second");
    let release;
    const mockResult4 = new Promise((resolve) => (release = resolve));
    const will = t.mock.fn(() => mockResult4);
    const did = t.mock.fn(async () => {});
    const treeView = operationTree(t, { copied: true });
    treeView.fileOperationEvents = { will, did };

    const copying = TreeView.prototype.pastePaths.call(
      treeView,
      [firstPath, secondPath],
      "copy",
      destinationDirectory,
    );
    await Promise.resolve();

    assert.equal(will.mock.callCount(), 1);
    assert.deepEqual(will.mock.calls.at(-1).arguments[1].paths, [
      path.join(destinationDirectory, "same.txt"),
      path.join(destinationDirectory, "same - Copy.txt"),
    ]);
    assert.equal(treeView.fileOperationProcess.run.mock.callCount(), 0);

    release(true);
    await copying;

    assert.equal(treeView.fileOperationProcess.run.mock.callCount(), 2);
    assert.equal(did.mock.callCount(), 1);
    assert.deepEqual(did.mock.calls.at(-1).arguments[1].paths, [
      path.join(destinationDirectory, "same.txt"),
      path.join(destinationDirectory, "same - Copy.txt"),
    ]);
  });

  it("does not enqueue any copy when a batch preflight vetoes it", async (t) => {
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.mkdirSync(destinationDirectory);
    const paths = ["first.txt", "second.txt"].map((name) => {
      const filePath = path.join(temporaryPath, name);
      fs.writeFileSync(filePath, name);
      return filePath;
    });
    const treeView = operationTree(t, { copied: true });
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => false),
      did: t.mock.fn(),
    };

    await TreeView.prototype.pastePaths.call(treeView, paths, "copy", destinationDirectory);

    assert.equal(treeView.fileOperationProcess.run.mock.callCount(), 0);
    assert.equal(treeView.fileOperationEvents.did.mock.callCount(), 0);
  });

  it("classifies a copied directory symlink consistently in will and did payloads", async (t) => {
    const targetPath = path.join(temporaryPath, "target");
    const sourcePath = path.join(temporaryPath, "link");
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.mkdirSync(targetPath);
    fs.mkdirSync(destinationDirectory);
    fs.symlinkSync(targetPath, sourcePath, process.platform === "win32" ? "junction" : "dir");
    const destinationPath = path.join(destinationDirectory, "link");
    const treeView = operationTree(t, {
      copied: true,
      creates: [{ path: destinationPath, isDirectory: false }],
    });
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => true),
      did: t.mock.fn(async () => {}),
    };

    await TreeView.prototype.copyEntry.call(treeView, sourcePath, destinationDirectory);

    const payload = {
      paths: [destinationPath],
      entries: [{ path: destinationPath, isDirectory: false }],
    };
    assert.ok(
      treeView.fileOperationEvents.will.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["willCreate", payload]),
      ),
    );
    assert.ok(
      treeView.fileOperationEvents.did.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["didCreate", payload]),
      ),
    );
  });

  it("reports only completed copies once after the whole batch settles", async (t) => {
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.mkdirSync(destinationDirectory);
    const paths = ["first.txt", "second.txt"].map((name) => {
      const filePath = path.join(temporaryPath, name);
      fs.writeFileSync(filePath, name);
      return filePath;
    });
    const treeView = operationTree(t, { copied: true });
    treeView.fileOperationProcess.run.mock.mockImplementation(
      (operation, sourcePath, destinationPath) =>
        sourcePath === paths[0]
          ? Promise.resolve({
              copied: true,
              creates: [{ path: destinationPath, isDirectory: false }],
            })
          : Promise.reject(new Error("failed")),
    );
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => true),
      did: t.mock.fn(async () => {}),
    };

    await TreeView.prototype.pastePaths.call(treeView, paths, "copy", destinationDirectory);

    assert.equal(treeView.fileOperationEvents.did.mock.callCount(), 1);
    assert.deepEqual(treeView.fileOperationEvents.did.mock.calls.at(-1).arguments[1].paths, [
      path.join(destinationDirectory, "first.txt"),
    ]);
  });

  it("reports the concrete renames from a partial directory move", async (t) => {
    const sourcePath = path.join(temporaryPath, "source");
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.mkdirSync(destinationDirectory);
    const concreteRename = {
      oldPath: path.join(sourcePath, "moved.txt"),
      newPath: path.join(destinationDirectory, "source", "moved.txt"),
      isDirectory: false,
    };
    const treeView = operationTree(t, {
      skipped: true,
      partial: true,
      renames: [concreteRename],
    });
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => true),
      did: t.mock.fn(async () => {}),
    };

    assert.equal(
      await TreeView.prototype.moveEntry.call(treeView, sourcePath, destinationDirectory),
      true,
    );

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.fileOperationEvents.did.mock.calls,
        [
          "didRename",
          {
            files: [concreteRename],
          },
        ],
      ),
    );
  });

  it("preflights and reports the same concrete renames for a full directory merge", async (t) => {
    const sourcePath = path.join(temporaryPath, "source");
    const destinationDirectory = path.join(temporaryPath, "destination");
    const destinationPath = path.join(destinationDirectory, "source");
    const sourceChildPath = path.join(sourcePath, "existing", "child.txt");
    const destinationChildPath = path.join(destinationPath, "existing", "child.txt");
    const sourceSubtreePath = path.join(sourcePath, "subtree");
    const destinationSubtreePath = path.join(destinationPath, "subtree");
    fs.mkdirSync(path.dirname(sourceChildPath), { recursive: true });
    fs.mkdirSync(path.dirname(destinationChildPath), { recursive: true });
    fs.mkdirSync(sourceSubtreePath);
    fs.writeFileSync(sourceChildPath, "child");
    fs.writeFileSync(path.join(sourceSubtreePath, "nested.txt"), "nested");
    const treeView = operationTree(t);
    t.mock.method(treeView, "resolveFileOperationConflict", async () => "replace");
    treeView.fileOperationProcess.run.mock.mockImplementation(
      (_operation, _initialPath, _newPath, { executionPlan }) =>
        Promise.resolve({ moved: true, renames: executionPlan.renames }),
    );
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => true),
      did: t.mock.fn(async () => {}),
    };

    await TreeView.prototype.moveEntry.call(treeView, sourcePath, destinationDirectory);

    const expectedFiles = [
      { oldPath: sourceChildPath, newPath: destinationChildPath, isDirectory: false },
      { oldPath: sourceSubtreePath, newPath: destinationSubtreePath, isDirectory: true },
    ];
    assert.equal(treeView.resolveFileOperationConflict.mock.callCount(), 0);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.fileOperationEvents.will.mock.calls,
        [
          "willRename",
          {
            files: expectedFiles,
            updateReferences: false,
          },
        ],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.fileOperationEvents.did.mock.calls,
        [
          "didRename",
          {
            files: expectedFiles,
          },
        ],
      ),
    );
    assert.deepEqual(
      treeView.fileOperationEvents.did.mock.calls.at(-1).arguments[1].files,
      treeView.fileOperationEvents.will.mock.calls.at(-1).arguments[1].files,
    );
  });

  it("does not start or mutate a directory merge when any conflict is cancelled", async (t) => {
    const sourcePath = path.join(temporaryPath, "source");
    const destinationDirectory = path.join(temporaryPath, "destination");
    const destinationPath = path.join(destinationDirectory, "source");
    fs.mkdirSync(sourcePath);
    fs.mkdirSync(destinationPath, { recursive: true });
    for (const name of ["a-conflict.txt", "b-fresh.txt", "z-conflict.txt"]) {
      fs.writeFileSync(path.join(sourcePath, name), `source ${name}`);
    }
    for (const name of ["a-conflict.txt", "z-conflict.txt"]) {
      fs.writeFileSync(path.join(destinationPath, name), `destination ${name}`);
    }
    const treeView = operationTree(t, { moved: true });
    t.mock.method(treeView, "resolveFileOperationConflict", ({ sourcePath: conflictPath }) =>
      conflictPath.endsWith("z-conflict.txt") ? "cancel" : "replace",
    );
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => true),
      did: t.mock.fn(async () => {}),
    };

    assert.equal(
      await TreeView.prototype.moveEntry.call(treeView, sourcePath, destinationDirectory),
      false,
    );

    assert.equal(treeView.resolveFileOperationConflict.mock.callCount(), 2);
    assert.equal(treeView.fileOperationProcess.run.mock.callCount(), 0);
    assert.equal(treeView.fileOperationEvents.will.mock.callCount(), 0);
    assert.equal(treeView.fileOperationEvents.did.mock.callCount(), 0);
    assert.equal(
      fs.readFileSync(path.join(sourcePath, "a-conflict.txt"), "utf8"),
      "source a-conflict.txt",
    );
    assert.equal(
      fs.readFileSync(path.join(destinationPath, "a-conflict.txt"), "utf8"),
      "destination a-conflict.txt",
    );
    assert.equal(
      fs.readFileSync(path.join(sourcePath, "b-fresh.txt"), "utf8"),
      "source b-fresh.txt",
    );
    assert.equal(fs.existsSync(path.join(destinationPath, "b-fresh.txt")), false);
    assert.equal(
      fs.readFileSync(path.join(sourcePath, "z-conflict.txt"), "utf8"),
      "source z-conflict.txt",
    );
    assert.equal(
      fs.readFileSync(path.join(destinationPath, "z-conflict.txt"), "utf8"),
      "destination z-conflict.txt",
    );
  });

  it("excludes skipped conflicts from the preflight and completed rename payloads", async (t) => {
    const sourcePath = path.join(temporaryPath, "source");
    const destinationDirectory = path.join(temporaryPath, "destination");
    const destinationPath = path.join(destinationDirectory, "source");
    const sourceFreshPath = path.join(sourcePath, "fresh.txt");
    const destinationFreshPath = path.join(destinationPath, "fresh.txt");
    const sourceConflictPath = path.join(sourcePath, "conflict.txt");
    const destinationConflictPath = path.join(destinationPath, "conflict.txt");
    fs.mkdirSync(sourcePath);
    fs.mkdirSync(destinationPath, { recursive: true });
    fs.writeFileSync(sourceFreshPath, "fresh");
    fs.writeFileSync(sourceConflictPath, "source conflict");
    fs.writeFileSync(destinationConflictPath, "destination conflict");
    const treeView = operationTree(t);
    t.mock.method(treeView, "resolveFileOperationConflict", async () => "skip");
    treeView.fileOperationProcess.run.mock.mockImplementation(
      (_operation, _initialPath, _newPath, { executionPlan }) => {
        for (const rename of executionPlan.renames) fs.renameSync(rename.oldPath, rename.newPath);
        return Promise.resolve({ skipped: true, partial: true, renames: executionPlan.renames });
      },
    );
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => true),
      did: t.mock.fn(async () => {}),
    };

    await TreeView.prototype.moveEntry.call(treeView, sourcePath, destinationDirectory);

    const expectedFiles = [
      { oldPath: sourceFreshPath, newPath: destinationFreshPath, isDirectory: false },
    ];
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.fileOperationEvents.will.mock.calls,
        [
          "willRename",
          {
            files: expectedFiles,
            updateReferences: false,
          },
        ],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.fileOperationEvents.did.mock.calls,
        [
          "didRename",
          {
            files: expectedFiles,
          },
        ],
      ),
    );
    assert.deepEqual(
      treeView.fileOperationProcess.run.mock.calls.at(-1).arguments[3].executionPlan.renames,
      expectedFiles,
    );
    assert.equal(fs.existsSync(sourceFreshPath), false);
    assert.equal(fs.readFileSync(destinationFreshPath, "utf8"), "fresh");
    assert.equal(fs.readFileSync(sourceConflictPath, "utf8"), "source conflict");
    assert.equal(fs.readFileSync(destinationConflictPath, "utf8"), "destination conflict");
  });

  it("preflights nested move selections once in deterministic child-first order", async (t) => {
    const parentPath = path.join(temporaryPath, "parent");
    const childPath = path.join(parentPath, "child.txt");
    const siblingPath = path.join(parentPath, "sibling.txt");
    const destinationDirectory = path.join(temporaryPath, "destination");
    const destinationParentPath = path.join(destinationDirectory, "parent");
    fs.mkdirSync(parentPath);
    fs.mkdirSync(destinationParentPath, { recursive: true });
    fs.writeFileSync(childPath, "child");
    fs.writeFileSync(siblingPath, "sibling");
    const treeView = operationTree(t);
    treeView.fileOperationProcess.run.mock.mockImplementation(
      (_operation, _initialPath, _newPath, { executionPlan }) =>
        Promise.resolve({ moved: true, renames: executionPlan.renames }),
    );
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => true),
      did: t.mock.fn(async () => {}),
    };

    let releaseChild, childStarted;
    const childReady = new Promise((resolve) => (releaseChild = resolve));
    const firstTransaction = new Promise((resolve) => (childStarted = resolve));
    const completed = [];
    t.mock.method(lumine.workspace, "beginFileMove", (renames) => {
      const isChild = renames[0].oldPath === childPath;
      if (isChild) childStarted();
      return {
        ready: isChild ? childReady : Promise.resolve(),
        complete: async () => completed.push(renames[0].oldPath),
      };
    });
    const moving = TreeView.prototype.pastePaths.call(
      treeView,
      [parentPath, childPath],
      "cut",
      destinationDirectory,
    );
    await firstTransaction;
    try {
      assert.equal(lumine.workspace.beginFileMove.mock.callCount(), 1);
      assert.equal(treeView.fileOperationProcess.run.mock.callCount(), 0);
    } finally {
      releaseChild();
    }
    await moving;

    const expectedFiles = [
      {
        oldPath: childPath,
        newPath: path.join(destinationDirectory, "child.txt"),
        isDirectory: false,
      },
      {
        oldPath: siblingPath,
        newPath: path.join(destinationParentPath, "sibling.txt"),
        isDirectory: false,
      },
    ];
    assert.equal(treeView.fileOperationEvents.will.mock.callCount(), 1);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.fileOperationEvents.will.mock.calls,
        [
          "willRename",
          {
            files: expectedFiles,
            updateReferences: false,
          },
        ],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.fileOperationEvents.did.mock.calls,
        [
          "didRename",
          {
            files: expectedFiles,
          },
        ],
      ),
    );
    assert.deepEqual(
      treeView.fileOperationProcess.run.mock.calls
        .map((call) => call.arguments)
        .flatMap((args) => args[3].executionPlan.renames),
      expectedFiles,
    );
    assert.deepEqual(completed, [childPath, siblingPath]);
  });

  it("rejects concrete destination collisions before the will callback", async (t) => {
    const mergedSourcePath = path.join(temporaryPath, "merged", "group");
    const mergedChildPath = path.join(mergedSourcePath, "same.txt");
    const directSourcePath = path.join(temporaryPath, "direct", "same.txt");
    const destinationDirectory = path.join(temporaryPath, "destination");
    const mergedDestinationPath = path.join(destinationDirectory, "group");
    fs.mkdirSync(mergedSourcePath, { recursive: true });
    fs.mkdirSync(path.dirname(directSourcePath), { recursive: true });
    fs.mkdirSync(mergedDestinationPath, { recursive: true });
    fs.writeFileSync(mergedChildPath, "merged");
    fs.writeFileSync(directSourcePath, "direct");
    const treeView = operationTree(t, { moved: true });
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => true),
      did: t.mock.fn(async () => {}),
    };
    const plans = [
      treeView.planMoveEntry(mergedSourcePath, destinationDirectory),
      treeView.planMoveEntry(directSourcePath, mergedDestinationPath),
    ];

    await treeView.movePlans(plans);

    assert.equal(treeView.fileOperationEvents.will.mock.callCount(), 0);
    assert.equal(treeView.fileOperationProcess.run.mock.callCount(), 0);
    assert.equal(fs.readFileSync(mergedChildPath, "utf8"), "merged");
    assert.equal(fs.readFileSync(directSourcePath, "utf8"), "direct");
  });
});

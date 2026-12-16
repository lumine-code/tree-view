const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { webUtils } = require("electron");
const { AnimationFrame, Disposable, Emitter } = require("lumine");
const Directory = require("../lib/directory");
const TreeView = require("../lib/tree-view");
const TreeEntry = require("../lib/tree-entry");
const TreeRowView = require("../lib/tree-row-view");
const TreeViewPackage = require("../lib/tree-view-package");
const repositoryStatusObserver = require("../lib/repository-status-observer");

describe("TreeViewPackage teardown", () => {
  it("settles when deactivated before core requests the default tree", async () => {
    const treeViewPackage = new TreeViewPackage();
    treeViewPackage.initialize();
    treeViewPackage.activate();

    // Activation publishes commands and service facades, but the tree itself
    // can be expensive to construct for a project with many root entries. It
    // is created when core requests the default item, or sooner when a
    // command, deserializer or service actually asks for it.
    expect(treeViewPackage.treeView).toBeUndefined();

    await Promise.race([
      treeViewPackage.deactivate(),
      new Promise((_resolve, reject) =>
        requestAnimationFrame(() => reject(new Error("deactivate never settled"))),
      ),
    ]);

    expect(treeViewPackage.treeView).toBeNull();
  });

  // The command was in the View menu and in Packages > Tree View but was never
  // registered, and the setting behind it was only read when the tree opened.
  // Then the side it was read into was `getPreferredLocation`, which the
  // workspace never asks anything — so the tree was taken out of its dock and
  // put straight back into it, and the second trip threw "the workspace can
  // only contain one instance of item".
  it("moves the tree to the other side when tree-view:toggle-side is dispatched", async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    const treeViewPackage = new TreeViewPackage();
    treeViewPackage.initialize();
    treeViewPackage.activate();
    const treeView = treeViewPackage.getTreeViewInstance();
    const locationOfTree = () => lumine.workspace.paneContainerForItem(treeView).getLocation();
    spyOn(treeView, "moveToPreferredLocation").and.callThrough();
    // Nothing awaits the config observer, so the spec waits on the promise it
    // hands back instead.
    const sideSettled = () => treeView.moveToPreferredLocation.calls.mostRecent().returnValue;

    lumine.config.set("tree-view.showOnRightSide", false);
    await treeView.show();
    expect(locationOfTree()).toBe("left");
    expect(treeView.getDefaultLocation()).toBe("left");
    expect(treeView.getAllowedLocations()).toEqual(["left", "right"]);

    lumine.commands.dispatch(lumine.workspace.getElement(), "tree-view:toggle-side");
    await sideSettled();

    expect(lumine.config.get("tree-view.showOnRightSide")).toBe(true);
    expect(treeView.getDefaultLocation()).toBe("right");
    expect(treeView.getAllowedLocations()).toEqual(["right", "left"]);
    expect(locationOfTree()).toBe("right");

    lumine.commands.dispatch(lumine.workspace.getElement(), "tree-view:toggle-side");
    await sideSettled();

    expect(locationOfTree()).toBe("left");
    // The same instance made the round trip: a move must not leave a copy
    // behind or hand the workspace a fresh, empty tree.
    expect(lumine.workspace.getPaneItems().filter((item) => item === treeView).length).toBe(1);

    await treeViewPackage.deactivate();
  });

  it("registers workspace commands for controlling the file operation queue", async () => {
    const treeViewPackage = new TreeViewPackage();
    treeViewPackage.initialize();
    treeViewPackage.activate();
    const treeView = treeViewPackage.getTreeViewInstance();
    spyOn(treeView, "pauseOperationQueue");
    spyOn(treeView, "resumeOperationQueue");
    spyOn(treeView, "clearOperationQueue");
    const workspaceElement = lumine.workspace.getElement();

    lumine.commands.dispatch(workspaceElement, "tree-view:pause-queue");
    lumine.commands.dispatch(workspaceElement, "tree-view:resume-queue");
    lumine.commands.dispatch(workspaceElement, "tree-view:clear-queue");

    expect(treeView.pauseOperationQueue).toHaveBeenCalled();
    expect(treeView.resumeOperationQueue).toHaveBeenCalled();
    expect(treeView.clearOperationQueue).toHaveBeenCalled();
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

      expect(restored).toBe(treeView);
      expect(restored.roots.map((root) => root.isExpanded)).toEqual([false, true, false, true]);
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

    expect(entryForPath([symlink, target], "/root/CLAUDE.md")).toBe(target);
    expect(entryForPath([symlink, target], "/root/AGENTS.md")).toBe(symlink);
  });

  it("resolves a realpath alias when no exact entry exists", () => {
    const symlink = makeEntry("/root/AGENTS.md", { realPath: "/elsewhere/CLAUDE.md" });
    const other = makeEntry("/root/README.md");

    expect(entryForPath([symlink, other], "/elsewhere/CLAUDE.md")).toBe(symlink);
  });

  it("falls back to the deepest directory containing the path", () => {
    const shallow = makeEntry("/root", { containedPaths: ["/root/sub/missing.md"] });
    const deep = makeEntry("/root/sub", { containedPaths: ["/root/sub/missing.md"] });

    expect(entryForPath([shallow, deep], "/root/sub/missing.md")).toBe(deep);
    expect(entryForPath([shallow], "/nowhere/missing.md")).toBeNull();
  });

  it("returns the mounted row for a logical entry", () => {
    const logicalEntry = { getPath: () => "/root/file.js" };
    const element = document.createElement("li");
    const treeView = {
      treeEntries: new Set([logicalEntry]),
      treeEntryForPath: jasmine.createSpy("treeEntryForPath").and.returnValue(logicalEntry),
      elementForTreeEntry: jasmine.createSpy("elementForTreeEntry").and.returnValue(element),
    };

    expect(TreeView.prototype.entryForPath.call(treeView, "/root/file.js")).toBe(element);
    expect(treeView.elementForTreeEntry).toHaveBeenCalledWith(logicalEntry);
  });
});

describe("TreeView.treeEntryForPath", () => {
  it("filters only path candidates and falls back past an ignored ancestor", () => {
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
      isEntryFiltered: jasmine
        .createSpy("isEntryFiltered")
        .and.callFake((entry) => entry === ignored),
    };

    expect(TreeView.prototype.treeEntryForPath.call(tree, "/root/ignored/file.dat")).toBe(root);
    expect(tree.isEntryFiltered.calls.allArgs()).toEqual([[root], [ignored]]);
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

  function fixture() {
    const entry = {
      kind: "directory",
      getPath: () => "/root/src",
      toggleExpansion: jasmine.createSpy("toggleExpansion"),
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
      selectEntry: jasmine.createSpy("selectEntry"),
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

  it("toggles an explicit disclosure on its first click regardless of coordinates", () => {
    const { treeView, entry, disclosure } = fixture();

    click(treeView, disclosure, 1);
    click(treeView, disclosure, 2);

    expect(treeView.selectEntry).toHaveBeenCalledOnceWith(entry);
    expect(entry.toggleExpansion).toHaveBeenCalledOnceWith(false);
  });

  it("keeps ordinary directory names on double-click behavior", () => {
    const { treeView, entry, name } = fixture();

    click(treeView, name, 1);
    expect(treeView.selectEntry).toHaveBeenCalledOnceWith(entry);
    expect(entry.toggleExpansion).not.toHaveBeenCalled();

    click(treeView, name, 2);
    expect(entry.toggleExpansion).toHaveBeenCalledOnceWith(false);
  });
});

describe("TreeView root updates", () => {
  it("replaces the empty start screen before painting the initial project paths", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "..");
    lumine.project.setPaths([]);
    const treeView = new TreeView({});

    try {
      expect(treeView.element.querySelector("#add-projects-view")).not.toBeNull();

      lumine.project.setPaths([projectPath]);
      await Promise.resolve();

      // A microtask must suffice: waiting for a timer paints the obsolete
      // no-project screen when startup reveals the default dock.
      expect(treeView.element.querySelector("#add-projects-view")).toBeNull();
      expect(treeView.roots.map((root) => root.getPath())).toEqual([projectPath]);
      expect(treeView.list.querySelector(".project-root")).not.toBeNull();
      expect(treeView.viewport.hidden).toBe(false);
    } finally {
      await treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("shows the empty start screen before painting the last project root's removal", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    lumine.project.setPaths([path.resolve(__dirname, "..")]);
    const treeView = new TreeView({});

    try {
      lumine.project.setPaths([]);
      await Promise.resolve();

      expect(treeView.roots).toEqual([]);
      expect(treeView.element.querySelector("#add-projects-view")).not.toBeNull();
      expect(treeView.viewport.hidden).toBe(true);
    } finally {
      await treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("preserves selection when several project roots are added in one turn", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "..");
    const selectedPath = path.join(__dirname, path.basename(__filename));
    const extraRoots = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-root-batch-")));
    const addedPaths = ["first", "second"].map((name) => path.join(extraRoots, name));
    for (const addedPath of addedPaths) fs.mkdirSync(addedPath);
    lumine.project.setPaths([projectPath]);
    const treeView = new TreeView({});

    try {
      await treeView.revealPath(selectedPath);
      spyOn(treeView, "updateRoots").and.callThrough();

      for (const addedPath of addedPaths) lumine.project.addPath(addedPath);
      await Promise.resolve();
      await treeView.updateRoots.calls.mostRecent().returnValue;

      expect(treeView.updateRoots).toHaveBeenCalledTimes(1);
      expect(treeView.roots.map((root) => root.getPath())).toEqual([projectPath, ...addedPaths]);
      expect(treeView.selectedEntry()?.getPath()).toBe(selectedPath);
    } finally {
      await treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(extraRoots, { recursive: true, force: true });
    }
  });

  it("consumes a queued root refresh when workspace state is restored explicitly", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "..");
    lumine.project.setPaths([]);
    const treeView = new TreeView({});

    try {
      spyOn(treeView, "updateRoots").and.callThrough();
      lumine.project.setPaths([projectPath]);
      const restored = treeView.restoreState({
        directoryExpansionStates: { [projectPath]: { isExpanded: false } },
        selectedPaths: [projectPath],
      });
      await Promise.resolve();
      await restored;

      expect(treeView.updateRoots).toHaveBeenCalledTimes(1);
      expect(treeView.roots[0].isExpanded).toBe(false);
      expect(treeView.selectedEntry()?.getPath()).toBe(projectPath);
    } finally {
      await treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("cancels a queued root refresh when the tree is destroyed", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    lumine.project.setPaths([]);
    const treeView = new TreeView({});

    try {
      spyOn(treeView, "updateRoots").and.callThrough();
      lumine.project.setPaths([path.resolve(__dirname, "..")]);
      await treeView.destroy();
      await Promise.resolve();

      expect(treeView.updateRoots).not.toHaveBeenCalled();
    } finally {
      await treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("ignores updates after the project has been cleared during teardown", () => {
    const project = lumine.project;
    const treeView = { selectedPaths: jasmine.createSpy("selectedPaths") };

    try {
      lumine.project = null;
      expect(() => TreeView.prototype.updateRoots.call(treeView)).not.toThrow();
      expect(treeView.selectedPaths).not.toHaveBeenCalled();
    } finally {
      lumine.project = project;
    }
  });

  it("restores a nested selection after rebuilding the project roots", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "..");
    const selectedPath = path.join(__dirname, path.basename(__filename));
    lumine.project.setPaths([projectPath]);
    const treeView = new TreeView({});

    try {
      await treeView.revealPath(selectedPath);
      await treeView.updateRoots();

      expect(treeView.selectedEntry()?.getPath()).toBe(selectedPath);
    } finally {
      treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("restores multiple selections and focus across separate project roots", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    const firstProjectPath = path.resolve(__dirname, "..");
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

      expect(treeView.selectedPaths().sort()).toEqual(
        [firstSelectedPath, secondSelectedPath].sort(),
      );
      expect(treeView.selectedEntry()?.getPath()).toBe(firstSelectedPath);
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
    const projectPath = path.resolve(__dirname, "..");
    const selectedPath = path.join(__dirname, path.basename(__filename));
    lumine.project.setPaths([projectPath]);
    lumine.config.set("core.ignoredNames", [path.basename(__filename)]);
    lumine.config.set("tree-view.hideIgnoredNames", false);
    const treeView = new TreeView({});

    try {
      await treeView.revealPath(selectedPath);
      const root = treeView.roots[0];
      lumine.config.set("tree-view.hideIgnoredNames", true);

      expect(treeView.selectedEntry()?.getPath()).toBe(__dirname);
      expect(treeView.roots[0]).toBe(root);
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
  it("queues repository rerouting instead of rebuilding the roots", async () => {
    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "..");
    lumine.project.setPaths([projectPath]);
    const treeView = new TreeView({});

    try {
      await treeView.revealPath(path.join(__dirname, path.basename(__filename)));
      const rootDirectory = treeView.roots[0].directory;
      const rowsBefore = treeView.visibleRows.slice();
      treeView.scrollPosition.top = 240;
      spyOn(treeView, "updateRoots").and.callThrough();
      spyOn(repositoryStatusObserver, "repositoriesChanged").and.callThrough();
      const refreshIconSpies = Array.from(treeView.rowViews.values()).map((view) =>
        spyOn(view, "refreshIcon").and.callThrough(),
      );

      treeView.repositoriesChanged();

      expect(treeView.updateRoots).not.toHaveBeenCalled();
      expect(repositoryStatusObserver.repositoriesChanged).toHaveBeenCalled();
      for (const refreshIcon of refreshIconSpies) expect(refreshIcon).not.toHaveBeenCalled();
      // The same objects, not equal ones: nothing was torn down, so nothing had
      // to be rebuilt and no offset had to be restored.
      expect(treeView.roots[0].directory).toBe(rootDirectory);
      expect(treeView.visibleRows).toEqual(rowsBefore);
      expect(treeView.scrollPosition.top).toBe(240);
    } finally {
      treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  // Repository discovery is asynchronous, so a row can bind before its path is
  // known as a checkout. The central icon registry must repaint that existing
  // row without tree-view rebuilding or explicitly refreshing it.
  it("centrally repaints repository and submodule rows bound before routing changed", async () => {
    // Start real timers before discovery can queue an icon invalidation.
    jasmine.useRealClock();
    const originalProjectPaths = lumine.project.getPaths();
    const projectPath = path.resolve(__dirname, "..");
    const submodulePath = __dirname;
    lumine.project.setPaths([projectPath]);
    // Rows bound while the registry is still scanning see no repository.
    const getForPath = spyOn(lumine.repositories, "getForPath").and.returnValue(null);
    const treeView = new TreeView({});

    try {
      await treeView.revealPath(__filename);
      const rootEntry = treeView.roots[0];
      const submoduleEntry = treeView.treeEntryForPath(submodulePath);
      const file = treeView.treeEntryForPath(__filename).file;
      const updateFileStatus = spyOn(file, "updateStatus").and.callThrough();
      const rootView = treeView.rowViews.get(rootEntry);
      const submoduleView = treeView.rowViews.get(submoduleEntry);
      const rootName = rootView.name;
      const submoduleName = submoduleView.name;
      expect(rootName.classList.contains("icon-repo")).toBe(false);
      expect(submoduleName.classList.contains("icon-file-submodule")).toBe(false);
      spyOn(rootView, "refreshIcon").and.callThrough();
      spyOn(submoduleView, "refreshIcon").and.callThrough();

      // The scan has registered a checkout at the project root. A fake stands
      // in for it because the suite must hold wherever it runs from — the
      // installed copy under node_modules is not a repository root.
      const rootPath = rootEntry.getPath();
      getForPath.and.returnValue({
        getWorkingDirectory: () => rootPath,
        getStatusSnapshot: () => ({ initialized: true, includesIgnored: true, files: [] }),
        isDestroyed: () => false,
        isSubmodule: (somePath) => somePath === submodulePath,
        isPathIgnoredCached: () => false,
        getDirectoryStatusSummary: () => null,
        getPathStatusSummary: () => null,
        relativize: (somePath) => path.relative(rootPath, somePath),
        onDidChangeStatusSnapshot: () => new Disposable(),
      });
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
          updateFileStatus.calls.any(),
        "central repository icon repaint",
      );
      expect(file.status).toBeNull();
      expect(rootView.refreshIcon).not.toHaveBeenCalled();
      expect(submoduleView.refreshIcon).not.toHaveBeenCalled();
    } finally {
      // Restored by hand before teardown: resetting the project paths asks the
      // registry for repositories again, and it must not be handed the fake.
      getForPath.and.callThrough();
      treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });

  it("routes a registered repository to repositoriesChanged, never to updateRoots", () => {
    const originalProjectPaths = lumine.project.getPaths();
    lumine.project.setPaths([path.resolve(__dirname, "..")]);
    spyOn(lumine.repositories, "onDidChange").and.callThrough();
    const treeView = new TreeView({});

    try {
      spyOn(treeView, "updateRoots").and.callThrough();
      spyOn(treeView, "repositoriesChanged").and.callThrough();
      const notified = lumine.repositories.onDidChange.calls.all().map((call) => call.args[0]);
      for (const notify of notified) notify({ added: [], removed: [], updated: [] });
      advanceClock(50);

      expect(treeView.repositoriesChanged).toHaveBeenCalled();
      expect(treeView.updateRoots).not.toHaveBeenCalled();
    } finally {
      treeView.destroy();
      lumine.project.setPaths(originalProjectPaths);
    }
  });
});

describe("TreeView OS file drops", () => {
  let originalProjectPaths, temporaryPath, projectPath, folderPath, filePath, treeView;
  let nativePaths;

  beforeEach(() => {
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
    spyOn(webUtils, "getPathForFile").and.callFake((file) => nativePaths.get(file) || "");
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

  function dispatchDrag(type, target, dataTransfer) {
    const event = new CustomEvent(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    spyOn(event, "stopPropagation").and.callThrough();
    target.dispatchEvent(event);
    return event;
  }

  async function showTree() {
    jasmine.attachToDOM(lumine.workspace.getElement());
    treeView = new TreeView({});
    await treeView.show();
    spyOn(treeView, "pastePaths").and.resolveTo();
    spyOn(treeView, "onDrop").and.callThrough();
  }

  for (const surface of [
    "empty tree",
    "blank tree",
    "directory row",
    "file row",
    "sticky header",
    "special header",
  ]) {
    it(`adds an OS folder as a project root when dropped on the ${surface}`, async () => {
      if (surface === "empty tree") lumine.project.setPaths([]);
      await showTree();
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
        sectionDrop = jasmine.createSpy("sectionDrop");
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
      const over = dispatchDrag("dragover", target, dataTransfer);

      expect(over.defaultPrevented).toBe(true);
      expect(over.stopPropagation).toHaveBeenCalled();
      expect(dataTransfer.dropEffect).toBe("copy");
      dataTransfer.files = files;
      const drop = dispatchDrag("drop", target, dataTransfer);
      dataTransfer.files = [];
      expect(treeView.onDrop).toHaveBeenCalled();
      await treeView.onDrop.calls.mostRecent().returnValue;

      expect(drop.defaultPrevented).toBe(true);
      expect(drop.stopPropagation).toHaveBeenCalled();
      expect(lumine.project.getPaths()).toEqual(
        surface === "empty tree" ? [folderPath] : [projectPath, folderPath],
      );
      expect(treeView.pastePaths).not.toHaveBeenCalled();
      if (sectionDrop) expect(sectionDrop).not.toHaveBeenCalled();
      expect(fs.existsSync(folderPath)).toBe(true);
      expect(fs.existsSync(path.join(projectPath, "incoming-folder"))).toBe(false);
    });
  }

  it("accepts Files-only protected metadata over blank tree space", async () => {
    await showTree();
    const dataTransfer = transferFor([folderPath]);
    const files = dataTransfer.files;
    dataTransfer.files = [];
    dataTransfer.items = [];

    const over = dispatchDrag("dragover", treeView.scroller, dataTransfer);

    expect(over.defaultPrevented).toBe(true);
    expect(over.stopPropagation).toHaveBeenCalled();
    expect(dataTransfer.dropEffect).toBe("copy");
    dataTransfer.files = files;
    dispatchDrag("drop", treeView.scroller, dataTransfer);
    dataTransfer.files = [];
    expect(treeView.onDrop).toHaveBeenCalled();
    await treeView.onDrop.calls.mostRecent().returnValue;
    expect(lumine.project.getPaths()).toEqual([projectPath, folderPath]);
    expect(treeView.pastePaths).not.toHaveBeenCalled();
  });

  it("ignores unresolved paths and ordinary files dropped on blank tree space", async () => {
    await showTree();
    const dataTransfer = transferFor([filePath]);
    dataTransfer.files.push({});
    spyOn(lumine.project, "addPaths").and.callThrough();

    dispatchDrag("drop", treeView.scroller, dataTransfer);
    expect(treeView.onDrop).toHaveBeenCalled();
    await treeView.onDrop.calls.mostRecent().returnValue;

    expect(lumine.project.addPaths).not.toHaveBeenCalled();
    expect(lumine.project.getPaths()).toEqual([projectPath]);
    expect(treeView.pastePaths).not.toHaveBeenCalled();
  });

  it("adds all directories from a mixed native drop in one project change and pastes the file", async () => {
    const secondFolderPath = path.join(temporaryPath, "another-folder");
    fs.mkdirSync(secondFolderPath);
    await showTree();
    const dataTransfer = transferFor([folderPath, filePath, secondFolderPath]);
    const target = treeView.elementForTreeEntry(treeView.roots[0]);
    const didChangePaths = jasmine.createSpy("didChangePaths");
    const subscription = lumine.project.onDidChangePaths(didChangePaths);

    try {
      dispatchDrag("drop", target, dataTransfer);
      dataTransfer.files = [];
      expect(treeView.onDrop).toHaveBeenCalled();
      await treeView.onDrop.calls.mostRecent().returnValue;
    } finally {
      subscription.dispose();
    }

    const expectedPaths = [projectPath, folderPath, secondFolderPath];
    expect(lumine.project.getPaths()).toEqual(expectedPaths);
    expect(didChangePaths).toHaveBeenCalledOnceWith(expectedPaths);
    expect(treeView.pastePaths).toHaveBeenCalledWith([filePath], "cut", projectPath);
  });

  for (const contents of ["files", "files and folders"]) {
    it(`shows move or copy consistently with the native modifier for ${contents} on a directory`, async () => {
      await showTree();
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
        spyOn(event, "stopPropagation").and.callThrough();
        target.dispatchEvent(event);

        expect(event.defaultPrevented).toBe(true);
        expect(event.stopPropagation).toHaveBeenCalled();
        expect(dataTransfer.dropEffect).toBe(copy ? "copy" : "move");
      }
    });
  }
});

describe("TreeView native copy-drag modifiers", () => {
  for (const source of ["tree", "os"]) {
    for (const platform of ["win32", "linux", "darwin"]) {
      it(`uses the native copy modifier for ${source} drops on ${platform}`, async () => {
        const destination = path.resolve(__dirname, "destination");
        const sourcePath = __filename;
        const entryElement = document.createElement("li");
        entryElement.className = "entry directory";
        const treeView = {
          setDropTargetRow: TreeView.prototype.setDropTargetRow,
          rootDragAndDrop: { isDragging: () => false },
          isLumineTreeViewEvent: () => true,
          treeEntryForElement: () => ({ getPath: () => destination }),
          treeEntryForPath: () => null,
          pastePaths: jasmine.createSpy("pastePaths").and.resolveTo(),
        };
        if (source === "os") spyOn(webUtils, "getPathForFile").and.returnValue(sourcePath);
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
            expect(treeView.pastePaths.calls.mostRecent().args).toEqual([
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
  function dragEntries(entries) {
    const rows = new Map();
    const container = document.createElement("ol");
    for (const entry of entries) {
      const row = document.createElement("li");
      row.classList.add("entry", entry.kind);
      row.textContent = path.basename(entry.getPath());
      rows.set(entry, row);
      container.appendChild(row);
    }
    jasmine.attachToDOM(container);

    const data = {};
    const dataTransfer = {
      effectAllowed: "uninitialized",
      setData(key, value) {
        data[key] = `${value}`;
      },
      getData(key) {
        return data[key] ?? "";
      },
      setDragImage: jasmine.createSpy("setDragImage"),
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
      stopPropagation: jasmine.createSpy("stopPropagation"),
    };

    TreeView.prototype.onDragStart.call(treeView, event);
    return { dataTransfer, event, treeView };
  }

  it("removes the previous drag image when a second drag starts before paint", () => {
    const callbacks = [];
    spyOn(window, "requestAnimationFrame").and.callFake((callback) => callbacks.push(callback));
    const { dataTransfer, event, treeView } = dragEntries([
      { kind: "file", parent: null, getPath: () => __filename },
    ]);
    const first = dataTransfer.setDragImage.calls.mostRecent().args[0];
    expect(first.isConnected).toBeTrue();
    TreeView.prototype.onDragStart.call(treeView, event);
    const second = dataTransfer.setDragImage.calls.mostRecent().args[0];
    expect(first.isConnected).toBeFalse();
    expect(second.isConnected).toBeTrue();
    expect(callbacks.length).toBe(1);
    callbacks[0]();
    expect(second.isConnected).toBeFalse();
    expect(treeView.dragImage).toBeNull();
  });

  it("publishes selected files through the workspace drop protocol", () => {
    const firstPath = path.join(__dirname, "tree-view-spec.js");
    const secondPath = path.resolve(__dirname, "..", "package.json");
    const directoryPath = __dirname;
    const windowId = lumine.window.getId();
    const write = spyOn(lumine.workspaceDrops, "write").and.callThrough();
    const entries = [
      { kind: "file", parent: null, getPath: () => firstPath },
      { kind: "directory", parent: null, getPath: () => directoryPath },
      { kind: "file", parent: null, getPath: () => secondPath },
    ];

    const { dataTransfer, event } = dragEntries(entries);

    expect(JSON.parse(dataTransfer.getData("initialPaths"))).toEqual([
      firstPath,
      directoryPath,
      secondPath,
    ]);
    expect(write).toHaveBeenCalledWith(dataTransfer, {
      kind: "tree-entries",
      effect: "copyMove",
      allowedLocations: ["center"],
      source: { windowId },
      items: [
        { type: "file", path: firstPath },
        { type: "directory", path: directoryPath },
        { type: "file", path: secondPath },
      ],
    });
    expect(dataTransfer.effectAllowed).toBe("copyMove");
    expect(dataTransfer.getData("text/plain")).toBe([firstPath, secondPath].join("\n"));
    const uriList = dataTransfer.getData("text/uri-list").split("\r\n");
    expect(uriList).toEqual([pathToFileURL(firstPath).href, pathToFileURL(secondPath).href]);
    expect(dataTransfer.setDragImage).toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalled();
  });

  it("keeps directory-only drags internal to the tree view", () => {
    const directoryPath = __dirname;
    const write = spyOn(lumine.workspaceDrops, "write").and.callThrough();
    const { dataTransfer } = dragEntries([
      { kind: "directory", parent: null, getPath: () => directoryPath },
    ]);

    expect(JSON.parse(dataTransfer.getData("initialPaths"))).toEqual([directoryPath]);
    expect(write).toHaveBeenCalledWith(dataTransfer, {
      kind: "tree-entries",
      effect: "copyMove",
      allowedLocations: ["center"],
      source: { windowId: lumine.window.getId() },
      items: [{ type: "directory", path: directoryPath }],
    });
    expect(dataTransfer.getData("text/plain")).toBe("");
    expect(dataTransfer.getData("text/uri-list")).toBe("");
  });
});

describe("TreeView construction", () => {
  let originalProjectPaths;
  let treeView;

  beforeEach(() => {
    originalProjectPaths = lumine.project.getPaths();
    lumine.project.setPaths([path.resolve(__dirname, "..")]);
  });

  afterEach(() => {
    treeView?.destroy();
    lumine.project.setPaths(originalProjectPaths);
  });

  it("mounts project rows inside the scroller and keeps stickies outside it", () => {
    treeView = new TreeView({});

    expect(treeView.roots.length).toBe(1);
    expect(treeView.visibleRows[0]).toBe(treeView.roots[0]);
    expect(treeView.rowViews.has(treeView.roots[0])).toBe(true);
    expect(treeView.scroller.contains(treeView.elementForTreeEntry(treeView.roots[0]))).toBe(true);
    expect(treeView.scroller.contains(treeView.stickyHeaderLayer)).toBe(false);
    expect(treeView.stickyHeaderLayer.parentElement).toBe(treeView.viewport);
    expect(treeView.operationStatus.parentElement).toBe(treeView.element);
    expect(treeView.operationStatus.hidden).toBe(true);
    expect(treeView.fileOperationProcess.childProcess).toBeUndefined();
  });

  it("retires the empty project's deferred focus check on destruction", () => {
    lumine.project.setPaths([]);
    treeView = new TreeView({});
    const clear = spyOn(treeView.addProjectsView, "clearSelection");
    const callbacks = [];
    spyOn(window, "requestAnimationFrame").and.callFake((callback) => callbacks.push(callback));
    spyOn(window, "cancelAnimationFrame");
    treeView.element.dispatchEvent(new FocusEvent("focusout"));
    treeView.element.dispatchEvent(new FocusEvent("focusout"));
    expect(callbacks.length).toBe(1);
    expect(treeView.focusOutFrame.pending).toBeTrue();
    treeView.destroy();
    expect(treeView.focusOutFrame.pending).toBeFalse();
    callbacks[0]();
    expect(clear).not.toHaveBeenCalled();
  });

  it("defaults to sliding headers and observes exit behavior changes without recreating the tree", async () => {
    const key = "tree-view.stickyHeaderExitBehavior";
    const original = lumine.config.get(key);
    try {
      lumine.config.unset(key);
      treeView = new TreeView({});
      expect(treeView.stickyHeaderExitBehavior).toBe("slide");
      spyOn(treeView, "updateStickyHeaderOverlay").and.callThrough();

      lumine.config.set(key, "unpin");
      expect(treeView.stickyHeaderExitBehavior).toBe("unpin");
      await conditionPromise(
        () => treeView.updateStickyHeaderOverlay.calls.count() > 0,
        "sticky header exit behavior update",
      );

      treeView.updateStickyHeaderOverlay.calls.reset();
      lumine.config.set(key, "slide");
      expect(treeView.stickyHeaderExitBehavior).toBe("slide");
      await conditionPromise(
        () => treeView.updateStickyHeaderOverlay.calls.count() > 0,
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
      expect(state.directoryExpansionStates[projectPath].isExpanded).toBe(false);
      expect(Array.isArray(state.directoryExpansionStates[projectPath].entries)).toBe(true);

      await treeView.destroy();
      treeView = new TreeView(state);
      expect(treeView.roots[0].isExpanded).toBe(false);

      await treeView.roots[0].expand();
      await conditionPromise(
        () =>
          treeView.treeEntryForPath(openPath)?.isExpanded === true &&
          treeView.treeEntryForPath(nestedPath)?.isExpanded === true,
        "serialized tree expansion state",
      );
      expect(treeView.treeEntryForPath(closedPath).isExpanded).toBe(false);
    } finally {
      await treeView?.destroy();
      treeView = null;
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("lets pane drops fall through the tree boundary to create a dock split", () => {
    const addTarget = spyOn(lumine.workspaceDrops, "addTarget").and.callThrough();
    treeView = new TreeView({});

    const registration = addTarget.calls.all().find((call) => call.args[0] === treeView.element);
    expect(registration?.args[1]).toEqual(
      jasmine.objectContaining({
        surface: "tree-view",
        allowPaneFallback: true,
      }),
    );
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

    expect(treeView.getSelectedEntries()).toEqual(treeView.visibleRows);
    expect(treeView.selectedEntry()).toBe(previouslyFocused);
    expect(treeView.list).toHaveClass("multi-select");
  });

  it("binds the platform Select All shortcut in the tree", () => {
    treeView = new TreeView({});
    const keymapPath = path.join(__dirname, "..", "keymaps", "main.json");
    lumine.keymaps.loadKeymap(keymapPath);

    try {
      const bindings = lumine.keymaps.findKeyBindings({
        target: treeView.element,
        command: "core:select-all",
      });
      const keystroke = process.platform === "darwin" ? "cmd-a" : "ctrl-a";
      expect(bindings.map((binding) => binding.keystrokes)).toContain(keystroke);
    } finally {
      lumine.keymaps.removeBindingsFromSource(keymapPath);
    }
  });

  it("reports long-running cross-volume moves through the busy service", () => {
    treeView = new TreeView({});
    const provider = {
      add: jasmine.createSpy("add"),
      changeTitle: jasmine.createSpy("changeTitle"),
      dispose: jasmine.createSpy("dispose"),
    };
    treeView.setBusySignal({ create: () => provider });
    const sourcePath = path.join("root", "large.bin");

    treeView.beginOperationStatus({ id: 7, operation: "move", sourcePath });
    expect(provider.add).toHaveBeenCalledWith("tree-view: Moving large.bin");

    treeView.updateOperationStatus({ id: 7, phase: "copying-to-move" });
    expect(provider.changeTitle).toHaveBeenCalledWith(
      "tree-view: Copying to move large.bin",
      "tree-view: Moving large.bin",
    );

    treeView.finishOperationStatus();
    expect(provider.dispose).toHaveBeenCalled();
  });

  it("uses one visibility delay across every job in a queue", () => {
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
    spyOn(treeView.fileOperationProcess, "getOperations").and.callFake(() => operations);

    treeView.beginOperationStatus(first);
    treeView.fileOperationQueueChanged(operations);
    advanceClock(100);
    expect(treeView.operationStatus.hidden).toBe(true);

    operations = [second];
    treeView.finishOperationStatus();
    second.state = "running";
    treeView.beginOperationStatus(second);
    treeView.fileOperationQueueChanged(operations);

    advanceClock(149);
    expect(treeView.operationStatus.hidden).toBe(true);
    advanceClock(1);
    expect(treeView.operationStatus.hidden).toBe(false);
    expect(treeView.operationStatus.textContent).toContain("second.bin");
    expect(treeView.operationStatus.textContent).not.toContain("Copying");
  });

  it("never shows the panel when the whole queue finishes within its delay", () => {
    treeView = new TreeView({});
    const first = { id: 1, operation: "copy", sourcePath: path.join("root", "first.bin") };
    const second = { id: 2, operation: "copy", sourcePath: path.join("root", "second.bin") };
    let operations = [first, second];
    spyOn(treeView.fileOperationProcess, "getOperations").and.callFake(() => operations);

    treeView.beginOperationStatus(first);
    treeView.fileOperationQueueChanged(operations);
    advanceClock(100);
    operations = [second];
    treeView.finishOperationStatus();
    treeView.beginOperationStatus(second);
    advanceClock(100);
    operations = [];
    treeView.finishOperationStatus();
    advanceClock(100);

    expect(treeView.operationStatus.hidden).toBe(true);
    expect(treeView.operationList.childElementCount).toBe(0);
  });

  it("renders the current operation and queue with cancel buttons", () => {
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
    spyOn(treeView.fileOperationProcess, "getOperations").and.returnValue([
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
    ]);
    spyOn(treeView.fileOperationProcess, "getQueueProgress").and.returnValue({
      completed: 0,
      total: 2,
    });
    spyOn(treeView.fileOperationProcess, "cancel").and.returnValue(true);
    const dispatch = spyOn(lumine.commands, "dispatch");

    treeView.showOperationStatus();

    const rows = treeView.operationStatus.querySelectorAll(".tree-view-operation-row");
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain("large.bin");
    expect(rows[0].textContent).not.toContain("Copying");
    expect(rows[0].querySelector(".tree-view-operation-indicator")).toHaveClass(
      "loading-spinner-tiny",
    );
    expect(rows[0].lastElementChild).toHaveClass("tree-view-operation-indicator");
    expect(rows[0].querySelector(".tree-view-operation-kind")).toHaveClass("icon-clippy");
    expect(rows[1].textContent).toBe("next.bin");
    expect(rows[1].querySelector(".tree-view-operation-indicator")).toBeNull();
    expect(rows[1].querySelector(".tree-view-operation-kind")).toHaveClass("icon-diff-renamed");
    expect(treeView.operationProgressLabel.textContent).toBe("0 / 2");
    expect(treeView.operationProgress.max).toBe(2);
    expect(treeView.operationProgress.value).toBe(0);

    const pauseButton = treeView.operationPauseButton;
    const clearButton = treeView.operationClearButton;
    expect(pauseButton).toHaveClass("icon-playback-pause");
    expect(clearButton).toHaveClass("icon-trashcan");
    pauseButton.click();
    clearButton.click();
    expect(dispatch).toHaveBeenCalledWith(lumine.workspace.getElement(), "tree-view:pause-queue");
    expect(dispatch).toHaveBeenCalledWith(lumine.workspace.getElement(), "tree-view:clear-queue");

    expect(treeView.operationStatus.querySelector(".tree-view-operation-cancel")).toBeNull();
    expect(rows[0]).toHaveClass("is-cancellable");
    expect(rows[0].getAttribute("role")).toBe("button");
    rows[0].click();
    rows[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(treeView.fileOperationProcess.cancel).toHaveBeenCalledWith(1);
    expect(treeView.fileOperationProcess.cancel).toHaveBeenCalledWith(2);

    treeView.fileOperationProcess.queuePaused = true;
    treeView.renderOperationStatus();
    const resumeButton = treeView.operationPauseButton;
    expect(resumeButton).toBe(pauseButton);
    expect(resumeButton).toHaveClass("icon-playback-play");
    resumeButton.click();
    expect(dispatch).toHaveBeenCalledWith(lumine.workspace.getElement(), "tree-view:resume-queue");
  });

  it("keeps document retargeting isolated between queued moves", async () => {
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
    spyOn(treeView.fileOperationProcess, "run").and.callFake(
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
      expect(first.path).toBe(firstRename.newPath);
      expect(second.path).toBe(secondRename.oldPath);
      await conditionPromise(() => completions.has(secondRename.oldPath));
      completions.get(secondRename.oldPath)({ renames: [secondRename] });
      await secondMove;
      expect(second.path).toBe(secondRename.newPath);
    } finally {
      registrations.forEach((registration) => registration.dispose());
    }
  });

  it("keeps registered root sections before mounted project rows", () => {
    treeView = new TreeView({});
    const rebuildVisibleRows = spyOn(treeView, "rebuildVisibleRows").and.callThrough();
    const section = treeView.addSpecialRoot({
      name: "Recent",
      className: "recent",
      entryClassName: "recent-entry",
      iconClass: "icon-history",
      getEntries: () => [__filename],
    });

    expect(rebuildVisibleRows).toHaveBeenCalledTimes(1);
    expect(treeView.list.firstElementChild).toBe(section.element);
    expect(section.element.nextElementSibling).toBe(
      treeView.elementForTreeEntry(treeView.roots[0]),
    );
    expect(
      treeView.elementForTreeEntry(section.root).querySelectorAll(".tree-view-indent-guide").length,
    ).toBe(0);
    expect(
      treeView.elementForTreeEntry(section.entries[0]).querySelectorAll(".tree-view-indent-guide")
        .length,
    ).toBe(1);
  });

  it("refreshes all registered sections before rebuilding the rows once", () => {
    treeView = new TreeView({});
    const sections = ["Recent", "Favourites"].map((name) =>
      treeView.addSpecialRoot({
        name,
        className: name.toLowerCase(),
        getEntries: () => [__filename],
      }),
    );
    const updates = sections.map((section) => spyOn(section, "refreshEntries").and.callThrough());
    const render = spyOn(treeView, "rebuildVisibleRows").and.callThrough();
    treeView.refreshSpecialRoots();
    for (const update of updates) expect(update).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);
    for (const section of sections) {
      const entry = section.entries[0];
      expect(treeView.elementForTreeEntry(entry).parentElement).toBe(section.element);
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
      expect(treeView.getSelectedEntries()).toEqual([section.entries[0]]);
      return section;
    }

    // A closed section keeps its entries registered, so nothing drops them out
    // of the selection on its own — the selection would stay on a row that is
    // no longer rendered, and every command reading it would act on that row.
    it("hands the selection to the section root when it collapses", () => {
      const section = sectionWithSelectedEntry();

      section.collapse();

      expect(treeView.selectedEntries.has(section.entries[0])).toBe(false);
      expect(treeView.getSelectedEntries()).toEqual([section.root]);
      expect(treeView.lastFocusedEntry).toBe(section.root);
    });

    it("falls back to a project row when the section itself is hidden", () => {
      const section = sectionWithSelectedEntry();

      section.toggleVisible();

      expect(treeView.selectedEntries.has(section.entries[0])).toBe(false);
      expect(treeView.getSelectedEntries()).toEqual([treeView.roots[0]]);
    });

    it("leaves a selection outside the section alone", () => {
      const section = sectionWithSelectedEntry();
      treeView.selectEntry(treeView.roots[0]);

      section.collapse();

      expect(treeView.getSelectedEntries()).toEqual([treeView.roots[0]]);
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

      expect(pinned.kind).toBe("directory");
      expect(pinned.special).toBe(true);
      expect(pinned.section).toBe(section);

      await pinned.expand();

      expect(pinned.isExpanded).toBe(true);
      expect(pinned.children.length).toBeGreaterThan(0);
      const child = pinned.children.find((entry) => entry.name === path.basename(__filename));
      expect(child).toBeDefined();
      // Only the pinned row is virtual — everything under it is an ordinary
      // entry that renames and deletes like any other.
      expect(child.special).toBe(false);
      expect(child.section).toBe(section);
      expect(child.entryClassName).toBe("recent-entry");
    });

    it("leaves the project copy of a pinned path as the one to reveal", async () => {
      const section = register();
      await section.entries[0].expand();

      const found = treeView.treeEntryForPath(specDirectory);

      expect(found).not.toBe(section.entries[0]);
      expect(found.section).toBeNull();
    });

    it("renders the rows it reveals inside the section's own list", async () => {
      const section = register();
      await section.entries[0].expand();
      treeView.rebuildVisibleRows();

      const child = section.entries[0].children[0];
      expect(treeView.elementForTreeEntry(child).parentElement).toBe(section.element);
    });

    it("stays open across a refresh that leaves its path alone", async () => {
      const section = register();
      const pinned = section.entries[0];
      await pinned.expand();

      entries = [specDirectory, __filename];
      section.refresh();

      expect(section.entries[0]).toBe(pinned);
      expect(pinned.isExpanded).toBe(true);
      expect(section.entries[1].kind).toBe("file");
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

      expect(rebuilt.entries[0].item.expansionState.isExpanded).toBe(true);
    });

    it("drops a path that is gone and re-reads one whose kind changed", () => {
      const section = register();
      const first = section.entries[0];

      entries = [path.join(specDirectory, "does-not-exist")];
      section.refresh();

      expect(section.entries.length).toBe(1);
      expect(section.entries[0]).not.toBe(first);
      expect(section.entries[0].kind).toBe("file");
      expect(section.entries[0].exists).toBe(false);
      expect(treeView.treeEntries.has(first)).toBe(false);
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

    const prepareOpenEditorRemoval = async () => {
      const editor = await lumine.workspace.open(__filename);
      treeView = new TreeView({});
      const entry = {
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => __filename,
      };
      spyOn(treeView, "hasFocus").and.returnValue(true);
      spyOn(treeView, "selectedPaths").and.returnValue([__filename]);
      spyOn(treeView, "getSelectedEntries").and.returnValue([entry]);
      spyOn(treeView, "updateRoots");
      spyOn(lumine.window, "confirm").and.returnValue(Promise.resolve(0));
      spyOn(lumine.shell, "trashItem").and.returnValue(Promise.resolve());
      return editor;
    };

    it("trashes an ordinary entry through the shell service", async () => {
      treeView = new TreeView({});
      const entry = {
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => __filename,
      };
      spyOn(treeView, "hasFocus").and.returnValue(true);
      spyOn(treeView, "selectedPaths").and.returnValue([__filename]);
      spyOn(treeView, "getSelectedEntries").and.returnValue([entry]);
      spyOn(treeView, "updateRoots");
      spyOn(lumine.window, "confirm").and.returnValue(Promise.resolve(0));
      spyOn(lumine.shell, "trashItem").and.returnValue(Promise.resolve());

      await treeView.removeSelectedEntries();

      expect(lumine.window.confirm).toHaveBeenCalled();
      expect(lumine.shell.trashItem).toHaveBeenCalledWith(__filename);
    });

    it("leaves editor closing to the workspace file-state observer", async () => {
      lumine.config.set("core.closeDeletedFileTabs", true);
      const editor = await prepareOpenEditorRemoval();

      await treeView.removeSelectedEntries();

      expect(editor.isDestroyed()).toBe(false);
    });

    it("lists up to five selected paths in the trash confirmation", async () => {
      treeView = new TreeView({});
      const selectedPaths = Array.from({ length: 5 }, (_, index) =>
        path.join(__dirname, `selected-${index}`),
      );
      const selectedEntries = selectedPaths.map((selectedPath) => ({
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => selectedPath,
      }));
      spyOn(treeView, "hasFocus").and.returnValue(true);
      spyOn(treeView, "selectedPaths").and.returnValue(selectedPaths);
      spyOn(treeView, "getSelectedEntries").and.returnValue(selectedEntries);
      spyOn(lumine.window, "confirm").and.returnValue(Promise.resolve(1));

      await treeView.removeSelectedEntries();

      expect(lumine.window.confirm).toHaveBeenCalledWith({
        message: "Are you sure you want to delete the selected items?",
        detail: `You are deleting:\n${selectedPaths.join("\n")}`,
        buttons: ["Move to Trash", "Cancel"],
      });
    });

    it("shows only the item count above the trash confirmation path limit", async () => {
      treeView = new TreeView({});
      const selectedPaths = Array.from({ length: 6 }, (_, index) =>
        path.join(__dirname, `selected-${index}`),
      );
      const selectedEntries = selectedPaths.map((selectedPath) => ({
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => selectedPath,
      }));
      spyOn(treeView, "hasFocus").and.returnValue(true);
      spyOn(treeView, "selectedPaths").and.returnValue(selectedPaths);
      spyOn(treeView, "getSelectedEntries").and.returnValue(selectedEntries);
      spyOn(lumine.window, "confirm").and.returnValue(Promise.resolve(1));

      await treeView.removeSelectedEntries();

      expect(lumine.window.confirm).toHaveBeenCalledWith({
        message: "Are you sure you want to delete 6 items?",
        buttons: ["Move to Trash", "Cancel"],
      });
    });

    it("skips the trash confirmation when configured", async () => {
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
        spyOn(treeView, "hasFocus").and.returnValue(true);
        spyOn(treeView, "selectedPaths").and.returnValue([selectedPath]);
        spyOn(treeView, "getSelectedEntries").and.returnValue([entry]);
        spyOn(treeView, "updateRoots");
        spyOn(lumine.window, "confirm");
        spyOn(lumine.shell, "trashItem").and.returnValue(Promise.resolve());

        await treeView.removeSelectedEntries();

        expect(lumine.window.confirm).not.toHaveBeenCalled();
        expect(lumine.shell.trashItem).toHaveBeenCalledWith(selectedPath);
      } finally {
        fs.rmSync(temporaryPath, { recursive: true, force: true });
      }
    });

    it("does not trash a replacement that appears while delete is being prepared", async () => {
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
      spyOn(treeView, "hasFocus").and.returnValue(true);
      spyOn(treeView, "selectedPaths").and.returnValue([selectedPath]);
      spyOn(treeView, "getSelectedEntries").and.returnValue([entry]);
      spyOn(lumine.shell, "trashItem").and.returnValue(Promise.resolve());
      treeView.fileOperationEvents = {
        will: jasmine.createSpy("will").and.callFake(() => {
          fs.rmSync(selectedPath);
          fs.mkdirSync(selectedPath);
          return true;
        }),
        did: jasmine.createSpy("did"),
      };

      await treeView.removeSelectedEntries();

      expect(lumine.shell.trashItem).not.toHaveBeenCalled();
      expect(fs.statSync(selectedPath).isDirectory()).toBe(true);
      expect(treeView.fileOperationEvents.did).not.toHaveBeenCalled();
      fs.rmSync(temporaryPath, { recursive: true, force: true });
    });

    it("reports successful deletions once after every selected path settles", async () => {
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
      spyOn(treeView, "hasFocus").and.returnValue(true);
      spyOn(treeView, "selectedPaths").and.returnValue(paths);
      spyOn(treeView, "getSelectedEntries").and.returnValue(entries);
      spyOn(lumine.shell, "trashItem").and.callFake((selectedPath) =>
        selectedPath === paths[0] ? Promise.resolve() : Promise.reject(new Error("failed")),
      );
      treeView.fileOperationEvents = {
        will: jasmine.createSpy("will").and.resolveTo(true),
        did: jasmine.createSpy("did").and.resolveTo(),
      };

      await treeView.removeSelectedEntries();

      expect(treeView.fileOperationEvents.did.calls.count()).toBe(1);
      expect(treeView.fileOperationEvents.did).toHaveBeenCalledWith("didDelete", {
        paths: [paths[0]],
        entries: [{ path: paths[0], isDirectory: false }],
      });
      fs.rmSync(temporaryPath, { recursive: true, force: true });
    });

    it("retains each path and cause when synchronous and asynchronous trash operations fail", async () => {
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
        spyOn(treeView, "hasFocus").and.returnValue(true);
        spyOn(treeView, "selectedPaths").and.returnValue(paths);
        spyOn(treeView, "getSelectedEntries").and.returnValue(entries);
        spyOn(treeView.emitter, "emit").and.callThrough();
        spyOn(lumine.notifications, "addError");
        spyOn(lumine.shell, "trashItem").and.callFake((selectedPath) => {
          if (selectedPath === paths[0]) throw errors[0];
          return Promise.reject(errors[1]);
        });

        await treeView.removeSelectedEntries();

        expect(lumine.notifications.addError).toHaveBeenCalledOnceWith(
          "Failed to move 2 entries to Trash",
          {
            description: treeView.formatTrashEnabledMessage(),
            detailCollapsed: true,
            detail: `Path: ${paths[0]}\n${errors[0].message}\n\nPath: ${paths[1]}\n${errors[1].message}`,
            dismissable: true,
          },
        );
        for (const selectedPath of paths) {
          expect(treeView.emitter.emit).toHaveBeenCalledWith("delete-entry-failed", {
            pathToDelete: selectedPath,
          });
          expect(fs.existsSync(selectedPath)).toBe(true);
        }
      } finally {
        fs.rmSync(temporaryPath, { recursive: true, force: true });
      }
    });

    it("hands the pinned paths to the section instead of deleting them", async () => {
      const onRemove = jasmine.createSpy("onRemove");
      treeView = new TreeView({});
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
        onRemove,
      });
      spyOn(treeView, "hasFocus").and.returnValue(true);
      spyOn(lumine.window, "confirm");
      treeView.selectEntry(section.entries[0]);

      await treeView.removeSelectedEntries();

      expect(onRemove).toHaveBeenCalledWith([__filename]);
      // The path itself is never handed to the delete machinery.
      expect(lumine.window.confirm).not.toHaveBeenCalled();
    });

    it("does nothing for the section header, which is not a path", async () => {
      const onRemove = jasmine.createSpy("onRemove");
      treeView = new TreeView({});
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
        onRemove,
      });
      spyOn(treeView, "hasFocus").and.returnValue(true);
      spyOn(lumine.window, "confirm");
      treeView.selectEntry(section.root);

      await treeView.removeSelectedEntries();

      expect(onRemove).not.toHaveBeenCalled();
      expect(lumine.window.confirm).not.toHaveBeenCalled();
    });
  });

  describe("dropping onto a root section", () => {
    it("hands the dropped paths to the section that owns the header", async () => {
      const onDrop = jasmine.createSpy("onDrop");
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

      expect(onDrop).toHaveBeenCalledWith(["/dropped.js"]);
    });
  });

  describe("revealing a path", () => {
    it("mounts the whole collapsed path once before its directory watchers settle", async () => {
      treeView = new TreeView({});
      const target = path.join(__dirname, path.basename(__filename));
      const projectPath = path.resolve(__dirname, "..");
      await treeView.roots[0].expand();
      treeView.roots[0].collapse(true);

      let releaseWatch;
      const watchGate = new Promise((resolve) => {
        releaseWatch = resolve;
      });
      const watchedPaths = [];
      spyOn(Directory.prototype, "watch").and.callFake(function () {
        watchedPaths.push(this.path);
        return watchGate;
      });
      const render = spyOn(treeView, "renderVisibleRows").and.callThrough();
      let revealedRow;
      const scroll = spyOn(treeView, "scrollToEntry").and.callFake((entry) => {
        revealedRow = treeView.elementForTreeEntry(entry);
      });

      const revealPromise = treeView.revealPath(target, { show: false, focus: false });
      const settled = jasmine.createSpy("settled");
      revealPromise.then(settled, settled);

      try {
        await conditionPromise(() => watchedPaths.length === 2 && scroll.calls.any());

        expect(watchedPaths).toEqual([projectPath, __dirname]);
        expect(render).toHaveBeenCalledTimes(1);
        expect(revealedRow).toBeTruthy();
        expect(revealedRow).toBe(treeView.entryForPath(target));
        expect(treeView.selectedEntry()?.getPath()).toBe(target);
        expect(scroll).toHaveBeenCalledOnceWith(treeView.selectedEntry(), true);
        expect(settled).not.toHaveBeenCalled();
      } finally {
        releaseWatch();
        await Promise.allSettled([revealPromise]);
      }
      expect(await revealPromise).toBe("revealed");

      expect(settled).toHaveBeenCalled();
    });

    it("leaves the last reveal selected when two watcher sets settle in reverse order", async () => {
      treeView = new TreeView({});
      await treeView.roots[0].expand();

      const firstDirectoryPath = __dirname;
      const firstTarget = path.join(firstDirectoryPath, path.basename(__filename));
      const secondDirectoryPath = path.resolve(__dirname, "..", "lib");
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
      spyOn(Directory.prototype, "watch").and.callFake(function () {
        watchedPaths.push(this.path);
        if (this.path === firstDirectoryPath) return firstWatchGate;
        if (this.path === secondDirectoryPath) return secondWatchGate;
        return Promise.resolve();
      });
      spyOn(treeView, "scrollToEntry");

      const firstReveal = treeView.revealPath(firstTarget, { show: false, focus: false });
      await conditionPromise(
        () =>
          watchedPaths.includes(firstDirectoryPath) &&
          treeView.selectedEntry()?.getPath() === firstTarget,
      );
      const secondReveal = treeView.revealPath(secondTarget, { show: false, focus: false });
      const firstSettled = jasmine.createSpy("first settled");
      const secondSettled = jasmine.createSpy("second settled");
      firstReveal.then(firstSettled, firstSettled);
      secondReveal.then(secondSettled, secondSettled);

      try {
        await conditionPromise(
          () =>
            watchedPaths.includes(secondDirectoryPath) &&
            treeView.selectedEntry()?.getPath() === secondTarget,
        );

        expect(watchedPaths).toEqual([firstDirectoryPath, secondDirectoryPath]);
        expect(treeView.selectedEntry()?.getPath()).toBe(secondTarget);
        expect(firstSettled).not.toHaveBeenCalled();
        expect(secondSettled).not.toHaveBeenCalled();

        releaseSecondWatch();
        await flushMicrotasks();

        expect(secondSettled).toHaveBeenCalled();
        expect(firstSettled).not.toHaveBeenCalled();
        expect(treeView.selectedEntry()?.getPath()).toBe(secondTarget);
      } finally {
        releaseSecondWatch();
        releaseFirstWatch();
        await Promise.allSettled([firstReveal, secondReveal]);
      }
      expect(await Promise.all([firstReveal, secondReveal])).toEqual(["cancelled", "revealed"]);

      expect(treeView.selectedEntry()?.getPath()).toBe(secondTarget);
      expect(treeView.scrollToEntry.calls.mostRecent().args[0].getPath()).toBe(secondTarget);
    });

    it("reveals another file under the same root while an older reveal is still loading", async () => {
      treeView = new TreeView({});
      await treeView.roots[0].expand();
      treeView.roots[0].collapse(true);
      treeView.selectEntry(treeView.roots[0]);
      const firstTarget = __filename;
      const secondTarget = path.resolve(__dirname, "..", "lib", "tree-view.js");
      let releaseLoad;
      const loadGate = new Promise((resolve) => {
        releaseLoad = resolve;
      });
      const reloadAsync = Directory.prototype.reloadAsync;
      spyOn(Directory.prototype, "reloadAsync").and.callFake(function (options) {
        if (this.path === __dirname) return loadGate.then(() => reloadAsync.call(this, options));
        return reloadAsync.call(this, options);
      });
      spyOn(treeView, "scrollToEntry");
      const firstReveal = treeView.revealPath(firstTarget, { show: false, focus: false });
      try {
        await conditionPromise(() => treeView.treeEntryForPath(__dirname)?.isExpanded);
        expect(treeView.entryForPath(__dirname)).toBeUndefined();
        treeView.expandDirectory();
        treeView.moveDown();
        expect(treeView.selectedEntry()).toBe(treeView.roots[0]);
        expect(await treeView.revealPath(secondTarget, { show: false, focus: false })).toBe(
          "revealed",
        );
        expect(treeView.selectedEntry()?.getPath()).toBe(secondTarget);
        expect(treeView.entryForPath(secondTarget)).toBeDefined();
      } finally {
        releaseLoad();
        expect(await firstReveal).toBe("cancelled");
      }
      expect(treeView.entryForPath(firstTarget)).toBeDefined();
      expect(treeView.selectedEntry()?.getPath()).toBe(secondTarget);
      expect(treeView.scrollToEntry.calls.mostRecent().args[0].getPath()).toBe(secondTarget);
    });

    it("selects a directory it reveals rather than only expanding it", async () => {
      treeView = new TreeView({});

      await treeView.revealPath(__dirname);

      expect(treeView.selectedEntry()?.getPath()).toBe(__dirname);
      expect(treeView.selectedEntry()?.isExpanded).toBe(true);
    });

    it("preserves a click made while a revealed directory is loading", async () => {
      treeView = new TreeView({});
      await treeView.roots[0].expand();
      let releaseLoad;
      const loadGate = new Promise((resolve) => {
        releaseLoad = resolve;
      });
      const reloadAsync = Directory.prototype.reloadAsync;
      spyOn(Directory.prototype, "reloadAsync").and.callFake(function (options) {
        if (this.path === __dirname) return loadGate.then(() => reloadAsync.call(this, options));
        return reloadAsync.call(this, options);
      });
      const revealing = treeView.revealPath(__filename, { show: false, focus: false });
      const clicked = treeView.treeEntryForPath(path.resolve(__dirname, "..", "lib"));
      try {
        await conditionPromise(() => treeView.treeEntryForPath(__dirname)?.isExpanded);
        treeView.selectEntry(clicked);
      } finally {
        releaseLoad();
        expect(await revealing).toBe("cancelled");
      }
      expect(treeView.selectedEntry()).toBe(clicked);
    });

    it("leaves a newly created directory closed when revealing it", async () => {
      treeView = new TreeView({});
      await treeView.roots[0].expand();
      treeView.roots[0].collapse(true);

      await treeView.revealCreatedPath(__dirname);

      expect(treeView.roots[0].isExpanded).toBe(true);
      expect(treeView.selectedEntry()?.getPath()).toBe(__dirname);
      expect(treeView.selectedEntry()?.isExpanded).toBe(false);
    });

    it("centres the row when a reveal was asked for", async () => {
      treeView = new TreeView({});
      spyOn(treeView, "scrollToEntry");

      await treeView.revealPath(__filename);

      expect(treeView.scrollToEntry.calls.mostRecent().args[1]).toBe(true);
    });

    it("scrolls to the nearest edge when the caller says so", async () => {
      treeView = new TreeView({});
      spyOn(treeView, "scrollToEntry");

      await treeView.revealPath(__filename, { center: false });

      expect(treeView.scrollToEntry.calls.mostRecent().args[1]).toBe(false);
    });
  });

  describe("revealing on its own, because auto reveal is on", () => {
    // The reveal follows the active pane item, so it runs on every tab switch
    // rather than on a request. Centring there hauls the tree around behind a
    // user who never asked it to move.
    it("scrolls no further than it takes to bring the row into view", async () => {
      treeView = new TreeView({});
      spyOn(treeView, "revealActiveFile");
      lumine.config.set("tree-view.autoReveal", true);

      await lumine.workspace.open(__filename);

      expect(treeView.revealActiveFile).toHaveBeenCalledWith({
        show: false,
        focus: false,
        center: false,
      });
    });

    it("reveals the replacement resource without changing the active item", async () => {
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
      spyOn(treeView, "selectActiveFile");
      spyOn(treeView, "revealActiveFile");
      lumine.config.set("tree-view.autoReveal", true);

      const oldURI = filePath;
      filePath = path.join(path.dirname(__filename), "replacement.png");
      emitter.emit("did-change-uri", { oldURI, newURI: filePath });

      expect(lumine.workspace.getCenter().getActivePaneItem()).toBe(item);
      expect(treeView.selectActiveFile).toHaveBeenCalled();
      expect(treeView.revealActiveFile).toHaveBeenCalledWith({
        show: false,
        focus: false,
        center: false,
      });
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

      expect(treeView.selectedPaths()).toEqual([__filename]);
    });
  });

  describe("copying the selected entry's path", () => {
    beforeEach(() => {
      spyOn(lumine.clipboard, "write");
    });

    it("copies the path the first time an entry is selected", () => {
      treeView = new TreeView({});
      const root = treeView.roots[0];

      treeView.selectEntry(root);
      treeView.copySelectedEntryPath();

      expect(lumine.clipboard.write).toHaveBeenCalledWith(root.getPath());
    });

    it("copies every selected path, one per line and in row order", async () => {
      treeView = new TreeView({});
      await treeView.revealPath(__filename);
      const file = treeView.selectedEntry();
      const root = treeView.roots[0];

      treeView.selectEntry(root);
      treeView.selectMultipleEntries(file);
      treeView.copySelectedEntryPath();

      expect(lumine.clipboard.write).toHaveBeenCalledWith(`${root.getPath()}\n${__filename}`);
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

      expect(lumine.clipboard.write).toHaveBeenCalledWith(
        path.join("spec", path.basename(__filename)),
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

      expect(lumine.clipboard.write).toHaveBeenCalledWith(__filename);
    });

    it("copies a path relative to the project folder holding it", async () => {
      treeView = new TreeView({});
      await treeView.revealPath(__filename);

      treeView.copySelectedEntryPath(true);

      expect(lumine.clipboard.write).toHaveBeenCalledWith(
        path.join("spec", path.basename(__filename)),
      );
    });

    it("leaves the clipboard alone for a project folder, which relativizes to nothing", () => {
      treeView = new TreeView({});

      treeView.selectEntry(treeView.roots[0]);
      treeView.copySelectedEntryPath(true);

      expect(lumine.clipboard.write).not.toHaveBeenCalled();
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

      expect(lumine.clipboard.write).not.toHaveBeenCalled();
    });
  });

  describe("expanding the selected entry", () => {
    beforeEach(() => {
      spyOn(lumine.workspace, "open").and.returnValue(Promise.resolve());
    });

    it("leaves a selected file closed", async () => {
      treeView = new TreeView({});
      await treeView.revealPath(__filename);
      const selectedFile = treeView.selectedEntry();

      lumine.commands.dispatch(treeView.element, "tree-view:expand-item");

      expect(treeView.selectedEntry()).toBe(selectedFile);
      expect(lumine.workspace.open).not.toHaveBeenCalled();
    });

    it("still delegates a selected directory to its expand behavior", () => {
      treeView = new TreeView({});
      const root = treeView.roots[0];
      treeView.selectEntry(root);
      spyOn(treeView, "expandDirectory").and.callThrough();

      lumine.commands.dispatch(treeView.element, "tree-view:expand-item");

      expect(treeView.expandDirectory).toHaveBeenCalled();
    });
  });

  describe("the context menu of a project folder", () => {
    let pack, disposable;

    const openMenu = () => {
      const packagePath = path.resolve(__dirname, "..");
      pack = lumine.packages.loadPackage(packagePath);
      expect(pack.path).toBe(packagePath);
      const [, menu] = pack.menus.find(([menuPath]) => menuPath.endsWith("main.jsonc"));
      disposable = lumine.contextMenu.add(menu["context-menu"]);

      treeView = new TreeView({});
      lumine.workspace.getLeftDock().getActivePane().getElement().appendChild(treeView.element);
      jasmine.attachToDOM(lumine.workspace.getElement());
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

      expect(labels(rootHeader)).toContain("Copy Full Path");
      expect(labels(rootHeader)).not.toContain("Copy Project Path");
      expect(labels(treeView.list)).toContain("Copy Project Path");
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
      for (const label of project) expect(at(label)).toBeGreaterThan(-1);
      expect(project.map(at)).toEqual(project.map((_, i) => at(project[0]) + i));

      expect(shown).not.toContain("Open in New Window");
      expect(shown).not.toContain("Open in Detached Window");
      expect(shown).not.toContain("Open in This Window");
      expect(at("Add Project Folder…")).toBeGreaterThan(at("Paste"));
      expect(at("Copy Full Path")).toBeLessThan(at("Add Project Folder…"));
    });

    it("keeps path items before project actions without old window actions", () => {
      openMenu();
      const shown = labels(treeView.list);
      const at = (label) => shown.indexOf(label);

      expect(shown).not.toContain("Open in New Window");
      expect(shown).not.toContain("Open in Detached Window");
      expect(shown).not.toContain("Open in This Window");
      expect(at("Add Project Folder…")).toBeGreaterThan(at("Paste"));
      expect(at("Copy Full Path")).toBeLessThan(at("Add Project Folder…"));
      expect(at("Copy Project Path")).toBe(at("Copy Full Path") + 1);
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
      expect(fileLabels).not.toContain("Open in New Window");
      expect(fileLabels).not.toContain("Open in Detached Window");
      expect(fileLabels).not.toContain("Open in This Window");
      expect(labels(treeView.elementForTreeEntry(treeView.roots[0]))).not.toContain(
        "Open in Detached Window",
      );
      expect(splits(fileRow).map((item) => item.label)).toEqual([
        "Split Up",
        "Split Down",
        "Split Left",
        "Split Right",
      ]);
      expect(splits(fileRow).every((item) => item.submenu == null)).toBe(true);

      // A folder cannot be opened into a pane, so it is offered nothing.
      expect(splits(treeView.elementForTreeEntry(treeView.roots[0]))).toEqual([]);
    });

    // The commands read the whole selection, so the menu that only appears
    // for a whole selection has to offer them.
    it("offers both path items to a multiple selection", () => {
      openMenu();
      treeView.showMultiSelectMenu();
      const shown = labels(treeView.list);

      expect(shown).toContain("Copy Full Path");
      expect(shown.indexOf("Copy Project Path")).toBe(shown.indexOf("Copy Full Path") + 1);
      // Still the multi-select menu, not the single-entry one.
      expect(shown).not.toContain("Rename");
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
      expect(treeView.list).toHaveClass("special-select");

      treeView.selectEntry(treeView.roots[0]);
      treeView.showFullMenu();
      expect(treeView.list).not.toHaveClass("special-select");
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

  it("updates row heights only when the metric probes change", () => {
    const treeView = stickyHarness();
    treeView.rowMetrics = { isConnected: true };
    treeView.regularRowHeight = 24;
    treeView.rootRowHeight = 32;
    treeView.regularRowMetricsProbe = {
      getBoundingClientRect: jasmine.createSpy().and.returnValue({ height: 24 }),
    };
    treeView.rootHeaderMetricsProbe = {
      getBoundingClientRect: jasmine.createSpy().and.returnValue({ height: 32 }),
    };

    expect(treeView.measureRowHeights()).toBe(false);

    treeView.regularRowMetricsProbe.getBoundingClientRect.and.returnValue({ height: 28 });
    treeView.rootHeaderMetricsProbe.getBoundingClientRect.and.returnValue({ height: 36 });
    expect(treeView.measureRowHeights()).toBe(true);
    expect(treeView.regularRowHeight).toBe(28);
    expect(treeView.rootRowHeight).toBe(36);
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

    expect(views.map((view) => view.indentGuides.children.length)).toEqual([0, 1, 2, 1]);
    for (const view of views) view.destroy();
  });

  it("pins directories only after scrolling past the root's original position", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    const components = entry(treeView, "components", "directory", source);
    entry(treeView, "button.js", "file", components);
    layout(treeView, [root]);

    expect(treeView.collectStickyHeaderEntries()).toEqual([]);

    treeView.scrollPosition.top = 1;
    expect(treeView.collectStickyHeaderEntries().map((row) => row.name)).toEqual([
      "root",
      "source",
      "components",
    ]);

    treeView.scrollPosition.top = 0;
    expect(treeView.collectStickyHeaderEntries()).toEqual([]);
  });

  it("unpins a directory exactly when its final descendant leaves its sticky slot", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const directory = entry(treeView, "source", "directory", root);
    entry(treeView, "last.js", "file", directory);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 47;
    expect(treeView.collectStickyHeaderEntries().map((row) => row.name)).toEqual([
      "root",
      "source",
    ]);

    treeView.scrollPosition.top = 48;
    expect(treeView.collectStickyHeaderEntries().map((row) => row.name)).toEqual(["root"]);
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
    expect(before.rows.map(({ entry, top }) => [entry.name, top])).toEqual([
      ["root", 0],
      ["source", 32],
    ]);
    expect(before.height).toBe(56);

    treeView.scrollPosition.top = 24;
    expect(treeView.collectStickyHeaderEntries()).toEqual([root]);
    expect(treeView.getStickyHeaderLayout().height).toBe(32);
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
      expect(treeView.collectStickyHeaderEntries()).withContext(mode).toEqual([]);
      treeView.scrollPosition.top = 23;
      expect(treeView.collectStickyHeaderEntries()).withContext(mode).toEqual([first]);
      expect(treeView.getStickyHeaderLayout().rows[0].top).toBe(0);

      treeView.scrollPosition.top = 24;
      expect(treeView.collectStickyHeaderEntries()).withContext(mode).toEqual([]);
      treeView.scrollPosition.top = second.top + 1;
      expect(treeView.collectStickyHeaderEntries()).withContext(mode).toEqual([second]);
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
    expect(treeView.stickyHeaderEntries).toEqual([root, documents]);
    expect(treeView.stickyHeaderList.style.height).toBe("44px");
    expect(treeView.stickyHeaderList.lastElementChild.style.top).toBe("20px");

    treeView.stickyHeaderExitBehavior = "unpin";
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    expect(treeView.stickyHeaderEntries).toEqual([root]);
    expect(treeView.stickyHeaderList.style.height).toBe("32px");
    expect(treeView.stickyHeaderList.firstElementChild).toBe(rootElement);

    treeView.stickyHeaderExitBehavior = "slide";
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    expect(treeView.stickyHeaderEntries).toEqual([root, documents]);
    expect(treeView.stickyHeaderList.style.height).toBe("44px");
    expect(treeView.stickyHeaderList.firstElementChild).toBe(rootElement);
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
        expect(pinned).withContext(`${behavior}, scrollTop=${top}`).not.toContain(assets);
        expect(pinned).withContext(`${behavior}, scrollTop=${top}`).not.toContain(report);
      }
    }

    treeView.scrollPosition.top = 15;
    expect(treeView.collectStickyHeaderEntries()).toEqual([root, folder]);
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
        expect(treeView.collectStickyHeaderEntries()).withContext(mode).toEqual([]);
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
    expect(treeView.stickyHeaderEntries).toEqual([root, folder, assets]);

    assets.children = [];
    layout(treeView, [root]);
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());

    expect(treeView.stickyHeaderEntries).toEqual([root, folder]);
    expect(treeView.stickyHeaderList.firstElementChild).toBe(rootElement);
    expect(treeView.stickyHeaderList.style.height).toBe("56px");
    expect(assets.views.size).toBe(0);

    entry(treeView, "restored.png", "file", assets);
    layout(treeView, [root]);
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    expect(treeView.stickyHeaderEntries).toEqual([root, folder, assets]);

    assets.isExpanded = false;
    layout(treeView, [root]);
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    expect(treeView.stickyHeaderEntries).toEqual([root, folder]);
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

    expect(treeView.stickyHeaderList.children.length).toBe(2);
    expect(
      Array.from(
        treeView.stickyHeaderList.children,
        (row) => row.querySelectorAll(".tree-view-indent-guide").length,
      ),
    ).toEqual([0, 1]);
    expect(treeView.stickyHeaderList.children[1].style.top).toBe("31px");
    expect(treeView.stickyHeaderList.children[0].style.zIndex).toBe("2");
    expect(treeView.stickyHeaderList.children[1].style.zIndex).toBe("1");

    treeView.scrollPosition.top = 47;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    expect(treeView.stickyHeaderList.children[1].style.top).toBe("9px");

    treeView.scrollPosition.top = 48;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    expect(treeView.stickyHeaderList.children.length).toBe(1);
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

    expect(treeView.stickyHeaderList.children.length).toBe(2);
    expect(treeView.stickyHeaderList.children[1].style.top).toBe("20px");
    // The departing header's subtree ends 44px below the viewport top, so the
    // opaque list must end there too. At the summed 56px, a dead band below
    // the pushed header blankets the top of the sibling row sliding in — one
    // band per simultaneously departing header.
    expect(treeView.stickyHeaderList.style.height).toBe("44px");
    treeView.clearStickyHeaderViews();
  });

  it("uses the visible sticky boundary when keeping a following row in view", () => {
    const treeView = stickyHarness();
    treeView.scrollportHeight = 80;
    treeView.updateStickyHeaderOverlay = jasmine.createSpy("updateStickyHeaderOverlay");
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

    expect(treeView.scrollPosition.top).toBe(60);
  });

  it("switches roots from logical row boundaries without reading layout geometry", () => {
    const treeView = stickyHarness();
    const first = entry(treeView, "first", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", first);
    const second = entry(treeView, "second", "directory", null, { projectRoot: true });
    entry(treeView, "two.js", "file", second);
    layout(treeView, [first, second]);

    treeView.scrollPosition.top = second.top;
    expect(treeView.collectStickyHeaderEntries()).toEqual([]);

    treeView.scrollPosition.top++;
    expect(treeView.collectStickyHeaderEntries().map((row) => row.name)).toEqual(["second"]);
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
    expect(treeView.stickyHeaderEntries).toEqual([root]);
    expect(treeView.stickyHeaderLayer.hidden).toBe(false);

    treeView.scrollPosition.top = 0;
    treeView.updateStickyHeaderOverlay();
    expect(treeView.stickyHeaderEntries).toEqual([]);
    expect(treeView.stickyHeaderList.children.length).toBe(0);
    expect(treeView.stickyHeaderLayer.hidden).toBe(true);

    treeView.scrollPosition.top = 1;
    treeView.scrollportHeight = treeView.rowTops.at(-1);
    treeView.updateStickyHeaderOverlay();
    expect(treeView.stickyHeaderEntries).toEqual([]);
    expect(treeView.stickyHeaderList.children.length).toBe(0);
    expect(treeView.stickyHeaderLayer.hidden).toBe(true);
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
    expect(treeView.stickyHeaderEntries).toEqual([root, source]);
    expect(treeView.stickyHeaderList).toHaveClass("selection-continues-below");

    treeView.selectedEntries.delete(readme);
    treeView.updateStickyHeaderOverlay();
    expect(treeView.stickyHeaderList).not.toHaveClass("selection-continues-below");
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

    expect(treeView.scrollPosition.top).toBe(88);
    expect(treeView.collectStickyHeaderEntries().map((row) => row.name)).toEqual(["second"]);
  });

  it("reveals the last row and pages within the content area above a horizontal overlay", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderMode = "none";
    treeView.scrollportHeight = 80;
    treeView.scrollEndInset = 10;
    treeView.updateStickyHeaderOverlay = jasmine.createSpy("updateStickyHeaderOverlay");
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    for (let index = 0; index < 10; index++) entry(treeView, `${index}.txt`, "file", root);
    layout(treeView, [root]);
    const last = treeView.visibleRows.at(-1);

    treeView.pageDown();
    expect(treeView.scrollPosition.top).toBe(70);
    treeView.pageUp();
    expect(treeView.scrollPosition.top).toBe(0);

    treeView.scrollToEntry(last, false);
    expect(treeView.scrollPosition.top + 70).toBe(last.top + last.height);
    expect(treeView.maxScrollTop()).toBe(treeView.rowTops.at(-1) + 10 - 80);
    treeView.setScrollTop(Infinity);
    expect(treeView.scrollPosition.top).toBe(treeView.maxScrollTop());

    // Gutter geometry reports no extra inset: clientHeight already excludes
    // its native reservation, so the model must not reserve it twice.
    treeView.scrollportHeight = 70;
    treeView.scrollEndInset = 0;
    expect(treeView.getContentViewportHeight()).toBe(70);
    expect(treeView.maxScrollTop()).toBe(treeView.rowTops.at(-1) - 70);

    // The scroll range still includes the whole physical inset when a tiny
    // scrollport is shorter than the rail itself.
    treeView.scrollportHeight = 5;
    treeView.scrollEndInset = 10;
    expect(treeView.getContentViewportHeight()).toBe(0);
    expect(treeView.maxScrollTop()).toBe(treeView.rowTops.at(-1) + 5);
  });

  it("keeps sticky context when only the overlay end inset makes the last row scrollable", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", root);
    layout(treeView, [root]);
    treeView.scrollportHeight = 60;
    treeView.scrollEndInset = 10;
    treeView.scrollPosition.top = 1;

    expect(treeView.maxScrollTop()).toBe(6);
    expect(treeView.collectStickyHeaderEntries()).toEqual([root]);
    treeView.scrollEndInset = 0;
    expect(treeView.maxScrollTop()).toBe(0);
    expect(treeView.collectStickyHeaderEntries()).toEqual([]);
  });

  it("does not retain an anchor whose former position was underneath the horizontal overlay", () => {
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
    treeView.reconcileFilteredSelection = jasmine.createSpy("reconcileFilteredSelection");
    treeView.renderVisibleRows = jasmine.createSpy("renderVisibleRows");
    treeView.updateSelectionSnapshot = jasmine.createSpy("updateSelectionSnapshot");
    treeView.updateStickyHeaderOverlay = jasmine.createSpy("updateStickyHeaderOverlay");
    treeView.scrollPosition.top = root.height;
    const survivor = root.children[3];
    expect(survivor.top - treeView.scrollPosition.top).toBe(72);

    root.children.splice(0, 3);
    treeView.rebuildVisibleRows();

    expect(treeView.scrollPosition.top).toBe(survivor.top);
    expect(treeView.scrollPosition.top).toBe(32);
  });

  it("takes the offset back from the scroller once the scrollport is real again", () => {
    const treeView = stickyHarness();
    const first = entry(treeView, "first", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", first);
    const second = entry(treeView, "second", "directory", null, { projectRoot: true });
    entry(treeView, "two.js", "file", second);
    layout(treeView, [first, second]);
    treeView.updateStickyHeaderOverlay = jasmine.createSpy("updateStickyHeaderOverlay");

    // What a dock hiding its item leaves behind: the scroll box was destroyed
    // and rebuilt at the top, and no scroll event announced it.
    treeView.scrollPosition = { top: second.top, left: 0 };
    let scrollportHeight = 0;
    Object.defineProperty(treeView.scroller, "clientHeight", {
      configurable: true,
      get: () => scrollportHeight,
    });
    treeView.refreshViewportMetrics();

    expect(treeView.scrollPosition.top).toBe(second.top);

    scrollportHeight = 80;
    treeView.refreshViewportMetrics();

    expect(treeView.scrollPosition.top).toBe(0);
    expect(treeView.collectStickyHeaderEntries()).toEqual([]);
  });

  it("updates immediately on scroll instead of waiting for another animation frame", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.visibleRows = [];
    const render = spyOn(treeView, "renderStickyHeaderEntries");
    const request = spyOn(window, "requestAnimationFrame").and.returnValue(42);
    spyOn(window, "cancelAnimationFrame");

    treeView.scheduleStickyHeadersUpdate();
    treeView.scheduleStickyHeadersUpdate();
    expect(request).toHaveBeenCalledTimes(1);
    treeView.updateStickyHeadersOnScroll();

    expect(window.cancelAnimationFrame).toHaveBeenCalledWith(42);
    expect(treeView.stickyHeaderUpdateFrame.pending).toBeFalse();
    request.calls.first().args[0]();
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("clips sticky paint to the scrollport before the scrollbar", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.contentWidth = 300;
    treeView.scrollportWidth = 284;
    treeView.renderStickyHeaderEntries = jasmine.createSpy("renderStickyHeaderEntries");
    treeView.collectStickyHeaderEntries = jasmine
      .createSpy("collectStickyHeaderEntries")
      .and.returnValue([]);

    treeView.updateStickyHeaderOverlay();

    expect(treeView.stickyHeaderList.style.left).toBe("0px");
    expect(treeView.stickyHeaderList.style.width).toBe("300px");
    expect(treeView.stickyHeaderList.style.clipPath).toBe("inset(0px 16px 0px 0px)");

    treeView.contentWidth = 400;
    treeView.scrollPosition.left = 30;
    treeView.updateStickyHeaderOverlay();

    expect(treeView.stickyHeaderList.style.left).toBe("-30px");
    expect(treeView.stickyHeaderList.style.width).toBe("400px");
    expect(treeView.stickyHeaderList.style.clipPath).toBe("inset(0px 86px 0px 30px)");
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
    expect(stickyElement.treeEntry).toBe(root);
    expect(stickyElement.classList.contains("tree-view-sticky-header")).toBe(true);
    expect(treeView.treeEntryForElement(stickyElement.firstElementChild)).toBe(root);

    treeView.selectedEntries.add(root);
    root.item.status = "modified";
    treeView.renderStickyHeaderEntries([root]);
    expect(treeView.stickyHeaderList.firstElementChild).toBe(stickyElement);
    expect(stickyElement.classList.contains("selected")).toBe(true);
    expect(stickyElement.classList.contains("status-modified")).toBe(true);

    treeView.renderStickyHeaderEntries([]);
    expect(treeView.stickyHeaderLayer.hidden).toBe(true);
    expect(root.views.size).toBe(0);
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
    expect(stickyElement.style.height).toBe("32px");
    expect(treeView.stickyHeaderList.style.height).toBe("32px");

    // A stylesheet arriving after the sticky mounted re-measured the rows.
    // The copy is in the stable prefix, so it is reused, not recreated — it
    // must follow the new grid the way renderVisibleRows refreshes real rows.
    root.height = 24;
    treeView.renderStickyHeaderEntries([root]);

    expect(treeView.stickyHeaderList.firstElementChild).toBe(stickyElement);
    expect(stickyElement.style.height).toBe("24px");
    expect(treeView.stickyHeaderList.style.height).toBe("24px");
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

    expect(treeView.stickyHeaderList.firstElementChild).toBe(rootElement);
    expect(treeView.stickyHeaderList.lastElementChild.treeEntry).toBe(source);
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
    expect(treeView.rowViews.size).toBe(treeView.visibleRows.length);

    treeView.scrollPosition.top = 12000;
    treeView.updateStickyHeaderOverlay();
    expect(treeView.rowViews.size).toBe(treeView.visibleRows.length);
    for (const [row, element] of initialElements) {
      expect(treeView.rowViews.get(row).element).toBe(element);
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
      expect(observer.takeRecords()).toEqual([]);
      const element = treeView.rowViews.get(child).element;
      element.style.height = "99px";
      element.style.setProperty("--tree-view-depth", "99");
      treeView.renderVisibleRows();
      expect(element.style.height).toBe(`${child.height}px`);
      expect(element.style.getPropertyValue("--tree-view-depth")).toBe(`${child.depth}`);
      child.height = 28;
      child.depth = 2;
      treeView.renderVisibleRows();
      expect(element.style.height).toBe("28px");
      expect(element.style.getPropertyValue("--tree-view-depth")).toBe("2");
    } finally {
      observer.disconnect();
      treeView.destroyRowViews();
    }
  });

  it("keeps the package-owned state and clears the overlay when disabled", () => {
    const treeView = stickyHarness();
    spyOn(treeView, "renderStickyHeaderEntries");
    treeView.setStickyHeaderMode("directories");
    expect(treeView.element.classList.contains("sticky-headers")).toBe(true);
    expect(treeView.stickyHeaderUpdateFrame.pending).toBeTrue();

    treeView.setStickyHeaderMode("roots");
    expect(treeView.element.classList.contains("sticky-headers")).toBe(true);

    treeView.setStickyHeaderMode("none");
    expect(treeView.stickyHeaderUpdateFrame.pending).toBeFalse();
    expect(treeView.element.classList.contains("sticky-headers")).toBe(false);
    expect(treeView.renderStickyHeaderEntries).toHaveBeenCalledWith([]);
  });

  it("pins only the project root in the roots mode", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    entry(treeView, "button.js", "file", source);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 1;
    expect(treeView.collectStickyHeaderEntries().map((row) => row.name)).toEqual([
      "root",
      "source",
    ]);

    treeView.stickyHeaderMode = "roots";
    expect(treeView.collectStickyHeaderEntries().map((row) => row.name)).toEqual(["root"]);

    treeView.stickyHeaderMode = "none";
    expect(treeView.collectStickyHeaderEntries()).toEqual([]);
  });

  it("switches between guide and classic appearances without rebuilding rows", () => {
    const treeView = { element: document.createElement("div") };

    TreeView.prototype.setTreeAppearance.call(treeView, "classic");
    expect(treeView.element.classList.contains("tree-view-classic")).toBe(true);

    TreeView.prototype.setTreeAppearance.call(treeView, "guides");
    expect(treeView.element.classList.contains("tree-view-classic")).toBe(false);
  });

  it("keeps scrolling and sticky paint in separate surfaces", () => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "..", "styles", "main.css"),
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
    jasmine.attachToDOM(tree);

    try {
      expect(getComputedStyle(tree).overflow).toBe("hidden");
      expect(getComputedStyle(scroller).overflow).toBe("auto");
      expect(getComputedStyle(file).marginLeft).toBe("0px");
      expect(getComputedStyle(fileName).position).toBe("relative");
      expect(getComputedStyle(file, "::before").backgroundColor).toBe("rgb(220, 225, 235)");
      expect(getComputedStyle(stickyLayer).position).toBe("absolute");
      expect(getComputedStyle(stickyLayer).height).toBe("0px");
      expect(getComputedStyle(stickyList).overflow).toBe("hidden");
      expect(getComputedStyle(stickyList).contain).toBe("paint");
      expect(getComputedStyle(stickyList).transform).toBe("none");
      expect(getComputedStyle(stickyList).backgroundColor).toBe("rgb(242, 242, 242)");
      expect(getComputedStyle(stickyList).borderBottomWidth).toBe("1px");
      expect(getComputedStyle(stickyList).backgroundImage).toContain("rgb(180, 180, 180)");
      expect(getComputedStyle(stickyList).backgroundSize).toBe("calc(100% - 8px) 1px");
      expect(stickyList.getBoundingClientRect().height).toBe(24);
      expect(getComputedStyle(stickyRow).backgroundColor).toBe("rgb(220, 225, 235)");
      expect(getComputedStyle(stickyGuides).display).toBe("flex");
      const directoryRowStyle = getComputedStyle(directoryRow);
      const directoryDisclosureLeft = directoryDisclosure.getBoundingClientRect().left;
      const stickyDisclosureLeft = stickyDisclosure.getBoundingClientRect().left;
      // The indent lives on the row `li` as padding, not on the header — the
      // header itself starts at the li's content edge.
      expect(getComputedStyle(directory).paddingLeft).toBe("43px");
      expect(directoryRowStyle.marginLeft).toBe("0px");
      expect(getComputedStyle(rootHeader).paddingLeft).toBe("0px");
      expect(getComputedStyle(rootDisclosure).left).toBe("5px");
      expect(stickyRootName.getBoundingClientRect().left).toBe(
        rootName.getBoundingClientRect().left,
      );
      expect(stickyDisclosureLeft).toBe(directoryDisclosureLeft);
      expect(stickyName.getBoundingClientRect().left).toBe(
        directoryName.getBoundingClientRect().left,
      );
      expect(rootGuides.children.length).toBe(0);
      expect(directoryGuides.children.length).toBe(1);
      expect(stickyGuides.children.length).toBe(1);
      expect(getComputedStyle(directoryGuides).left).toBe("26px");
      expect(getComputedStyle(directoryGuides.firstElementChild).width).toBe("21px");
      expect(getComputedStyle(directoryGuides.firstElementChild).borderLeftWidth).toBe("0px");
      expect(getComputedStyle(directoryGuides.firstElementChild).backgroundImage).not.toBe("none");
      expect(getComputedStyle(stickyGuides.firstElementChild).borderLeftWidth).toBe("0px");
      expect(getComputedStyle(stickyGuides.firstElementChild).backgroundImage).not.toBe("none");
      expect(fileName.getBoundingClientRect().left).toBe(
        directoryName.getBoundingClientRect().left,
      );
      expect(
        directoryName.getBoundingClientRect().left - rootName.getBoundingClientRect().left,
      ).toBe(21);
      expect(getComputedStyle(directoryDisclosure, "::after").content).toBe('""');
      expect(getComputedStyle(directoryDisclosure, "::before").height).toBe("1px");
      expect(getComputedStyle(directoryDisclosure, "::before").backgroundColor).toBe(
        "rgb(100, 100, 100)",
      );
      expect(getComputedStyle(fileGuides.firstElementChild).borderLeftColor).toBe(
        "rgb(100, 100, 100)",
      );
      expect(getComputedStyle(fileGuides).zIndex).toBe("1");
      directory.classList.replace("expanded", "collapsed");
      expect(getComputedStyle(directoryGuides.firstElementChild).borderLeftWidth).toBe("0px");
      expect(getComputedStyle(directoryGuides.firstElementChild).backgroundImage).not.toBe("none");
      expect(getComputedStyle(directoryDisclosure, "::after").content).toBe("none");
      expect(getComputedStyle(directoryDisclosure, "::before").height).toBe("8px");
      expect(getComputedStyle(directoryDisclosure, "::before").clipPath).not.toBe("none");
      const expandedRootContent = getComputedStyle(rootDisclosure, "::before").content;
      expect(getComputedStyle(rootDisclosure, "::before").fontFamily).toContain("Octicons Regular");
      root.classList.replace("expanded", "collapsed");
      expect(getComputedStyle(rootDisclosure, "::before").content).not.toBe(expandedRootContent);

      tree.classList.add("tree-view-classic");
      expect(getComputedStyle(directory).paddingLeft).toBe("39px");
      expect(getComputedStyle(directoryGuides).display).toBe("none");
      expect(getComputedStyle(fileGuides).display).toBe("none");
      expect(getComputedStyle(directoryDisclosure).left).toBe("22px");
      expect(getComputedStyle(directoryDisclosure, "::before").fontFamily).toContain(
        "Octicons Regular",
      );
      expect(getComputedStyle(directoryDisclosure, "::before").content).toBe(
        getComputedStyle(rootDisclosure, "::before").content,
      );
      expect(getComputedStyle(directoryDisclosure, "::before").clipPath).toBe("none");
      expect(stickyRootName.getBoundingClientRect().left).toBe(
        rootName.getBoundingClientRect().left,
      );
      expect(stickyName.getBoundingClientRect().left).toBe(
        directoryName.getBoundingClientRect().left,
      );
      expect(
        directoryName.getBoundingClientRect().left - rootName.getBoundingClientRect().left,
      ).toBe(17);
      const collapsedClassicContent = getComputedStyle(directoryDisclosure, "::before").content;
      directory.classList.replace("collapsed", "expanded");
      expect(getComputedStyle(directoryDisclosure, "::before").content).not.toBe(
        collapsedClassicContent,
      );
      expect(getComputedStyle(directoryDisclosure, "::after").content).toBe("none");
      // The root header takes its height from --tree-view-root-header-height
      // (tab height here), not from the generic list line-height — the rule
      // reading the variable loses that fight without the :not(.project-root)
      // exclusion, and the variable is silently dead.
      expect(getComputedStyle(rootHeader).lineHeight).toBe("32px");
      expect(rootHeader.getBoundingClientRect().height).toBe(32);
      expect(getComputedStyle(directoryRow).lineHeight).toBe("24px");
      // The selection layer is as tall as the row it paints, whichever height
      // that row happens to be, because it takes it from the row rather than
      // restating it from a variable. The rule that named --ui-row-height used
      // to win the tie against the one naming --tree-view-root-header-height,
      // leaving a selected root's highlight 8px short of its own row.
      expect(getComputedStyle(root, "::before").height).toBe("32px");
      expect(root.getBoundingClientRect().height).toBe(32);
      expect(getComputedStyle(file, "::before").height).toBe("24px");
      expect(file.getBoundingClientRect().height).toBe(24);
      expect(stickyName.getBoundingClientRect().top - stickyEntry.getBoundingClientRect().top).toBe(
        directoryName.getBoundingClientRect().top - directory.getBoundingClientRect().top,
      );
      expect(stickyRow.getBoundingClientRect().height).toBe(
        directoryRow.getBoundingClientRect().height,
      );

      tree.focus();
      expect(getComputedStyle(stickyRow).backgroundColor).toBe("rgb(90, 138, 233)");
      expect(getComputedStyle(fileGuides.firstElementChild).borderLeftColor).toBe(
        "rgb(100, 100, 100)",
      );
    } finally {
      stylesheet.dispose();
    }
  });

  it("joins adjacent rounded selections into continuous areas", () => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "..", "styles", "main.css"),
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
    jasmine.attachToDOM(tree);

    try {
      const selectionStyle = (entry) => getComputedStyle(entry, "::before");

      expect(selectionStyle(first).borderTopLeftRadius).toBe("6px");
      expect(selectionStyle(first).borderBottomLeftRadius).toBe("0px");
      expect(selectionStyle(middle).borderTopLeftRadius).toBe("0px");
      expect(selectionStyle(middle).borderBottomLeftRadius).toBe("0px");
      expect(selectionStyle(last).borderTopLeftRadius).toBe("0px");
      expect(selectionStyle(last).borderBottomLeftRadius).toBe("6px");
      expect(selectionStyle(isolated).borderRadius).toBe("6px");
      expect(selectionStyle(dragTarget).borderRadius).toBe("6px");
      expect(selectionStyle(afterDragTarget).borderRadius).toBe("6px");

      expect(getComputedStyle(firstSticky.header).borderTopLeftRadius).toBe("6px");
      expect(getComputedStyle(firstSticky.header).borderBottomLeftRadius).toBe("0px");
      expect(getComputedStyle(lastSticky.header).borderTopLeftRadius).toBe("0px");
      expect(getComputedStyle(lastSticky.header).borderBottomLeftRadius).toBe("6px");

      stickyList.classList.add("selection-continues-below");
      expect(getComputedStyle(lastSticky.header).borderBottomLeftRadius).toBe("0px");
      expect(getComputedStyle(stickyList).borderBottomWidth).toBe("1px");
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
      path.join(__dirname, "..", "styles", "main.css"),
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
    jasmine.attachToDOM(tree);

    try {
      const available = scroller.clientWidth;
      const overflowing = list.getBoundingClientRect().width;
      expect(overflowing).toBeGreaterThan(available);
      // Short rows still stretch across the whole scrollable width, so hover
      // and selection do not stop at the end of the name.
      expect(short.getBoundingClientRect().width).toBe(overflowing);
      expect(section.getBoundingClientRect().width).toBe(overflowing);
      expect(sectionRow.getBoundingClientRect().width).toBe(overflowing);

      long.remove();

      expect(list.getBoundingClientRect().width).toBe(available);
      expect(short.getBoundingClientRect().width).toBe(available);
      expect(sectionRow.getBoundingClientRect().width).toBe(available);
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

  it("grows the range from the row the last plain move landed on", () => {
    const treeView = tree();
    const reveal = spyOn(lumine.scrollbars, "reveal").and.callThrough();
    const source = treeView.visibleRows[1];
    treeView.selectEntry(source);

    treeView.extendSelection(1);
    expect(selected(treeView)).toEqual(["source", "a.js"]);
    expect(reveal).toHaveBeenCalledOnceWith(treeView.scroller);
    treeView.extendSelection(1);
    expect(selected(treeView)).toEqual(["source", "a.js", "b.js"]);
    expect(treeView.lastFocusedEntry).toBe(source);
  });

  it("shrinks the range when the direction reverses", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[1]);
    treeView.extendSelection(1);
    treeView.extendSelection(1);

    treeView.extendSelection(-1);
    expect(selected(treeView)).toEqual(["source", "a.js"]);
    treeView.extendSelection(-1);
    expect(selected(treeView)).toEqual(["source"]);

    // Past the anchor the range opens up on the other side rather than
    // stopping there.
    treeView.extendSelection(-1);
    expect(selected(treeView)).toEqual(["root", "source"]);
  });

  it("crosses a folder boundary the way the rows look on screen", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[3]);

    treeView.extendSelection(1);

    expect(selected(treeView)).toEqual(["b.js", "readme.md"]);
  });

  it("keeps the range as it is at the end of the tree", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[3]);
    treeView.extendSelection(1);

    treeView.extendSelection(1);

    expect(selected(treeView)).toEqual(["b.js", "readme.md"]);
  });

  it("starts a fresh range after a plain move", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[1]);
    treeView.extendSelection(1);

    treeView.moveDown();
    expect(selected(treeView)).toEqual(["b.js"]);

    treeView.extendSelection(-1);
    expect(selected(treeView)).toEqual(["a.js", "b.js"]);
  });

  it("switches the context menu to its multi-select form and back", () => {
    const treeView = tree();
    treeView.selectEntry(treeView.visibleRows[1]);

    treeView.extendSelection(1);
    expect(treeView.list).toHaveClass("multi-select");

    treeView.extendSelection(-1);
    expect(treeView.list).toHaveClass("full-menu");
  });

  it("sweeps from a project root into the rows under it", () => {
    const treeView = tree();
    const [root, source] = treeView.visibleRows;
    // A root has no parent and its children do: the range used to be refused
    // outright, so shift-clicking down from a root selected nothing at all.
    treeView.selectEntry(root);

    treeView.selectContinuousEntries(source);

    expect(selected(treeView)).toEqual(["root", "source"]);
    expect(treeView.lastFocusedEntry).toBe(root);
  });

  it("sweeps back up to the root from a row inside a folder", () => {
    const treeView = tree();
    const [root, , aJs] = treeView.visibleRows;
    treeView.selectEntry(aJs);

    treeView.selectContinuousEntries(root);

    expect(selected(treeView)).toEqual(["root", "source", "a.js"]);
    expect(treeView.lastFocusedEntry).toBe(aJs);
  });

  it("keeps the rest of the selection when the sweep is additive", () => {
    const treeView = tree();
    const rows = treeView.visibleRows;
    treeView.selectEntry(rows.at(-1));
    treeView.selectEntry(rows[1]);
    treeView.selectedEntries.add(rows.at(-1));

    treeView.selectContinuousEntries(rows[0], false);

    expect(selected(treeView)).toEqual(["root", "source", "readme.md"]);
  });
});

describe("TreeView revealing created paths", () => {
  let originalProjectPaths;
  let projectPath;
  let treeView;

  beforeEach(() => {
    originalProjectPaths = lumine.project.getPaths();
    // Realpath it: macOS hands out a symlinked tmpdir and the project reports
    // roots resolved.
    projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-add-")));
    lumine.project.setPaths([projectPath]);
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    spyOn(lumine.workspace, "open").and.returnValue(Promise.resolve());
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

    expect(fs.existsSync(createdPath)).toBe(true);
    expect(lumine.workspace.open).not.toHaveBeenCalledWith(createdPath);
    expect(treeView.selectedPaths()).toEqual([createdPath]);
  });

  it("expands a collapsed destination to reveal a nested new file", async () => {
    const directoryPath = path.join(projectPath, "nested");
    fs.mkdirSync(directoryPath);
    const createdEvent = new Promise((resolve) => treeView.onFileCreated(resolve));
    const createdPath = confirmAddDialog(path.join("nested", "created.txt"), "tree-view:confirm");
    await createdEvent;

    expect(treeView.treeEntryForPath(directoryPath).isExpanded).toBe(true);
    expect(treeView.selectedPaths()).toEqual([createdPath]);
  });

  it("reveals and opens the new file when the confirm is the open variant", async () => {
    const createdEvent = new Promise((resolve) => treeView.onFileCreated(resolve));
    const createdPath = confirmAddDialog("opened.txt", "tree-view:confirm-and-open");
    await createdEvent;

    expect(fs.existsSync(createdPath)).toBe(true);
    expect(treeView.selectedPaths()).toEqual([createdPath]);
    expect(lumine.workspace.open).toHaveBeenCalledWith(createdPath);
  });

  for (const method of ["moveSelectedEntry", "copySelectedEntry"]) {
    it(`${method} keeps a tree command on its selected file after focus leaves`, async () => {
      const sourcePath = path.join(projectPath, "source.txt");
      fs.writeFileSync(sourcePath, "content");
      treeView.treeEntryForPath(sourcePath).reload();
      await treeView.revealPath(sourcePath);
      spyOn(treeView, "hasFocus").and.returnValue(false);
      spyOn(treeView, "getActivePath").and.returnValue(path.join(projectPath, "unrelated.txt"));
      let dialog;
      spyOn(treeView, "observeOperationDialog").and.callFake((value) => {
        dialog = value;
        return true;
      });

      treeView[method]({ target: treeView.element });

      expect(dialog.initialPath).toBe(sourcePath);
      dialog.cancel();
    });
  }

  it("renames the clicked tab's file even while the tree retains focus", () => {
    const sourcePath = path.join(projectPath, "tab.txt");
    fs.writeFileSync(sourcePath, "content");
    const tab = document.createElement("li");
    tab.className = "tab";
    tab.item = { getPath: () => sourcePath };
    spyOn(treeView, "hasFocus").and.returnValue(true);

    const dialog = treeView.moveSelectedEntry({
      target: tab,
      context: { documentItem: { getPath: () => path.join(projectPath, "unrelated.txt") } },
    });

    expect(dialog.initialPath).toBe(sourcePath);
    dialog.cancel();
  });

  it("does not reveal a file duplicated through the copy dialog", async () => {
    const sourcePath = path.join(projectPath, "source.txt");
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    spyOn(treeView, "hasFocus").and.returnValue(true);
    spyOn(treeView, "revealPath").and.callThrough();
    const copiedEvent = new Promise((resolve) => treeView.onEntryCopied(resolve));

    treeView.copySelectedEntry();
    const editor = document.querySelector(".tree-view-dialog lumine-text-editor").getModel();
    editor.setText("copied.txt");
    lumine.commands.dispatch(editor.element, "tree-view:confirm");
    await copiedEvent;

    const copiedPath = path.join(projectPath, "copied.txt");
    expect(fs.existsSync(copiedPath)).toBe(true);
    expect(treeView.revealPath).not.toHaveBeenCalled();
  });

  it("does not reveal a file renamed through the move dialog", async () => {
    const sourcePath = path.join(projectPath, "source.txt");
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    spyOn(treeView, "revealPath").and.callThrough();
    spyOn(treeView, "hasFocus").and.returnValue(true);

    const dialog = treeView.moveSelectedEntry();
    dialog.miniEditor.setText("moved.txt");
    await dialog.confirm();

    const movedPath = path.join(projectPath, "moved.txt");
    expect(fs.existsSync(sourcePath)).toBe(false);
    expect(fs.existsSync(movedPath)).toBe(true);
    expect(treeView.revealPath).not.toHaveBeenCalled();
  });

  for (const [command, updateReferences] of [
    ["core:confirm", false],
    ["tree-view:confirm-and-open", false],
    ["tree-view:confirm-and-update-references", true],
  ]) {
    it(`passes the reference-update choice to rename guards (${command})`, async () => {
      const sourcePath = path.join(projectPath, "source.py");
      const movedPath = path.join(projectPath, "source.ipy");
      fs.writeFileSync(sourcePath, "content");
      treeView.treeEntryForPath(sourcePath).reload();
      await treeView.revealPath(sourcePath);
      spyOn(treeView, "hasFocus").and.returnValue(true);
      treeView.fileOperationEvents = {
        will: jasmine.createSpy("will").and.resolveTo(true),
        did: jasmine.createSpy("did").and.resolveTo(),
      };

      const dialog = treeView.moveSelectedEntry();
      dialog.miniEditor.setText("source.ipy");
      await lumine.commands.dispatch(dialog.miniEditor.element, command);
      await dialog.confirmPromise;

      const files = [{ oldPath: sourcePath, newPath: movedPath, isDirectory: false }];
      expect(treeView.fileOperationEvents.will).toHaveBeenCalledWith("willRename", {
        files,
        updateReferences,
        signal: treeView.fileOperationEvents.will.calls.mostRecent().args[1].signal,
      });
      expect(treeView.fileOperationEvents.did).toHaveBeenCalledWith("didRename", { files });
      expect(fs.existsSync(sourcePath)).toBe(false);
      expect(fs.readFileSync(movedPath, "utf8")).toBe("content");
    });
  }

  it("still lets ordinary rename guards cancel the filesystem operation", async () => {
    const sourcePath = path.join(projectPath, "source.py");
    const movedPath = path.join(projectPath, "source.ipy");
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    spyOn(treeView, "hasFocus").and.returnValue(true);
    spyOn(treeView.fileOperationProcess, "run").and.callThrough();
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(false),
      did: jasmine.createSpy("did").and.resolveTo(),
    };
    const dialog = treeView.moveSelectedEntry();
    dialog.miniEditor.setText("source.ipy");

    await lumine.commands.dispatch(dialog.miniEditor.element, "core:confirm");
    await dialog.confirmPromise;

    expect(treeView.fileOperationEvents.will).toHaveBeenCalledWith("willRename", {
      files: [{ oldPath: sourcePath, newPath: movedPath, isDirectory: false }],
      updateReferences: false,
      signal: treeView.fileOperationEvents.will.calls.mostRecent().args[1].signal,
    });
    expect(treeView.fileOperationProcess.run).not.toHaveBeenCalled();
    expect(treeView.fileOperationEvents.did).not.toHaveBeenCalled();
    expect(fs.readFileSync(sourcePath, "utf8")).toBe("content");
    expect(fs.existsSync(movedPath)).toBe(false);
    dialog.cancel();
  });

  it("cancels pending creation when the owning tree is destroyed before a boolean reply", async () => {
    let resolve;
    const gate = new Promise((done) => (resolve = done));
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.returnValue(gate),
      did: jasmine.createSpy("did"),
    };
    treeView.add(true);
    const input = document.querySelector(".tree-view-dialog lumine-text-editor").getModel();
    input.setText("late.txt");
    lumine.commands.dispatch(input.element, "core:confirm");
    await conditionPromise(() => treeView.fileOperationEvents.will.calls.count() === 1);
    const events = treeView.fileOperationEvents;
    const signal = events.will.calls.mostRecent().args[1].signal;

    await treeView.destroy();
    treeView = null;
    resolve(true);
    await flushMicrotasks();

    expect(signal.aborted).toBe(true);
    expect(fs.existsSync(path.join(projectPath, "late.txt"))).toBe(false);
    expect(events.did).not.toHaveBeenCalled();
  });

  it("notifies a completed dialog rename when document reconciliation fails", async () => {
    const sourcePath = path.join(projectPath, "source.py");
    const movedPath = path.join(projectPath, "source.ipy");
    const files = [{ oldPath: sourcePath, newPath: movedPath, isDirectory: false }];
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    spyOn(treeView, "hasFocus").and.returnValue(true);
    const complete = jasmine
      .createSpy("complete")
      .and.rejectWith(new Error("reconciliation failed"));
    spyOn(lumine.workspace, "beginFileMove").and.returnValue({
      ready: Promise.resolve(),
      complete,
    });
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(true),
      did: jasmine.createSpy("did").and.resolveTo(),
    };
    const dialog = treeView.moveSelectedEntry();
    dialog.miniEditor.setText("source.ipy");

    await dialog.confirm();

    expect(complete).toHaveBeenCalledWith(files);
    expect(treeView.fileOperationEvents.did).toHaveBeenCalledWith("didRename", { files });
    expect(fs.existsSync(sourcePath)).toBe(false);
    expect(fs.readFileSync(movedPath, "utf8")).toBe("content");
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

  function operationTree(result) {
    return Object.assign(Object.create(TreeView.prototype), {
      emitter: { emit: jasmine.createSpy("emit") },
      fileOperationProcess: {
        run: jasmine.createSpy("run").and.returnValue(Promise.resolve(result)),
      },
      revealCreatedPath: jasmine.createSpy("revealCreatedPath").and.returnValue(Promise.resolve()),
      refreshSpecialRoots: jasmine.createSpy("refreshSpecialRoots"),
    });
  }

  for (const kind of ["copy", "move", "delete"]) {
    it(`disposes staged ${kind} preparation when a legacy guard changes the source`, async () => {
      const source = path.join(temporaryPath, "source.txt");
      const preservedSource = path.join(temporaryPath, "original.txt");
      const destination = path.join(temporaryPath, "destination");
      fs.writeFileSync(source, "original content");
      fs.mkdirSync(destination);
      const preparation = {
        commit: jasmine.createSpy("commit").and.resolveTo(true),
        dispose: jasmine.createSpy("dispose"),
      };
      const treeView = operationTree();
      treeView.fileOperationEvents = {
        will: jasmine.createSpy("will").and.resolveTo(preparation),
        did: jasmine.createSpy("did"),
      };
      treeView.emitter.emit.and.callFake((event) => {
        if (!event.startsWith("will-")) return;
        fs.renameSync(source, preservedSource);
        fs.writeFileSync(source, "changed source");
      });
      const trash = spyOn(lumine.shell, "trashItem").and.resolveTo();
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
          expect(await treeView.copyEntry(source, destination)).toBe(false);
        } else {
          expect(await treeView.moveEntry(source, destination)).toBe(false);
        }
      } finally {
        lumine.config.set("tree-view.confirmDelete", confirmDelete);
      }

      expect(preparation.commit).not.toHaveBeenCalled();
      expect(preparation.dispose).toHaveBeenCalledTimes(1);
      expect(treeView.fileOperationProcess.run).not.toHaveBeenCalled();
      expect(trash).not.toHaveBeenCalled();
      expect(treeView.fileOperationEvents.did).not.toHaveBeenCalled();
      expect(fs.readFileSync(source, "utf8")).toBe("changed source");
      expect(fs.readFileSync(preservedSource, "utf8")).toBe("original content");
    });
  }

  for (const kind of ["copy", "move"]) {
    it(`commits staged ${kind} preparation before queueing workers and disposes afterward`, async () => {
      const source = path.join(temporaryPath, "source.txt");
      const destination = path.join(temporaryPath, "destination");
      fs.writeFileSync(source, "content");
      fs.mkdirSync(destination);
      const order = [];
      const preparation = {
        commit: jasmine.createSpy("commit").and.callFake(({ isCurrent }) => {
          expect(isCurrent()).toBe(true);
          order.push("commit");
          return true;
        }),
        dispose: jasmine.createSpy("dispose").and.callFake(() => order.push("dispose")),
      };
      const treeView = operationTree();
      treeView.fileOperationEvents = {
        will: jasmine.createSpy("will").and.resolveTo(preparation),
        did: jasmine.createSpy("did").and.resolveTo(),
      };
      treeView.fileOperationProcess.run.and.callFake((_operation, initialPath, newPath) => {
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
      });

      expect(
        await (kind === "copy"
          ? treeView.copyEntry(source, destination)
          : treeView.moveEntry(source, destination)),
      ).toBe(true);

      expect(order).toEqual(["commit", "disk", "dispose"]);
      expect(preparation.commit).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(path.join(destination, "source.txt"), "utf8")).toBe("content");
    });
  }

  it("does not start a worker or replace the original error when move preparation fails", async () => {
    const preparationError = new Error("preparation failed");
    const complete = jasmine.createSpy("complete").and.rejectWith(preparationError);
    spyOn(lumine.workspace, "beginFileMove").and.returnValue({
      ready: Promise.reject(preparationError),
      complete,
    });
    const treeView = operationTree();

    await expectAsync(treeView.runFileMove("source.txt", "destination.txt")).toBeRejectedWith(
      preparationError,
    );

    expect(treeView.fileOperationProcess.run).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith([]);
    expect(preparationError.renames).toEqual([]);
    expect(preparationError.creates).toEqual([]);
  });

  it("notifies partial disk changes and retains both failures when move reconciliation also fails", async () => {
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
    const complete = jasmine.createSpy("complete").and.rejectWith(completionError);
    spyOn(lumine.workspace, "beginFileMove").and.returnValue({
      ready: Promise.resolve(),
      complete,
    });
    const treeView = operationTree();
    treeView.fileOperationProcess.run.and.callFake(() => {
      fs.mkdirSync(destinationPath);
      fs.renameSync(sourceChild, destinationChild);
      fs.writeFileSync(retainedCopy, "retained content");
      return Promise.reject(workerError);
    });
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(true),
      did: jasmine.createSpy("did").and.resolveTo(),
    };
    spyOn(treeView, "runFileMove").and.callThrough();

    expect(await treeView.moveEntry(sourcePath, destinationDirectory)).toBe(false);
    const failure = await treeView.runFileMove.calls
      .mostRecent()
      .returnValue.catch((error) => error);

    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors).toEqual([workerError, completionError]);
    expect(failure.cause).toBe(workerError);
    expect(failure.code).toBe("EIO");
    expect(failure.partial).toBe(true);
    expect(failure.renames).toEqual(renames);
    expect(failure.creates).toEqual(creates);
    expect(failure.cleanupError).toBe(workerError.cleanupError);
    expect(failure.cleanupPath).toBe(retainedCopy);
    expect(complete).toHaveBeenCalledWith(renames);
    expect(treeView.fileOperationEvents.did).toHaveBeenCalledWith("didRename", { files: renames });
    expect(treeView.fileOperationEvents.did).toHaveBeenCalledWith("didCreate", {
      paths: [retainedCopy],
      entries: creates,
    });
    expect(fs.existsSync(sourceChild)).toBe(false);
    expect(fs.readFileSync(destinationChild, "utf8")).toBe("moved content");
    expect(fs.readFileSync(retainedCopy, "utf8")).toBe("retained content");
  });

  it("does not reveal the destination after pasting a copied entry", async () => {
    const sourcePath = path.join(temporaryPath, "source.txt");
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.writeFileSync(sourcePath, "content");
    fs.mkdirSync(destinationDirectory);
    const treeView = operationTree({ copied: true });

    expect(
      await TreeView.prototype.pastePaths.call(
        treeView,
        [sourcePath],
        "copy",
        destinationDirectory,
      ),
    ).toBe(true);

    expect(treeView.revealCreatedPath).not.toHaveBeenCalled();
  });

  it("does not reveal the destination after pasting a cut entry", async () => {
    const sourcePath = path.join(temporaryPath, "source.txt");
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.writeFileSync(sourcePath, "content");
    fs.mkdirSync(destinationDirectory);
    const treeView = operationTree({ moved: true });

    expect(
      await TreeView.prototype.pastePaths.call(treeView, [sourcePath], "cut", destinationDirectory),
    ).toBe(true);

    expect(treeView.revealCreatedPath).not.toHaveBeenCalled();
  });

  it("preflights a copy batch once before enqueueing any entry", async () => {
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
    const will = jasmine
      .createSpy("will")
      .and.returnValue(new Promise((resolve) => (release = resolve)));
    const did = jasmine.createSpy("did").and.resolveTo();
    const treeView = operationTree({ copied: true });
    treeView.fileOperationEvents = { will, did };

    const copying = TreeView.prototype.pastePaths.call(
      treeView,
      [firstPath, secondPath],
      "copy",
      destinationDirectory,
    );
    await Promise.resolve();

    expect(will.calls.count()).toBe(1);
    expect(will.calls.mostRecent().args[1].paths).toEqual([
      path.join(destinationDirectory, "same.txt"),
      path.join(destinationDirectory, "same - Copy.txt"),
    ]);
    expect(treeView.fileOperationProcess.run).not.toHaveBeenCalled();

    release(true);
    await copying;

    expect(treeView.fileOperationProcess.run.calls.count()).toBe(2);
    expect(did.calls.count()).toBe(1);
    expect(did.calls.mostRecent().args[1].paths).toEqual([
      path.join(destinationDirectory, "same.txt"),
      path.join(destinationDirectory, "same - Copy.txt"),
    ]);
  });

  it("does not enqueue any copy when a batch preflight vetoes it", async () => {
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.mkdirSync(destinationDirectory);
    const paths = ["first.txt", "second.txt"].map((name) => {
      const filePath = path.join(temporaryPath, name);
      fs.writeFileSync(filePath, name);
      return filePath;
    });
    const treeView = operationTree({ copied: true });
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(false),
      did: jasmine.createSpy("did"),
    };

    await TreeView.prototype.pastePaths.call(treeView, paths, "copy", destinationDirectory);

    expect(treeView.fileOperationProcess.run).not.toHaveBeenCalled();
    expect(treeView.fileOperationEvents.did).not.toHaveBeenCalled();
  });

  it("classifies a copied directory symlink consistently in will and did payloads", async () => {
    const targetPath = path.join(temporaryPath, "target");
    const sourcePath = path.join(temporaryPath, "link");
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.mkdirSync(targetPath);
    fs.mkdirSync(destinationDirectory);
    fs.symlinkSync(targetPath, sourcePath, process.platform === "win32" ? "junction" : "dir");
    const destinationPath = path.join(destinationDirectory, "link");
    const treeView = operationTree({
      copied: true,
      creates: [{ path: destinationPath, isDirectory: false }],
    });
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(true),
      did: jasmine.createSpy("did").and.resolveTo(),
    };

    await TreeView.prototype.copyEntry.call(treeView, sourcePath, destinationDirectory);

    const payload = {
      paths: [destinationPath],
      entries: [{ path: destinationPath, isDirectory: false }],
    };
    expect(treeView.fileOperationEvents.will).toHaveBeenCalledWith("willCreate", payload);
    expect(treeView.fileOperationEvents.did).toHaveBeenCalledWith("didCreate", payload);
  });

  it("reports only completed copies once after the whole batch settles", async () => {
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.mkdirSync(destinationDirectory);
    const paths = ["first.txt", "second.txt"].map((name) => {
      const filePath = path.join(temporaryPath, name);
      fs.writeFileSync(filePath, name);
      return filePath;
    });
    const treeView = operationTree({ copied: true });
    treeView.fileOperationProcess.run.and.callFake((operation, sourcePath, destinationPath) =>
      sourcePath === paths[0]
        ? Promise.resolve({
            copied: true,
            creates: [{ path: destinationPath, isDirectory: false }],
          })
        : Promise.reject(new Error("failed")),
    );
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(true),
      did: jasmine.createSpy("did").and.resolveTo(),
    };

    await TreeView.prototype.pastePaths.call(treeView, paths, "copy", destinationDirectory);

    expect(treeView.fileOperationEvents.did.calls.count()).toBe(1);
    expect(treeView.fileOperationEvents.did.calls.mostRecent().args[1].paths).toEqual([
      path.join(destinationDirectory, "first.txt"),
    ]);
  });

  it("reports the concrete renames from a partial directory move", async () => {
    const sourcePath = path.join(temporaryPath, "source");
    const destinationDirectory = path.join(temporaryPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.mkdirSync(destinationDirectory);
    const concreteRename = {
      oldPath: path.join(sourcePath, "moved.txt"),
      newPath: path.join(destinationDirectory, "source", "moved.txt"),
      isDirectory: false,
    };
    const treeView = operationTree({
      skipped: true,
      partial: true,
      renames: [concreteRename],
    });
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(true),
      did: jasmine.createSpy("did").and.resolveTo(),
    };

    expect(
      await TreeView.prototype.moveEntry.call(treeView, sourcePath, destinationDirectory),
    ).toBe(true);

    expect(treeView.fileOperationEvents.did).toHaveBeenCalledWith("didRename", {
      files: [concreteRename],
    });
  });

  it("preflights and reports the same concrete renames for a full directory merge", async () => {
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
    const treeView = operationTree();
    spyOn(treeView, "resolveFileOperationConflict").and.resolveTo("replace");
    treeView.fileOperationProcess.run.and.callFake(
      (_operation, _initialPath, _newPath, { executionPlan }) =>
        Promise.resolve({ moved: true, renames: executionPlan.renames }),
    );
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(true),
      did: jasmine.createSpy("did").and.resolveTo(),
    };

    await TreeView.prototype.moveEntry.call(treeView, sourcePath, destinationDirectory);

    const expectedFiles = [
      { oldPath: sourceChildPath, newPath: destinationChildPath, isDirectory: false },
      { oldPath: sourceSubtreePath, newPath: destinationSubtreePath, isDirectory: true },
    ];
    expect(treeView.resolveFileOperationConflict).not.toHaveBeenCalled();
    expect(treeView.fileOperationEvents.will).toHaveBeenCalledWith("willRename", {
      files: expectedFiles,
      updateReferences: false,
    });
    expect(treeView.fileOperationEvents.did).toHaveBeenCalledWith("didRename", {
      files: expectedFiles,
    });
    expect(treeView.fileOperationEvents.did.calls.mostRecent().args[1].files).toEqual(
      treeView.fileOperationEvents.will.calls.mostRecent().args[1].files,
    );
  });

  it("does not start or mutate a directory merge when any conflict is cancelled", async () => {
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
    const treeView = operationTree({ moved: true });
    spyOn(treeView, "resolveFileOperationConflict").and.callFake(({ sourcePath: conflictPath }) =>
      conflictPath.endsWith("z-conflict.txt") ? "cancel" : "replace",
    );
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(true),
      did: jasmine.createSpy("did").and.resolveTo(),
    };

    expect(
      await TreeView.prototype.moveEntry.call(treeView, sourcePath, destinationDirectory),
    ).toBe(false);

    expect(treeView.resolveFileOperationConflict.calls.count()).toBe(2);
    expect(treeView.fileOperationProcess.run).not.toHaveBeenCalled();
    expect(treeView.fileOperationEvents.will).not.toHaveBeenCalled();
    expect(treeView.fileOperationEvents.did).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(sourcePath, "a-conflict.txt"), "utf8")).toBe(
      "source a-conflict.txt",
    );
    expect(fs.readFileSync(path.join(destinationPath, "a-conflict.txt"), "utf8")).toBe(
      "destination a-conflict.txt",
    );
    expect(fs.readFileSync(path.join(sourcePath, "b-fresh.txt"), "utf8")).toBe(
      "source b-fresh.txt",
    );
    expect(fs.existsSync(path.join(destinationPath, "b-fresh.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(sourcePath, "z-conflict.txt"), "utf8")).toBe(
      "source z-conflict.txt",
    );
    expect(fs.readFileSync(path.join(destinationPath, "z-conflict.txt"), "utf8")).toBe(
      "destination z-conflict.txt",
    );
  });

  it("excludes skipped conflicts from the preflight and completed rename payloads", async () => {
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
    const treeView = operationTree();
    spyOn(treeView, "resolveFileOperationConflict").and.resolveTo("skip");
    treeView.fileOperationProcess.run.and.callFake(
      (_operation, _initialPath, _newPath, { executionPlan }) => {
        for (const rename of executionPlan.renames) fs.renameSync(rename.oldPath, rename.newPath);
        return Promise.resolve({ skipped: true, partial: true, renames: executionPlan.renames });
      },
    );
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(true),
      did: jasmine.createSpy("did").and.resolveTo(),
    };

    await TreeView.prototype.moveEntry.call(treeView, sourcePath, destinationDirectory);

    const expectedFiles = [
      { oldPath: sourceFreshPath, newPath: destinationFreshPath, isDirectory: false },
    ];
    expect(treeView.fileOperationEvents.will).toHaveBeenCalledWith("willRename", {
      files: expectedFiles,
      updateReferences: false,
    });
    expect(treeView.fileOperationEvents.did).toHaveBeenCalledWith("didRename", {
      files: expectedFiles,
    });
    expect(
      treeView.fileOperationProcess.run.calls.mostRecent().args[3].executionPlan.renames,
    ).toEqual(expectedFiles);
    expect(fs.existsSync(sourceFreshPath)).toBe(false);
    expect(fs.readFileSync(destinationFreshPath, "utf8")).toBe("fresh");
    expect(fs.readFileSync(sourceConflictPath, "utf8")).toBe("source conflict");
    expect(fs.readFileSync(destinationConflictPath, "utf8")).toBe("destination conflict");
  });

  it("preflights nested move selections once in deterministic child-first order", async () => {
    const parentPath = path.join(temporaryPath, "parent");
    const childPath = path.join(parentPath, "child.txt");
    const siblingPath = path.join(parentPath, "sibling.txt");
    const destinationDirectory = path.join(temporaryPath, "destination");
    const destinationParentPath = path.join(destinationDirectory, "parent");
    fs.mkdirSync(parentPath);
    fs.mkdirSync(destinationParentPath, { recursive: true });
    fs.writeFileSync(childPath, "child");
    fs.writeFileSync(siblingPath, "sibling");
    const treeView = operationTree();
    treeView.fileOperationProcess.run.and.callFake(
      (_operation, _initialPath, _newPath, { executionPlan }) =>
        Promise.resolve({ moved: true, renames: executionPlan.renames }),
    );
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(true),
      did: jasmine.createSpy("did").and.resolveTo(),
    };

    let releaseChild, childStarted;
    const childReady = new Promise((resolve) => (releaseChild = resolve));
    const firstTransaction = new Promise((resolve) => (childStarted = resolve));
    const completed = [];
    spyOn(lumine.workspace, "beginFileMove").and.callFake((renames) => {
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
      expect(lumine.workspace.beginFileMove.calls.count()).toBe(1);
      expect(treeView.fileOperationProcess.run).not.toHaveBeenCalled();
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
    expect(treeView.fileOperationEvents.will.calls.count()).toBe(1);
    expect(treeView.fileOperationEvents.will).toHaveBeenCalledWith("willRename", {
      files: expectedFiles,
      updateReferences: false,
    });
    expect(treeView.fileOperationEvents.did).toHaveBeenCalledWith("didRename", {
      files: expectedFiles,
    });
    expect(
      treeView.fileOperationProcess.run.calls
        .allArgs()
        .flatMap((args) => args[3].executionPlan.renames),
    ).toEqual(expectedFiles);
    expect(completed).toEqual([childPath, siblingPath]);
  });

  it("rejects concrete destination collisions before the will callback", async () => {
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
    const treeView = operationTree({ moved: true });
    treeView.fileOperationEvents = {
      will: jasmine.createSpy("will").and.resolveTo(true),
      did: jasmine.createSpy("did").and.resolveTo(),
    };
    const plans = [
      treeView.planMoveEntry(mergedSourcePath, destinationDirectory),
      treeView.planMoveEntry(directSourcePath, mergedDestinationPath),
    ];

    await treeView.movePlans(plans);

    expect(treeView.fileOperationEvents.will).not.toHaveBeenCalled();
    expect(treeView.fileOperationProcess.run).not.toHaveBeenCalled();
    expect(fs.readFileSync(mergedChildPath, "utf8")).toBe("merged");
    expect(fs.readFileSync(directSourcePath, "utf8")).toBe("direct");
  });
});

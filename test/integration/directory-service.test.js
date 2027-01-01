const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const path = require("path");
const { Emitter } = require("lumine");
const fs = require("../../lib/operations/fs-compat");
const TreeViewPackage = require("../../lib/tree-view-package");

describe("tree-view.directory", () => {
  const directoryPath = path.join(os.tmpdir(), "tree-view-directory-service", "photos");
  const defaults = {
    "tree-view.sortMethod": "default",
    "tree-view.sortByBase": true,
    "tree-view.sortByExtension": false,
    "tree-view.sortFoldersBeforeFiles": true,
    "tree-view.hideIgnoredNames": false,
    "tree-view.hideVcsIgnoredFiles": false,
  };
  let treeViewPackage;
  let service;
  let entries;
  let matcher;
  let originalSettings;

  function statsFor(kind) {
    return {
      isSymbolicLink: () => kind === "symlink",
      isDirectory: () => kind === "directory",
      isFile: () => kind === "file",
    };
  }

  function entryForPath(fullPath) {
    return entries.find((entry) => entry.name === path.basename(fullPath));
  }

  function names(files) {
    return files.map((filePath) => path.basename(filePath));
  }

  beforeEach((t) => {
    originalSettings = new Map();
    for (const [key, value] of Object.entries(defaults)) {
      originalSettings.set(key, lumine.config.get(key));
      lumine.config.set(key, value);
    }
    entries = [];
    matcher = { matches: t.mock.fn(() => false) };
    const getPathsResult = [];
    t.mock.method(lumine.project, "getPaths", () => getPathsResult);
    const compileIgnoredNamesResult = matcher;
    t.mock.method(lumine.project, "compileIgnoredNames", () => compileIgnoredNamesResult);
    t.mock.method(lumine.repositories, "getForPath", () => null);
    t.mock.method(fs.promises, "realpath", async (fullPath) => fullPath);
    t.mock.method(fs.promises, "readdir", async () => entries.map((entry) => entry.name));
    t.mock.method(fs.promises, "lstat", async (fullPath) => {
      const entry = entryForPath(fullPath);
      if (!entry || entry.missing) throw Object.assign(new Error("Missing"), { code: "ENOENT" });
      return statsFor(entry.symlink ? "symlink" : entry.kind);
    });
    t.mock.method(fs.promises, "stat", async (fullPath) => {
      const entry = entryForPath(fullPath);
      if (!entry || entry.broken) throw Object.assign(new Error("Missing"), { code: "ENOENT" });
      return statsFor(entry.kind);
    });
    treeViewPackage = new TreeViewPackage();
    treeViewPackage.initialize();
    treeViewPackage.activate();
    t.mock.method(treeViewPackage, "getTreeViewInstance", () => {
      throw new Error("Must not construct the tree");
    });
    service = treeViewPackage.provideTreeViewDirectory();
  });

  afterEach(async () => {
    // The service's narrow repository fake must not reach core project teardown.
    lumine.repositories.getForPath.mock.restore();
    if (treeViewPackage.disposables) await treeViewPackage.deactivate();
    for (const [key, value] of originalSettings) {
      if (value === undefined) lumine.config.unset(key);
      else lumine.config.set(key, value);
    }
  });

  it("lists numeric and copy names in tree order without a project or tree widget", async () => {
    entries = [
      "IMG_3940.png",
      "IMG_3939 - Copy.png",
      "IMG_3939.png",
      "IMG_10.JPG",
      "IMG_2.jpg",
    ].map((name) => ({ name, kind: "file" }));
    const files = await service.listFiles(directoryPath);
    assert.deepEqual(names(files), [
      "IMG_2.jpg",
      "IMG_10.JPG",
      "IMG_3939.png",
      "IMG_3939 - Copy.png",
      "IMG_3940.png",
    ]);
    assert.equal(
      files.every((filePath) => path.isAbsolute(filePath)),
      true,
    );
    assert.equal(treeViewPackage.getTreeViewInstance.mock.callCount(), 0);
    assert.equal(treeViewPackage.treeView, undefined);

    lumine.config.set("tree-view.sortByBase", false);
    assert.deepEqual(names(await service.listFiles(directoryPath)), [
      "IMG_2.jpg",
      "IMG_10.JPG",
      "IMG_3939 - Copy.png",
      "IMG_3939.png",
      "IMG_3940.png",
    ]);
    assert.equal(names(files)[2], "IMG_3939.png");
  });

  it("uses natural sorting when selected and reads a fresh listing on every call", async () => {
    entries = ["éclair.png", "zebra.png", "a10.png", "a2.png"].map((name) => ({
      name,
      kind: "file",
    }));
    lumine.config.set("tree-view.sortMethod", "natural");
    assert.deepEqual(names(await service.listFiles(directoryPath)), [
      "a2.png",
      "a10.png",
      "zebra.png",
      "éclair.png",
    ]);
    entries.push({ name: "a3.png", kind: "file" });
    assert.deepEqual(names(await service.listFiles(directoryPath)), [
      "a2.png",
      "a3.png",
      "a10.png",
      "zebra.png",
      "éclair.png",
    ]);
  });

  it("groups by the final extension before comparing names when enabled", async () => {
    entries = ["d.css", "c.JS", "b.archive.CSS", "a.js", "README", ".gitignore", ".config.js"].map(
      (name) => ({ name, kind: "file" }),
    );
    entries.push({ name: "styles.css", kind: "directory" });

    assert.deepEqual(names(await service.listFiles(directoryPath)), [
      ".config.js",
      ".gitignore",
      "a.js",
      "b.archive.CSS",
      "c.JS",
      "d.css",
      "README",
    ]);

    lumine.config.set("tree-view.sortByExtension", true);
    assert.deepEqual(names(await service.listFiles(directoryPath)), [
      ".gitignore",
      "README",
      "b.archive.CSS",
      "d.css",
      ".config.js",
      "a.js",
      "c.JS",
    ]);
  });

  it("captures the sorting policy before an asynchronous scan", async () => {
    entries = ["a.js", "b.css"].map((name) => ({ name, kind: "file" }));
    const listing = service.listFiles(directoryPath);
    lumine.config.set("tree-view.sortByExtension", true);

    assert.deepEqual(names(await listing), ["a.js", "b.css"]);
    assert.deepEqual(names(await service.listFiles(directoryPath)), ["b.css", "a.js"]);
  });

  it("uses cooperative sorting for a wide image directory and preserves the captured policy", async (t) => {
    const sorting = require("../../lib/entries/entry-sorting");
    const sort = t.mock.method(sorting, "sortEntriesAsync");
    const expected = Array.from(
      { length: 1031 },
      (_, index) => `photo${index}.${index % 2 ? "png" : "jpg"}`,
    );
    entries = expected.toReversed().map((name) => ({ name, kind: "file" }));
    entries.splice(510, 0, { name: "photo2", kind: "directory" });
    const listing = service.listFiles(directoryPath);
    lumine.config.set("tree-view.sortByExtension", true);
    assert.deepEqual(names(await listing), expected);
    assert.equal(sort.mock.callCount(), 1);
    assert.equal(sort.mock.calls[0].arguments[0].length, expected.length);
  });

  it("uses the default tree order when sorting configuration is unavailable", async (t) => {
    const getConfig = lumine.config.get.bind(lumine.config);
    t.mock.method(lumine.config, "get", (key, ...args) => {
      if (
        ["tree-view.sortMethod", "tree-view.sortByBase", "tree-view.sortByExtension"].includes(key)
      ) {
        return undefined;
      }
      return getConfig(key, ...args);
    });
    entries = ["IMG_3939 - Copy.png", "IMG_3939.png"].map((name) => ({ name, kind: "file" }));
    assert.deepEqual(names(await service.listFiles(directoryPath)), [
      "IMG_3939.png",
      "IMG_3939 - Copy.png",
    ]);
  });

  it("includes file links and excludes directories, broken links and disappeared files", async () => {
    entries = [
      { name: "folder.png", kind: "directory" },
      { name: "folder-link.png", kind: "directory", symlink: true },
      { name: "file.png", kind: "file" },
      { name: "file-link.png", kind: "file", symlink: true },
      { name: "broken.png", kind: "file", symlink: true, broken: true },
      { name: "missing.png", kind: "file", missing: true },
    ];
    assert.deepEqual(names(await service.listFiles(directoryPath)), ["file.png", "file-link.png"]);
  });

  it("applies ignored-name and VCS filters only when their settings enable them", async () => {
    entries = ["shown.png", "hidden.png", "vcs.png"].map((name) => ({ name, kind: "file" }));
    matcher.matches.mock.mockImplementation((relativePath) => relativePath === "hidden.png");
    const mockResult = {
      isPathIgnoredCached: (fullPath) => path.basename(fullPath) === "vcs.png",
    };
    lumine.repositories.getForPath.mock.mockImplementation(() => mockResult);
    assert.deepEqual(names(await service.listFiles(directoryPath)), [
      "hidden.png",
      "shown.png",
      "vcs.png",
    ]);
    lumine.config.set("tree-view.hideIgnoredNames", true);
    lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
    assert.deepEqual(names(await service.listFiles(directoryPath)), ["shown.png"]);
  });

  it("matches ignored names relative to the most specific project root", async () => {
    const nestedRoot = path.dirname(directoryPath);
    const mockResult2 = [path.dirname(nestedRoot), nestedRoot];
    lumine.project.getPaths.mock.mockImplementation(() => mockResult2);
    entries = [{ name: "hidden.png", kind: "file" }];
    lumine.config.set("tree-view.hideIgnoredNames", true);
    await service.listFiles(directoryPath);
    globalThis.assertCalledWith(matcher.matches, path.join("photos", "hidden.png"));
  });

  it("anchors ignored names at the directory outside the project", async () => {
    const mockResult3 = [path.join(directoryPath, "unrelated")];
    lumine.project.getPaths.mock.mockImplementation(() => mockResult3);
    entries = [{ name: "hidden.png", kind: "file" }];
    lumine.config.set("tree-view.hideIgnoredNames", true);
    await service.listFiles(directoryPath);
    globalThis.assertCalledWith(matcher.matches, "hidden.png");
  });

  it("returns an empty listing when a directory cannot be read", async () => {
    const mockFailure = Object.assign(new Error("Missing"), { code: "ENOENT" });
    fs.promises.readdir.mock.mockImplementation(() => Promise.reject(mockFailure));
    assert.deepEqual(await service.listFiles(directoryPath), []);
  });

  it("watches standalone directories nonrecursively and releases only its own observation", async (t) => {
    const makeWatcher = () => {
      const emitter = new Emitter();
      let resolveReady;
      const watcher = {
        emitter,
        ready: new Promise((resolve) => {
          resolveReady = resolve;
        }),
        arm: () => resolveReady(),
        dispose: t.mock.fn(() => emitter.dispose()),
        onDidChange: (callback) => emitter.on("change", callback),
        onDidInvalidate: (callback) => emitter.on("invalidate", callback),
        onDidError: (callback) => emitter.on("error", callback),
      };
      return watcher;
    };
    const firstWatcher = makeWatcher();
    const secondWatcher = makeWatcher();
    t.mock.method(
      lumine.fileWatchClient,
      "watchDirectory",
      globalThis.mockResult.sequence([firstWatcher, secondWatcher]),
    );
    const changed = t.mock.fn();
    const secondChanged = t.mock.fn();
    const first = service.watchDirectory(directoryPath, changed);
    const second = service.watchDirectory(directoryPath, secondChanged);
    globalThis.assertCalledWith(lumine.fileWatchClient.watchDirectory, directoryPath, {
      recursive: false,
    });
    assert.equal(first.ready, firstWatcher.ready);
    firstWatcher.arm();
    secondWatcher.arm();
    await Promise.all([first.ready, second.ready]);
    assert.equal(changed.mock.callCount(), 0);
    firstWatcher.emitter.emit("change", [{ action: "updated" }]);
    assert.equal(changed.mock.callCount(), 0);
    firstWatcher.emitter.emit("change", [{ action: "created" }]);
    firstWatcher.emitter.emit("change", [{ action: "deleted" }]);
    firstWatcher.emitter.emit("invalidate", { reason: "recovery" });
    assert.equal(changed.mock.callCount(), 3);
    first.dispose();
    assert.equal(firstWatcher.dispose.mock.callCount(), 1);
    assert.equal(secondWatcher.dispose.mock.callCount(), 0);
    secondWatcher.emitter.emit("change", [{ action: "created" }]);
    assert.equal(secondChanged.mock.callCount(), 1);
    second.dispose();
    assert.equal(secondWatcher.dispose.mock.callCount(), 1);
    assert.equal(treeViewPackage.getTreeViewInstance.mock.callCount(), 0);
  });

  it("releases a pending directory watch during provider teardown and propagates cancelled readiness", async (t) => {
    const emitter = new Emitter();
    let rejectReady;
    const cancelled = Object.assign(new Error("Watch disposed"), { code: "ABORT_ERR" });
    const watcher = {
      ready: new Promise((_resolve, reject) => {
        rejectReady = reject;
      }),
      dispose: t.mock.fn(() => {
        rejectReady(cancelled);
        emitter.dispose();
      }),
      onDidChange: (callback) => emitter.on("change", callback),
      onDidInvalidate: (callback) => emitter.on("invalidate", callback),
      onDidError: (callback) => emitter.on("error", callback),
    };
    const watchDirectoryResult = watcher;
    t.mock.method(lumine.fileWatchClient, "watchDirectory", () => watchDirectoryResult);
    const handle = service.watchDirectory(directoryPath, t.mock.fn());
    const rejection = assert.rejects(handle.ready, (error) => error === cancelled);
    await treeViewPackage.deactivate();
    await rejection;
    assert.equal(watcher.dispose.mock.callCount(), 1);
    handle.dispose();
    assert.equal(watcher.dispose.mock.callCount(), 1);
  });

  it("invalidates on every sorting and visibility setting and disposes the edge subscription", (t) => {
    const callback = t.mock.fn();
    const lease = service.onDidChange(callback);
    const changedSettings = {
      "tree-view.sortMethod": "natural",
      "tree-view.sortByBase": false,
      "tree-view.sortByExtension": true,
      "tree-view.sortFoldersBeforeFiles": false,
      "tree-view.hideIgnoredNames": true,
      "tree-view.hideVcsIgnoredFiles": true,
      "core.ignoredNames": ["service-test-hidden"],
    };
    const ignoredNames = lumine.config.get("core.ignoredNames");
    try {
      for (const [key, value] of Object.entries(changedSettings)) {
        callback.mock.resetCalls();
        lumine.config.set(key, value);
        assert.equal(callback.mock.callCount(), 1);
      }
      lease.dispose();
      callback.mock.resetCalls();
      lumine.config.set("tree-view.sortByExtension", false);
      assert.equal(callback.mock.callCount(), 0);
    } finally {
      lumine.config.set("core.ignoredNames", ignoredNames);
    }
  });

  it("tracks project and repository invalidation and releases subscriptions on provider teardown", async (t) => {
    const emitter = new Emitter();
    const repository = {
      onDidChangeStatusSnapshot: (callback) => emitter.on("snapshot", callback),
    };
    let repositories = [repository];
    const originalGetRepositories = lumine.repositories.getRepositories;
    t.mock.method(lumine.repositories, "getRepositories", () => repositories);
    const originalOnDidChange = lumine.repositories.onDidChange;
    t.mock.method(lumine.repositories, "onDidChange", (callback) =>
      emitter.on("registry", callback),
    );
    const originalOnDidChangePaths = lumine.project.onDidChangePaths;
    t.mock.method(lumine.project, "onDidChangePaths", (callback) => emitter.on("paths", callback));
    const originalOnDidInvalidateFiles = lumine.project.onDidInvalidateFiles;
    t.mock.method(lumine.project, "onDidInvalidateFiles", (callback) =>
      emitter.on("project-invalidation", callback),
    );
    const callback = t.mock.fn();
    service.onDidChange(callback);
    assert.equal(callback.mock.callCount(), 0);
    emitter.emit("snapshot");
    assert.equal(callback.mock.callCount(), 0);
    lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
    callback.mock.resetCalls();
    emitter.emit("snapshot");
    emitter.emit("paths");
    emitter.emit("project-invalidation", { rootPaths: [directoryPath] });
    assert.equal(callback.mock.callCount(), 3);
    repositories = [];
    emitter.emit("registry");
    callback.mock.resetCalls();
    emitter.emit("snapshot");
    assert.equal(callback.mock.callCount(), 0);
    await treeViewPackage.deactivate();
    callback.mock.resetCalls();
    emitter.emit("paths");
    emitter.emit("project-invalidation", { rootPaths: [directoryPath] });
    emitter.emit("registry");
    assert.equal(callback.mock.callCount(), 0);
    lumine.repositories.getRepositories.mock.mockImplementation(originalGetRepositories);
    lumine.repositories.onDidChange.mock.mockImplementation(originalOnDidChange);
    lumine.project.onDidChangePaths.mock.mockImplementation(originalOnDidChangePaths);
    lumine.project.onDidInvalidateFiles.mock.mockImplementation(originalOnDidInvalidateFiles);
    emitter.dispose();
  });
});

describe("TreeView sorting policy refresh", () => {
  it("refreshes the visible tree when the sort method or base-name policy changes", async (t) => {
    const previousMethod = lumine.config.get("tree-view.sortMethod");
    const previousBase = lumine.config.get("tree-view.sortByBase");
    const treeViewPackage = new TreeViewPackage();
    treeViewPackage.initialize();
    treeViewPackage.activate();
    const tree = treeViewPackage.getTreeViewInstance();
    t.mock.method(tree, "refreshVisibility");
    t.mock.method(tree, "updateRoots", () => {});
    try {
      lumine.config.set(
        "tree-view.sortMethod",
        previousMethod === "natural" ? "default" : "natural",
      );
      assert.equal(tree.refreshVisibility.mock.callCount(), 1);
      lumine.config.set("tree-view.sortByBase", !previousBase);
      assert.equal(tree.refreshVisibility.mock.callCount(), 2);
      assert.equal(tree.updateRoots.mock.callCount(), 0);
    } finally {
      await treeViewPackage.deactivate();
      if (previousMethod === undefined) lumine.config.unset("tree-view.sortMethod");
      else lumine.config.set("tree-view.sortMethod", previousMethod);
      if (previousBase === undefined) lumine.config.unset("tree-view.sortByBase");
      else lumine.config.set("tree-view.sortByBase", previousBase);
    }
  });
});

const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");
const fs = require("fs");
const os = require("os");
const path = require("path");

const Directory = require("../../lib/entries/directory");
const repositoryStatusObserver = require("../../lib/status/repository-status-observer");

function repositoryFor(
  t,
  {
    directoryStatusSummary = null,
    pathStatusSummary = null,
    ignoredPaths = [],
    workingDirectory = os.tmpdir(),
  } = {},
) {
  const statusesCallbacks = [];
  return {
    getStatusSnapshot: () => ({
      initialized: true,
      includesIgnored: true,
      files: ignoredPaths.map((path) => ({ path, ignored: true })),
    }),
    getDirectoryStatusSummary: t.mock.fn(globalThis.mockResult.value(directoryStatusSummary)),
    getPathStatusSummary: t.mock.fn(globalThis.mockResult.value(pathStatusSummary)),
    isPathIgnoredCached: t.mock.fn((candidate) => ignoredPaths.includes(candidate)),
    getWorkingDirectory() {
      return workingDirectory;
    },
    isSubmodule() {
      return false;
    },
    // Recorded rather than ignored: firing the callback back is how a spec
    // tells a live subscription from one that was disposed with its entry.
    onDidChangeStatusSnapshot(callback) {
      statusesCallbacks.push(callback);
      return new Disposable(() => {
        const index = statusesCallbacks.indexOf(callback);
        if (index !== -1) statusesCallbacks.splice(index, 1);
      });
    },
    notifyStatusesChanged() {
      for (const callback of statusesCallbacks.slice()) callback();
    },
    subscriberCount() {
      return statusesCallbacks.length;
    },
  };
}

function createDirectory(
  t,
  fullPath,
  repository,
  { isRoot = false, ignoredNames, isExpanded = false, useSyncFS = true } = {},
) {
  const getForPathResult = repository;
  t.mock.method(lumine.repositories, "getForPath", () => getForPathResult);
  return new Directory({
    name: "repository",
    fullPath,
    isRoot,
    expansionState: { isExpanded },
    ignoredNames: ignoredNames ?? { matches: () => false },
    useSyncFS,
  });
}

describe("TreeView Directory decorations and Git status", () => {
  let directory;
  let temporaryDirectories;

  beforeEach(() => {
    temporaryDirectories = [];
  });

  it("recognizes descendants below the filesystem root without matching the root itself", (t) => {
    const root = path.parse(__dirname).root;
    directory = createDirectory(t, root, null, { isRoot: true });
    assert.equal(directory.contains(root), false);
    assert.equal(directory.contains(__dirname), true);
    assert.equal(
      directory.isPathPrefixOf(path.join(root, "docs"), path.join(root, "docs-old")),
      false,
    );
  });

  function makeTemporaryDirectory(name) {
    const directoryPath = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
    temporaryDirectories.push(directoryPath);
    return directoryPath;
  }

  afterEach(() => {
    directory?.destroy();
    for (const directoryPath of temporaryDirectories) {
      // Retries because Windows keeps a directory non-empty until the last handle on a
      // child closes, and `force` swallows only ENOENT.
      fs.rmSync(directoryPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("colors a directory from the repository's directory status summary", (t) => {
    const directoryPath = makeTemporaryDirectory("summary-modified-directory");
    const repository = repositoryFor(t, {
      directoryStatusSummary: { source: "cache", conflicted: false, modified: true, added: false },
    });

    directory = createDirectory(t, directoryPath, repository);

    assert.equal(directory.status, "modified");
    globalThis.assertCalledWith(repository.getDirectoryStatusSummary, directoryPath);
  });

  it("gives conflicts priority over other states", (t) => {
    const directoryPath = makeTemporaryDirectory("summary-conflicted-directory");
    const repository = repositoryFor(t, {
      directoryStatusSummary: {
        source: "snapshot",
        conflicted: true,
        modified: true,
        added: true,
      },
    });

    directory = createDirectory(t, directoryPath, repository);

    assert.equal(directory.status, "conflicted");
  });

  it("stays uncolored when the summary reports nothing below the directory", (t) => {
    const directoryPath = makeTemporaryDirectory("summary-clean-directory");
    const repository = repositoryFor(t, { directoryStatusSummary: null });

    directory = createDirectory(t, directoryPath, repository, { isRoot: true });

    assert.equal(directory.status, null);
    globalThis.assertCalledWith(repository.getDirectoryStatusSummary, directoryPath);
  });

  it("tracks core.ignoredNames separately from Git status", (t) => {
    const directoryPath = makeTemporaryDirectory("ignored-name-directory");
    const repository = repositoryFor(t, { directoryStatusSummary: null });

    directory = createDirectory(t, directoryPath, repository, {
      ignoredNames: { matches: (candidate) => candidate === directoryPath },
    });

    assert.equal(directory.ignoredByName, true);
    assert.equal(directory.status, null);
  });

  it("keeps the Git status of a directory whose path matches core.ignoredNames", (t) => {
    const directoryPath = makeTemporaryDirectory("ignored-name-modified-directory");
    const repository = repositoryFor(t, {
      directoryStatusSummary: { source: "cache", conflicted: false, modified: true, added: false },
    });

    directory = createDirectory(t, directoryPath, repository, {
      ignoredNames: { matches: (candidate) => candidate === directoryPath },
    });

    assert.equal(directory.ignoredByName, true);
    assert.equal(directory.status, "modified");
  });

  it("marks a visible child file whose path matches core.ignoredNames", (t) => {
    const directoryPath = makeTemporaryDirectory("ignored-name-child");
    const ignoredPath = path.join(directoryPath, "debug.log");
    fs.writeFileSync(ignoredPath, "ignored");
    const repository = repositoryFor(t, { directoryStatusSummary: null });

    directory = createDirectory(t, directoryPath, repository, {
      ignoredNames: { matches: (candidate) => candidate === ignoredPath },
    });
    directory.reload();

    assert.equal(directory.entries.get("debug.log").ignoredByName, true);
  });

  it("retains ignored children and their identities when display filters change", (t) => {
    const previousNames = lumine.config.get("tree-view.hideIgnoredNames");
    const previousVcs = lumine.config.get("tree-view.hideVcsIgnoredFiles");
    const directoryPath = makeTemporaryDirectory("retained-ignored-children");
    const ignoredPath = path.join(directoryPath, "debug.log");
    const ignoredDirectoryPath = path.join(directoryPath, "build");
    fs.writeFileSync(ignoredPath, "ignored");
    fs.mkdirSync(ignoredDirectoryPath);
    const repository = repositoryFor(t, { ignoredPaths: [ignoredDirectoryPath] });

    try {
      lumine.config.set("tree-view.hideIgnoredNames", true);
      lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
      directory = createDirectory(t, directoryPath, repository, {
        ignoredNames: { matches: (candidate) => candidate === ignoredPath },
      });
      directory.reload();
      const file = directory.entries.get("debug.log");
      const childDirectory = directory.entries.get("build");
      assert.equal(file.ignoredByName, true);
      assert.equal(childDirectory.status, "ignored");
      const removed = [];
      const added = [];
      directory.onDidRemoveEntries((entries) => removed.push(...entries));
      directory.onDidAddEntries((entries) => added.push(...entries));

      lumine.config.set("tree-view.hideIgnoredNames", false);
      lumine.config.set("tree-view.hideVcsIgnoredFiles", false);
      directory.reload();

      assert.equal(directory.entries.get("debug.log"), file);
      assert.equal(directory.entries.get("build"), childDirectory);
      assert.deepEqual(removed, []);
      assert.deepEqual(added, []);
    } finally {
      lumine.config.set("tree-view.hideIgnoredNames", previousNames);
      lumine.config.set("tree-view.hideVcsIgnoredFiles", previousVcs);
    }
  });

  it("preserves the source path of a synchronously squashed directory for filtering", (t) => {
    const previous = lumine.config.get("tree-view.squashDirectoryNames");
    const directoryPath = makeTemporaryDirectory("squashed-source-path");
    const childPath = path.join(directoryPath, "build");
    const nestedPath = path.join(childPath, "nested");
    fs.mkdirSync(nestedPath, { recursive: true });

    try {
      lumine.config.set("tree-view.squashDirectoryNames", true);
      directory = createDirectory(t, directoryPath, null, { isRoot: true });
      directory.reload();

      const child = directory.entries.get("build");
      assert.equal(child.path, nestedPath);
      assert.equal(child.sourcePath, childPath);
    } finally {
      lumine.config.set("tree-view.squashDirectoryNames", previous);
    }
  });

  for (const useSyncFS of [true, false]) {
    it(`keeps both ends of a compact path distinct from a link with useSyncFS=${useSyncFS}`, async (t) => {
      const previous = lumine.config.get("tree-view.squashDirectoryNames");
      const root = makeTemporaryDirectory("squashed-link");
      // Windows TEMP may contain an 8.3 alias. Give both readers the same
      // junction target while keeping the original path to the link itself.
      const target = fs.realpathSync.native(makeTemporaryDirectory("link-target"));
      const parent = path.join(root, "first", "second");
      const link = path.join(parent, "link");
      const type = process.platform === "win32" ? "junction" : "dir";
      fs.mkdirSync(parent, { recursive: true });
      fs.mkdirSync(path.join(target, "only"));
      fs.symlinkSync(target, link, type);
      try {
        lumine.config.set("tree-view.squashDirectoryNames", true);
        directory = createDirectory(t, root, null, { isRoot: true, useSyncFS });
        if (useSyncFS) directory.reload();
        else await directory.reloadAsync();
        const row = directory.entries.get("first");
        assert.equal(row.path, parent);
        if (useSyncFS) row.reload();
        else await row.reloadAsync();
        const alias = row.entries.get("link");
        assert.ok(alias.symlink);
        assert.equal(alias.path, link);
        assert.equal(alias.realPath, fs.realpathSync(target));
      } finally {
        fs.unlinkSync(link);
        lumine.config.set("tree-view.squashDirectoryNames", previous);
      }
    });
  }
});

// The registry discovers repositories asynchronously — it scans each project
// root for nested checkouts once the window is up — so an entry is routinely
// built before the repository it belongs to exists. It used to learn about one
// only by being thrown away and rebuilt.
describe("TreeView Directory repository routing", () => {
  let directory;
  let temporaryDirectories;

  beforeEach(() => {
    temporaryDirectories = [];
  });

  function makeTemporaryDirectory(name) {
    const directoryPath = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
    temporaryDirectories.push(directoryPath);
    return directoryPath;
  }

  afterEach(() => {
    directory?.destroy();
    for (const directoryPath of temporaryDirectories) {
      fs.rmSync(directoryPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("adopts a repository that did not exist when the directory was built", async (t) => {
    const directoryPath = makeTemporaryDirectory("late-repository");
    directory = createDirectory(t, directoryPath, null);
    assert.equal(directory.status, null);

    const repository = repositoryFor(t, {
      directoryStatusSummary: { source: "cache", conflicted: false, modified: true, added: false },
    });
    const mockResult = repository;
    lumine.repositories.getForPath.mock.mockImplementation(() => mockResult);
    const statuses = [];
    directory.onDidStatusChange((status) => statuses.push(status));

    repositoryStatusObserver.repositoriesChanged();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(directory.status, "modified");
    assert.deepEqual(statuses, ["modified"]);

    // The subscription is live, so the repository's later reports land too.
    repository.getDirectoryStatusSummary.mock.mockImplementation(() => null);
    repository.notifyStatusesChanged();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(directory.status, null);
    assert.deepEqual(statuses, ["modified", null]);
  });

  it("subscribes once however often repository routing changes", async (t) => {
    const directoryPath = makeTemporaryDirectory("late-repository-resubscribe");
    const repository = repositoryFor(t, { directoryStatusSummary: null });
    directory = createDirectory(t, directoryPath, repository);
    assert.equal(repository.subscriberCount(), 1);

    repositoryStatusObserver.repositoriesChanged();
    repositoryStatusObserver.repositoriesChanged();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(repository.subscriberCount(), 1);
  });

  it("shares one repository subscription with every loaded child", (t) => {
    const directoryPath = makeTemporaryDirectory("shared-repository-subscription");
    fs.writeFileSync(path.join(directoryPath, "first.js"), "");
    fs.writeFileSync(path.join(directoryPath, "second.js"), "");
    const repository = repositoryFor(t, { directoryStatusSummary: null });

    directory = createDirectory(t, directoryPath, repository);
    directory.reload();

    assert.equal(directory.entries.size, 2);
    assert.equal(repository.subscriberCount(), 1);
  });

  it("hands the repository to the entries it has already loaded", async (t) => {
    const directoryPath = makeTemporaryDirectory("late-repository-children");
    const filePath = path.join(directoryPath, "index.js");
    fs.writeFileSync(filePath, "");
    directory = createDirectory(t, directoryPath, null);
    directory.reload();
    assert.equal(directory.entries.get("index.js").status, null);

    const repository = repositoryFor(t, {
      pathStatusSummary: { source: "cache", conflicted: false, modified: true, added: false },
    });
    const mockResult2 = repository;
    lumine.repositories.getForPath.mock.mockImplementation(() => mockResult2);

    repositoryStatusObserver.repositoriesChanged();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(directory.entries.get("index.js").status, "modified");
  });

  it("invalidates visibility without re-reading children when their repository changes", async (t) => {
    const originalHideVcsIgnoredFiles = lumine.config.get("tree-view.hideVcsIgnoredFiles");
    const directoryPath = makeTemporaryDirectory("late-repository-ignored");
    const ignoredPath = path.join(directoryPath, "build.log");
    fs.writeFileSync(ignoredPath, "");
    fs.writeFileSync(path.join(directoryPath, "index.js"), "");

    try {
      lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
      directory = createDirectory(t, directoryPath, null, { isExpanded: true });
      directory.reload();
      assert.deepEqual(Array.from(directory.entries.keys()).sort(), ["build.log", "index.js"]);

      const repository = repositoryFor(t, { ignoredPaths: [ignoredPath] });
      const mockResult3 = repository;
      lumine.repositories.getForPath.mock.mockImplementation(() => mockResult3);
      const originalEntries = new Map(directory.entries);
      const removed = [];
      directory.onDidRemoveEntries((entries) => removed.push(...entries));
      const visibilityChanged = t.mock.fn();
      directory.onDidChangeVisibility(visibilityChanged);
      t.mock.method(directory, "reload");

      repositoryStatusObserver.repositoriesChanged();
      await new Promise((resolve) => setImmediate(resolve));

      assert.deepEqual(Array.from(directory.entries.keys()).sort(), ["build.log", "index.js"]);
      for (const [name, entry] of originalEntries) {
        assert.equal(directory.entries.get(name), entry);
      }
      assert.equal(directory.entries.get("build.log").status, "ignored");
      assert.equal(visibilityChanged.mock.callCount(), 1);
      assert.equal(directory.reload.mock.callCount(), 0);
      assert.deepEqual(removed, []);
    } finally {
      lumine.config.set("tree-view.hideVcsIgnoredFiles", originalHideVcsIgnoredFiles);
    }
  });

  it("invalidates visibility and retains models when a snapshot changes ignored paths", async (t) => {
    const previous = lumine.config.get("tree-view.hideVcsIgnoredFiles");
    const directoryPath = makeTemporaryDirectory("changed-repository-ignored");
    const ignoredPath = path.join(directoryPath, "build.log");
    fs.writeFileSync(ignoredPath, "");
    fs.writeFileSync(path.join(directoryPath, "index.js"), "");
    const ignoredPaths = [];
    const repository = repositoryFor(t, { ignoredPaths });
    try {
      lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
      directory = createDirectory(t, directoryPath, repository, { isExpanded: true });
      directory.reload();
      assert.deepEqual(Array.from(directory.entries.keys()).sort(), ["build.log", "index.js"]);
      const ignoredEntry = directory.entries.get("build.log");
      const visibilityChanged = t.mock.fn();
      directory.onDidChangeVisibility(visibilityChanged);
      t.mock.method(directory, "reload");
      ignoredPaths.push(ignoredPath);
      repository.notifyStatusesChanged();
      await conditionPromise(() => visibilityChanged.mock.callCount() === 1);
      assert.equal(directory.entries.get("build.log"), ignoredEntry);
      assert.equal(ignoredEntry.status, "ignored");
      ignoredPaths.length = 0;
      repository.notifyStatusesChanged();
      await conditionPromise(() => visibilityChanged.mock.callCount() === 2);
      assert.equal(directory.entries.get("build.log"), ignoredEntry);
      assert.equal(ignoredEntry.status, null);
      assert.equal(directory.reload.mock.callCount(), 0);
    } finally {
      lumine.config.set("tree-view.hideVcsIgnoredFiles", previous);
    }
  });
});

describe("TreeView Directory watch lifecycle", () => {
  let directory;
  let directoryPath;

  function abortError() {
    return Object.assign(new Error(`File observation cancelled: ${directoryPath}`), {
      name: "AbortError",
      code: "ABORT_ERR",
      path: directoryPath,
    });
  }

  function createPendingWatcher(t) {
    let resolveReady;
    let rejectReady;
    const watcher = {
      ready: new Promise((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      }),
      dispose: t.mock.fn(),
      onDidChange: () => new Disposable(),
      onDidInvalidate: () => new Disposable(),
      onDidError: () => new Disposable(),
    };
    return { watcher, resolveReady, rejectReady };
  }

  beforeEach(() => {
    directoryPath = fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-watch-"));
  });

  afterEach(() => {
    directory?.destroy();
    fs.rmSync(directoryPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("silences cancellation when destroyed while its watcher is becoming ready", async (t) => {
    const { watcher, rejectReady } = createPendingWatcher(t);
    watcher.dispose.mock.mockImplementation(() => rejectReady(abortError()));
    const watchDirectoryResult = watcher;
    t.mock.method(lumine.fileWatchClient, "watchDirectory", () => watchDirectoryResult);
    t.mock.method(console, "error", () => {});
    directory = createDirectory(t, directoryPath, repositoryFor(t));

    const watching = directory.watch();
    await Promise.resolve();
    globalThis.assertCalledWith(lumine.fileWatchClient.watchDirectory, directoryPath, undefined);

    directory.destroy();
    directory = null;
    await watching;

    assert.ok(watcher.dispose.mock.callCount() > 0);
    assert.equal(console.error.mock.callCount(), 0);
  });

  it("silences cancellation from the current watcher and releases it", async (t) => {
    const { watcher, rejectReady } = createPendingWatcher(t);
    const watchDirectoryResult2 = watcher;
    t.mock.method(lumine.fileWatchClient, "watchDirectory", () => watchDirectoryResult2);
    t.mock.method(console, "error", () => {});
    directory = createDirectory(t, directoryPath, repositoryFor(t));

    const watching = directory.watch();
    await Promise.resolve();
    rejectReady(abortError());
    await watching;

    assert.ok(watcher.dispose.mock.callCount() > 0);
    assert.equal(directory.watchSubscription, null);
    assert.equal(console.error.mock.callCount(), 0);
  });

  it("reports a failure from the current watcher and releases it", async (t) => {
    const { watcher, rejectReady } = createPendingWatcher(t);
    const watchDirectoryResult3 = watcher;
    t.mock.method(lumine.fileWatchClient, "watchDirectory", () => watchDirectoryResult3);
    t.mock.method(console, "error", () => {});
    directory = createDirectory(t, directoryPath, repositoryFor(t));
    const error = new Error("watch failed");

    const watching = directory.watch();
    await Promise.resolve();
    rejectReady(error);
    await watching;

    assert.ok(watcher.dispose.mock.callCount() > 0);
    assert.equal(directory.watchSubscription, null);
    assert.deepEqual(globalThis.callArgs(console.error), [[error]]);
  });
});

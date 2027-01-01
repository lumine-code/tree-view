const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const path = require("path");
const { Disposable } = require("lumine");
const Directory = require("../../lib/entries/directory");
const fs = require("../../lib/operations/fs-compat");

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

function statsFor(kind, size = 123) {
  return {
    size,
    atime: new Date(0),
    birthtime: new Date(1700000000001),
    ctime: new Date(1700000000002),
    mtime: new Date(1700000000003),
    isDirectory: () => kind === "directory",
    isFile: () => kind === "file",
    isSymbolicLink: () => kind === "symlink",
  };
}

describe("TreeView Directory asynchronous initial loading", () => {
  let directory;
  let entries;
  let pendingGates;
  let watcherReady;
  let watcher;
  let originalSettings;
  let nativePromises;
  const directoryPath = path.join(os.tmpdir(), "tree-view-mocked-async");
  const settings = {
    "tree-view.sortMethod": "default",
    "tree-view.sortByBase": true,
    "tree-view.sortByExtension": false,
    "tree-view.sortFoldersBeforeFiles": true,
    "tree-view.squashDirectoryNames": false,
    "tree-view.hideIgnoredNames": false,
    "tree-view.hideVcsIgnoredFiles": false,
  };

  function gate(fallback = []) {
    let resolvePromise;
    let rejectPromise;
    let settled = false;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const pending = {
      promise,
      resolve(value = fallback) {
        if (settled) return;
        settled = true;
        resolvePromise(value);
      },
      reject(error) {
        if (settled) return;
        settled = true;
        rejectPromise(error);
      },
    };
    pendingGates.push(pending);
    return pending;
  }

  function entryForPath(fullPath) {
    return entries.find((entry) => entry.name === path.basename(fullPath));
  }

  function isFixturePath(fullPath) {
    return (
      typeof fullPath === "string" &&
      (fullPath === directoryPath || fullPath.startsWith(directoryPath + path.sep))
    );
  }

  function mockAsync(method, implementation) {
    // fs-compat exposes Node's shared promises object. Restrict these mocks
    // to the fixture so background editor reads retain their real behavior.
    fs.promises[method].mock.mockImplementation((fullPath, ...args) => {
      if (isFixturePath(fullPath)) {
        return implementation(fullPath, ...args);
      }
      return nativePromises[method](fullPath, ...args);
    });
  }

  function asyncCallCount(method) {
    return globalThis.callArgs(fs.promises[method]).filter(([fullPath]) => isFixturePath(fullPath))
      .length;
  }

  function createDirectory({ useSyncFS = false, ignoredNames = { matches: () => false } } = {}) {
    return new Directory({
      name: "mocked-async",
      fullPath: directoryPath,
      isRoot: true,
      ignoredNames,
      useSyncFS,
    });
  }

  beforeEach((t) => {
    entries = [{ name: "first.txt", kind: "file" }];
    pendingGates = [];
    originalSettings = new Map();
    for (const [key, value] of Object.entries(settings)) {
      originalSettings.set(key, lumine.config.get(key));
      lumine.config.set(key, value);
    }
    t.mock.method(lumine.repositories, "getForPath", () => null);
    const isCaseInsensitiveResult = process.platform === "win32";
    t.mock.method(fs, "isCaseInsensitive", () => isCaseInsensitiveResult);
    t.mock.method(fs, "realpath", (fullPath, callback) => callback(null, fullPath));
    t.mock.method(fs, "realpathSync", (fullPath) => fullPath);
    t.mock.method(fs, "existsSync", () => true);
    t.mock.method(fs, "readdirSync", () => entries.map((entry) => entry.name));
    t.mock.method(fs, "lstatSyncNoException", (fullPath) => {
      const entry = entryForPath(fullPath);
      return entry ? statsFor(entry.symlink ? "symlink" : entry.kind) : false;
    });
    t.mock.method(fs, "statSyncNoException", (fullPath) => {
      const entry = entryForPath(fullPath);
      return entry ? statsFor(entry.kind) : false;
    });
    nativePromises = Object.fromEntries(
      ["readdir", "lstat", "stat", "realpath"].map((method) => [method, fs.promises[method]]),
    );
    for (const method of Object.keys(nativePromises)) t.mock.method(fs.promises, method, () => {});
    mockAsync("readdir", async () => entries.map((entry) => entry.name));
    mockAsync("lstat", async (fullPath) => {
      const entry = entryForPath(fullPath);
      if (!entry) throw Object.assign(new Error("Entry disappeared"), { code: "ENOENT" });
      return statsFor(entry.symlink ? "symlink" : entry.kind);
    });
    mockAsync("stat", async (fullPath) => {
      const entry = entryForPath(fullPath);
      if (!entry) throw Object.assign(new Error("Target disappeared"), { code: "ENOENT" });
      return statsFor(entry.kind);
    });
    mockAsync("realpath", async (fullPath) => fullPath);
    watcherReady = gate(undefined);
    watcher = {
      ready: watcherReady.promise,
      dispose: t.mock.fn(),
      onDidChange: () => new Disposable(),
      onDidInvalidate: () => new Disposable(),
      onDidError: () => new Disposable(),
    };
    const watchDirectoryResult = watcher;
    t.mock.method(lumine.fileWatchClient, "watchDirectory", () => watchDirectoryResult);
    directory = createDirectory();
  });

  afterEach(async () => {
    directory.destroy();
    for (const pending of pendingGates) pending.resolve();
    await nextTurn();
    for (const [key, value] of originalSettings) {
      if (value === undefined) lumine.config.unset(key);
      else lumine.config.set(key, value);
    }
  });

  it("shares an expansion and publishes children before its watcher is ready", async (t) => {
    const read = gate();
    mockAsync("readdir", () => read.promise);
    const expanded = t.mock.fn();
    directory.onDidExpand(expanded);

    const firstExpansion = directory.expand();
    const secondExpansion = directory.expand();
    const settled = t.mock.fn();
    firstExpansion.then(settled);
    assert.equal(secondExpansion, firstExpansion);
    assert.equal(directory.entries.size, 0);
    assert.equal(fs.readdirSync.mock.callCount(), 0);
    assert.equal(fs.lstatSyncNoException.mock.callCount(), 0);

    read.resolve(["first.txt"]);
    await directory.entriesLoadedPromise;
    await nextTurn();

    assert.deepEqual(Array.from(directory.entries.keys()), ["first.txt"]);
    assert.equal(asyncCallCount("readdir"), 1);
    assert.equal(lumine.fileWatchClient.watchDirectory.mock.callCount(), 1);
    assert.equal(settled.mock.callCount(), 0);
    assert.equal(expanded.mock.callCount(), 0);

    watcherReady.resolve();
    await firstExpansion;

    assert.ok(settled.mock.callCount() > 0);
    assert.equal(expanded.mock.callCount(), 1);
  });

  for (const phase of ["readdir", "lstat"]) {
    for (const action of ["unwatch", "collapse", "destroy"]) {
      it(`settles ${action} while ${phase} is pending without publishing stale entries`, async (t) => {
        const pending = gate(phase === "readdir" ? [] : statsFor("file"));
        mockAsync(phase, () => pending.promise);
        const added = t.mock.fn();
        const expanded = t.mock.fn();
        directory.onDidAddEntries(added);
        directory.onDidExpand(expanded);
        const expansion = directory.expand();
        const settled = t.mock.fn();
        expansion.then(settled);
        await nextTurn();
        assert.ok(asyncCallCount(phase) > 0);

        directory[action]();
        await flushMicrotasks();
        assert.ok(settled.mock.callCount() > 0);

        pending.resolve(phase === "readdir" ? ["first.txt"] : statsFor("file"));
        watcherReady.resolve();
        await expansion;
        await nextTurn();

        assert.equal(directory.entries.size, 0);
        assert.equal(added.mock.callCount(), 0);
        assert.equal(expanded.mock.callCount(), 0);
        assert.equal(lumine.fileWatchClient.watchDirectory.mock.callCount(), 0);
      });
    }
  }

  for (const action of ["unwatch", "collapse", "destroy"]) {
    it(`settles ${action} after children load while watcher readiness remains pending`, async (t) => {
      const expanded = t.mock.fn();
      directory.onDidExpand(expanded);
      const expansion = directory.expand();
      const settled = t.mock.fn();
      expansion.then(settled);
      await directory.entriesLoadedPromise;
      await nextTurn();
      const model = directory.entries.get("first.txt");
      assert.notEqual(model, undefined);
      assert.equal(lumine.fileWatchClient.watchDirectory.mock.callCount(), 1);
      assert.equal(settled.mock.callCount(), 0);

      directory[action]();
      await flushMicrotasks();

      // The fake watcher does not resolve or reject ready on disposal. The
      // expansion itself must settle without depending on native readiness.
      assert.ok(settled.mock.callCount() > 0);
      assert.equal(watcher.dispose.mock.callCount(), 1);
      assert.equal(model.destroyed, true);
      assert.equal(directory.entries.size, 0);
      assert.equal(expanded.mock.callCount(), 0);

      watcherReady.resolve();
      await expansion;
      await nextTurn();
      assert.equal(expanded.mock.callCount(), 0);
      assert.equal(directory.entries.size, 0);
    });
  }

  it("settles collapse while the realpath preceding watcher creation is pending", async (t) => {
    const realpath = gate(undefined);
    let resolutionCount = 0;
    t.mock.method(directory, "loadRealPathPromise", () => {
      resolutionCount++;
      return resolutionCount === 1 ? Promise.resolve() : realpath.promise;
    });
    const expanded = t.mock.fn();
    directory.onDidExpand(expanded);
    const expansion = directory.expand();
    const settled = t.mock.fn();
    expansion.then(settled);
    await directory.entriesLoadedPromise;
    await nextTurn();
    assert.equal(resolutionCount, 2);
    assert.equal(lumine.fileWatchClient.watchDirectory.mock.callCount(), 0);
    assert.equal(settled.mock.callCount(), 0);

    directory.collapse();
    await flushMicrotasks();
    assert.ok(settled.mock.callCount() > 0);
    assert.equal(directory.entries.size, 0);

    realpath.resolve();
    await expansion;
    await nextTurn();
    assert.equal(lumine.fileWatchClient.watchDirectory.mock.callCount(), 0);
    assert.equal(expanded.mock.callCount(), 0);
  });

  for (const action of ["collapse", "destroy"]) {
    it(`destroys every published model when ${action} occurs in an add handler`, async (t) => {
      entries = Array.from({ length: 600 }, (_, index) => ({
        name: `file-${String(index).padStart(3, "0")}.txt`,
        kind: "file",
      }));
      const publications = [];
      const expanded = t.mock.fn();
      directory.onDidExpand(expanded);
      directory.onDidAddEntries((models) => {
        publications.push(models);
        if (publications.length === 1) directory[action]();
      });

      await directory.expand();
      await nextTurn();

      assert.equal(publications.length, 1);
      assert.equal(publications[0].length, entries.length);
      for (const model of publications[0]) assert.equal(model.destroyed, true);
      assert.equal(directory.entries.size, 0);
      assert.equal(lumine.fileWatchClient.watchDirectory.mock.callCount(), 0);
      assert.equal(expanded.mock.callCount(), 0);
    });
  }

  it("keeps a re-expansion authoritative when the cancelled read finishes last", async (t) => {
    const firstRead = gate();
    const secondRead = gate();
    const reads = [firstRead.promise, secondRead.promise];
    mockAsync("readdir", () => reads.shift());
    const expanded = t.mock.fn();
    directory.onDidExpand(expanded);
    const firstExpansion = directory.expand();
    await nextTurn();
    directory.collapse();

    entries = [{ name: "fresh.txt", kind: "file" }];
    const secondExpansion = directory.expand();
    const secondSettled = t.mock.fn();
    secondExpansion.then(secondSettled);
    secondRead.resolve(["fresh.txt"]);
    await directory.entriesLoadedPromise;
    await nextTurn();
    firstRead.resolve(["stale.txt"]);
    await firstExpansion;
    await nextTurn();

    assert.deepEqual(Array.from(directory.entries.keys()), ["fresh.txt"]);
    assert.equal(secondSettled.mock.callCount(), 0);
    watcherReady.resolve();
    await secondExpansion;
    assert.equal(expanded.mock.callCount(), 1);
    assert.equal(lumine.fileWatchClient.watchDirectory.mock.callCount(), 1);
  });

  it("keeps a synchronous reload authoritative over an older asynchronous scan", async () => {
    const read = gate();
    mockAsync("readdir", () => read.promise);
    const expansion = directory.expand();
    await nextTurn();

    entries = [{ name: "fresh.txt", kind: "file" }];
    directory.reload();
    const freshModel = directory.entries.get("fresh.txt");
    assert.notEqual(freshModel, undefined);
    assert.deepEqual(directory.getEntries(), ["fresh.txt"]);

    read.resolve(["stale.txt"]);
    watcherReady.resolve();
    await expansion;
    await nextTurn();

    assert.deepEqual(Array.from(directory.entries.keys()), ["fresh.txt"]);
    assert.equal(directory.entries.get("fresh.txt"), freshModel);
    assert.equal(freshModel.destroyed, false);
  });

  it("coalesces overlapping refreshes into a final rescan with the latest entries", async (t) => {
    const firstRead = gate();
    const latestRead = gate();
    const reads = [firstRead.promise, latestRead.promise];
    mockAsync("readdir", () => reads.shift());
    const publications = [];
    directory.onDidChangeEntries(({ added }) =>
      publications.push(added.map((entry) => entry.name)),
    );
    const firstLoading = directory.reloadAsync();
    const firstSettled = t.mock.fn();
    firstLoading.then(firstSettled);
    await nextTurn();

    entries = [
      { name: "outdated.txt", kind: "file" },
      { name: "latest.txt", kind: "file" },
    ];
    const latestLoading = directory.reloadAsync({ rescan: true });
    const overlappingLoading = directory.reloadAsync({ rescan: true });
    assert.equal(latestLoading, firstLoading);
    assert.equal(overlappingLoading, firstLoading);
    await flushMicrotasks();
    assert.equal(asyncCallCount("readdir"), 1);
    assert.equal(firstSettled.mock.callCount(), 0);

    firstRead.resolve(["outdated.txt"]);
    await nextTurn();
    assert.equal(asyncCallCount("readdir"), 2);
    assert.equal(firstSettled.mock.callCount(), 0);
    latestRead.resolve(["latest.txt"]);
    await latestLoading;
    const latestModel = directory.entries.get("latest.txt");

    await firstLoading;
    await nextTurn();
    assert.equal(asyncCallCount("readdir"), 2);
    assert.deepEqual(Array.from(directory.entries.keys()), ["latest.txt"]);
    assert.equal(directory.entries.get("latest.txt"), latestModel);
    assert.deepEqual(publications, [["latest.txt"]]);
  });

  it("builds normalized paths for wide inventories and refreshes the source of a compact row", async () => {
    lumine.config.set("tree-view.squashDirectoryNames", true);
    entries = Array.from({ length: 518 }, (_, i) => ({ name: `file ${i} #%.txt`, kind: "file" }));
    entries.push({ name: "folder", kind: "directory" });
    const folder = path.join(directoryPath, "folder");
    const nested = path.join(folder, "nested");
    const list = entries.map(({ name }) => name);
    mockAsync("readdir", async (dir) => {
      if (dir === directoryPath) return list;
      if (dir === folder) return ["nested"];
      return [];
    });
    mockAsync("lstat", async (file) =>
      statsFor(file === folder || file === nested ? "directory" : "file"),
    );
    await directory.reloadAsync();
    const original = directory.entries.get("folder");
    assert.equal(original.sourcePath, folder);
    assert.equal(original.path, nested);
    const expected = list.map((name) => path.join(directoryPath, name));
    assert.deepEqual(
      list.map((name) => {
        const entry = directory.entries.get(name);
        return entry.sourcePath ?? entry.path;
      }),
      expected,
    );
    fs.promises.lstat.mock.resetCalls();
    await directory.reloadAsync({ rescan: true });
    assert.ok(directory.entries.get("folder") === original, "retained the compact directory");
    const reads = globalThis
      .callArgs(fs.promises.lstat)
      .map(([file]) => file)
      .filter(isFixturePath);
    assert.deepEqual(reads.toSorted(), expected.toSorted());
  });

  it("checks a write without listing siblings and reads only new or changed names on a wide refresh", async () => {
    entries = Array.from({ length: 600 }, (_, i) => ({ name: `file-${i}`, kind: "file" }));
    await directory.reloadAsync();
    const retained = directory.entries.get("file-0");
    const old = directory.entries.get("file-2");
    fs.promises.readdir.mock.resetCalls();
    fs.promises.lstat.mock.resetCalls();
    await directory.reloadAsync({ rescan: true, changedNames: new Set(["file-0"]) });
    assert.equal(asyncCallCount("readdir"), 0);
    assert.equal(asyncCallCount("lstat"), 1);
    fs.promises.lstat.mock.resetCalls();
    entries[1].name = "renamed";
    entries[2].kind = "directory";
    entries.push({ name: "also-new", kind: "file" });
    await directory.reloadAsync({
      rescan: true,
      changedNames: new Set(["file-1", "renamed", "file-2"]),
    });
    assert.equal(asyncCallCount("readdir"), 1);
    assert.equal(asyncCallCount("lstat"), 3);
    assert.ok(directory.entries.get("file-0") === retained, "untouched model survives");
    assert.ok(directory.entries.get("file-2") instanceof Directory);
    assert.ok(old.destroyed);
    assert.equal(directory.entries.has("file-1"), false);
    assert.ok(directory.entries.has("also-new"));
    assert.equal(directory.entries.get("file-2").indexInParentDirectory, 0);
  });

  it("limits metadata reads across a wide write burst and publishes replacements together", async () => {
    entries = Array.from({ length: 720 }, (_, i) => ({ name: `file-${i}`, kind: "file" }));
    let active = 0;
    let peak = 0;
    let replace = 0;
    mockAsync("lstat", async (target) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      const index = Number(path.basename(target).slice(5));
      return { ...statsFor("file"), ino: index < replace ? 2 : 1 };
    });
    await directory.reloadAsync();
    const before = new Map(directory.entries);
    const publications = [];
    directory.onDidChangeEntries((change) => publications.push(change));
    const changedNames = new Set(
      entries
        .slice(0, 512)
        .map(({ name }) => name)
        .reverse(),
    );
    const refresh = () => directory.reloadAsync({ rescan: true, changedNames });
    peak = 0;
    fs.promises.readdir.mock.resetCalls();
    fs.promises.lstat.mock.resetCalls();
    await refresh();
    assert.equal(publications.length, 0);
    replace = 96;
    await refresh();
    assert.equal(peak, 16);
    assert.equal(asyncCallCount("readdir"), 0);
    assert.equal(asyncCallCount("lstat"), 1024);
    assert.equal(publications.length, 1);
    assert.equal(publications[0].sameSlots, true);
    assert.equal(publications[0].added.length, replace);
    for (const [i, file] of publications[0].added.entries()) {
      assert.equal(file.indexInParentDirectory, i);
      assert.ok(before.get(file.name).destroyed);
    }
    assert.ok(before.get("file-511") === directory.entries.get("file-511"), "write retained");
    replace = 600;
    for (const { name } of entries.slice(512, 600)) changedNames.add(name);
    await refresh();
    assert.equal(asyncCallCount("lstat"), 1624);
    assert.equal(asyncCallCount("readdir"), 1);
    assert.equal(publications.length, 2);
    assert.equal(publications[1].sameSlots, false);
    assert.equal(publications[1].added.length, 504);
  });

  it("enumerates a deletion burst without probing vanished files and resumes named writes", async () => {
    let change;
    watcher.onDidChange = (callback) => {
      change = callback;
      return new Disposable();
    };
    entries = Array.from({ length: 200 }, (_, i) => ({ name: `file-${i}`, kind: "file" }));
    await directory.reloadAsync();
    const watching = directory.watch();
    await nextTurn();
    fs.promises.readdir.mock.resetCalls();
    fs.promises.lstat.mock.resetCalls();
    change(
      entries.splice(0, 80).map(({ name }) => ({
        action: "deleted",
        path: path.join(directoryPath, name),
      })),
    );
    await conditionPromise(() => directory.entries.size === 120, "removed the missing rows");
    assert.equal(asyncCallCount("lstat"), 0);
    change(
      entries.map(({ name }) => ({ action: "updated", path: path.join(directoryPath, name) })),
    );
    await conditionPromise(
      () => !directory.watchReloadTimer && !directory.listingTask,
      "finished writes",
    );
    assert.equal(asyncCallCount("lstat"), 120);
    assert.equal(asyncCallCount("readdir"), 1);
    directory.collapse();
    watcherReady.resolve();
    await watching;
  });

  it("handles coalesced kind changes and restores full coverage on invalidation", async (t) => {
    let change, invalidate;
    watcher.onDidChange = (callback) => {
      change = callback;
      return new Disposable();
    };
    watcher.onDidInvalidate = (callback) => {
      invalidate = callback;
      return new Disposable();
    };
    const access = fs.promises.access;
    t.mock.method(fs.promises, "access", async (target, ...args) => {
      if (target !== directoryPath) return access(target, ...args);
    });
    entries.push({ name: "second.txt", kind: "file" });
    watcherReady.resolve();
    await directory.expand();
    await conditionPromise(
      () => directory.listingGeneration >= 2 && !directory.listingTask,
      "initial watch reconciliation",
    );
    const target = path.join(directoryPath, "first.txt");
    const before = directory.entries.get("first.txt");
    entries[0].kind = "directory";
    change([{ action: "updated", path: target }]);
    await conditionPromise(
      () => directory.entries.get("first.txt") instanceof Directory,
      "coalesced file-to-directory replacement",
    );
    assert.ok(before.destroyed);
    entries[1].kind = "directory";
    change([{ action: "updated", path: target }]);
    invalidate({ reason: "queue-overflow" });
    await conditionPromise(
      () => directory.entries.get("second.txt") instanceof Directory,
      "invalidation supersedes a named read",
    );
    directory.collapse();
    change([{ action: "updated", path: target }]);
    assert.equal(directory.watchReloadTimer, null);
    assert.equal(directory.entries.size, 0);
  });

  it("combines a replacement and a second named refresh while metadata is pending", async () => {
    entries.push({ name: "second.txt", kind: "file" });
    await directory.reloadAsync();
    const started = gate();
    const release = gate();
    let held = false;
    mockAsync("lstat", async (fullPath) => {
      if (!held) {
        held = true;
        started.resolve();
        await release.promise;
        return statsFor("file");
      }
      return statsFor(entryForPath(fullPath).kind);
    });
    const loading = directory.reloadAsync({ rescan: true, changedNames: new Set(["first.txt"]) });
    await started.promise;
    entries[0].kind = entries[1].kind = "directory";
    const next = directory.reloadAsync({ rescan: true, changedNames: new Set(["second.txt"]) });
    release.resolve();
    await Promise.all([loading, next]);
    for (const model of directory.entries.values()) assert.ok(model instanceof Directory);
  });

  it("uses a newer full scan when the readiness check finishes late", async (t) => {
    const entered = gate();
    const release = gate();
    const access = fs.promises.access;
    t.mock.method(fs.promises, "access", async (target, ...args) => {
      if (target !== directoryPath) return access(target, ...args);
      entered.resolve();
      await release.promise;
    });
    watcherReady.resolve();
    await directory.expand();
    await entered.promise;
    entries.push({ name: "new.txt", kind: "file" });
    await directory.reloadAsync({ rescan: true });
    release.resolve();
    await nextTurn();
    assert.equal(asyncCallCount("readdir"), 2, "one initial listing and one explicit refresh");
    assert.ok(directory.entries.has("new.txt"));
  });

  it("publishes isolated edits promptly and bounds continuous membership bursts", async (t) => {
    let change;
    watcher.onDidChange = (callback) => {
      change = callback;
      return new Disposable();
    };
    const watching = directory.watch();
    await nextTurn();
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const batches = [];
    t.mock.method(directory, "reloadAsync", async ({ changedNames }) => {
      batches.push([...changedNames]);
    });
    const advance = (ms) => {
      now += ms;
      t.mock.timers.tick(ms);
    };
    const create = (name) => change([{ action: "created", path: path.join(directoryPath, name) }]);
    create("first");
    advance(16);
    assert.deepEqual(batches, [["first"]]);
    for (const name of ["a", "b", "c", "d", "e"]) {
      create(name);
      advance(40);
    }
    assert.deepEqual(batches[1], ["a", "b", "c", "d", "e"]);
    create("tail");
    advance(79);
    assert.equal(batches.length, 2);
    advance(1);
    assert.deepEqual(batches[2], ["tail"]);
    create("cancelled");
    directory.collapse();
    advance(200);
    watcherReady.resolve();
    await watching;
    assert.equal(batches.length, 3);
  });

  it("retains a complete listing on transient I/O errors and removes a genuinely missing file", async () => {
    await directory.reloadAsync();
    const retained = directory.entries.get("first.txt");
    const locked = async () => {
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    };
    mockAsync("readdir", locked);
    await directory.reloadAsync({ rescan: true });
    assert.ok(directory.entries.get("first.txt") === retained, "directory read was inconclusive");
    mockAsync("readdir", async () => ["first.txt"]);
    mockAsync("lstat", locked);
    await directory.reloadAsync({ rescan: true, changedNames: new Set(["first.txt"]) });
    assert.ok(directory.entries.get("first.txt") === retained, "metadata read was inconclusive");
    mockAsync("lstat", async () => {
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    });
    await directory.reloadAsync({ rescan: true, changedNames: new Set(["first.txt"]) });
    assert.ok(retained.destroyed);
    assert.equal(directory.entries.size, 0);
  });

  it("enumerates changed spelling and sibling links but skips inventory for plain replacements", async () => {
    let ino = 1;
    mockAsync("lstat", async (target) => ({
      ...statsFor(entryForPath(target)?.symlink ? "symlink" : "file"),
      ino,
    }));
    await directory.reloadAsync();
    const refresh = () =>
      directory.reloadAsync({ rescan: true, changedNames: new Set(["first.txt"]) });
    const original = directory.entries.get("first.txt");
    fs.promises.readdir.mock.resetCalls();
    ino++;
    await refresh();
    assert.equal(asyncCallCount("readdir"), 0);
    assert.ok(original.destroyed);
    assert.equal(directory.entries.get("first.txt").stats.ino, ino);

    entries.push({ name: "link", kind: "file", symlink: true });
    await directory.reloadAsync();
    ino++;
    fs.promises.readdir.mock.resetCalls();
    await refresh();
    assert.equal(asyncCallCount("readdir"), 1);
    entries.pop();
    await directory.reloadAsync();
    assert.equal(directory.symlinkCount, 0);
    entries[0].name = "FIRST.txt";
    mockAsync("realpath", async (target) =>
      target === directoryPath ? target : path.join(directoryPath, "FIRST.txt"),
    );
    ino++;
    await refresh();
    assert.deepEqual([...directory.entries.keys()], ["FIRST.txt"]);
  });

  it("starts a fresh rescan queued by the final publication before the first promise settles", async () => {
    let queuedRefresh;
    directory.onDidAddEntries(() => {
      if (queuedRefresh) return;
      queuedRefresh = Promise.resolve().then(() => {
        entries.push({ name: "added-after-publication.txt", kind: "file" });
        return directory.reloadAsync({ rescan: true });
      });
    });

    await directory.reloadAsync();
    assert.notEqual(queuedRefresh, undefined);
    await queuedRefresh;

    assert.equal(asyncCallCount("readdir"), 2);
    assert.notEqual(directory.entries.get("first.txt"), undefined);
    assert.notEqual(directory.entries.get("added-after-publication.txt"), undefined);
    assert.deepEqual(directory.getEntries(), ["added-after-publication.txt", "first.txt"]);
  });

  it("preserves sorted order despite out-of-order stats and skips disappearing symlink targets", async () => {
    entries = [
      { name: "a10.js", kind: "file" },
      { name: "z-directory", kind: "directory" },
      { name: "a2.js", kind: "file" },
      { name: "folder-link", kind: "directory", symlink: true },
      { name: "broken-link", kind: "file", symlink: true },
      { name: "missing.txt", kind: "file" },
    ];
    const statGates = new Map(entries.map((entry) => [entry.name, gate(statsFor(entry.kind))]));
    mockAsync("lstat", (fullPath) => statGates.get(path.basename(fullPath)).promise);
    mockAsync("stat", async (fullPath) => {
      if (path.basename(fullPath) === "broken-link") {
        throw Object.assign(new Error("Symlink target disappeared"), { code: "ENOENT" });
      }
      return statsFor("directory", 456);
    });
    const targetPath = path.join(directoryPath, "target-directory");
    mockAsync("realpath", async (fullPath) =>
      path.basename(fullPath) === "folder-link" ? targetPath : fullPath,
    );
    const added = [];
    directory.onDidAddEntries((models) => added.push(...models));
    const loading = directory.reloadAsync();
    await nextTurn();
    assert.deepEqual(added, []);

    let completedStats = 0;
    for (const entry of entries.slice().reverse()) {
      const statGate = statGates.get(entry.name);
      if (entry.name === "missing.txt") {
        statGate.reject(Object.assign(new Error("Entry disappeared"), { code: "ENOENT" }));
      } else {
        statGate.resolve(statsFor(entry.symlink ? "symlink" : entry.kind));
      }
      await flushMicrotasks();
      completedStats++;
      if (completedStats < entries.length) assert.deepEqual(added, []);
    }
    await loading;

    assert.deepEqual(
      added.map((entry) => entry.name),
      ["folder-link", "z-directory", "a2.js", "a10.js"],
    );
    for (const [index, entry] of added.entries()) {
      assert.equal(entry.indexInParentDirectory, index);
    }
    const symlink = directory.entries.get("folder-link");
    assert.equal(symlink.symlink, true);
    assert.equal(symlink.realPath, targetPath);
    assert.equal(symlink.stats.size, 456);
    assert.equal(symlink.stats.mtime, 1700000000003);
  });

  it("bounds parallel stat requests while allowing more than one to make progress", async (t) => {
    entries = Array.from({ length: 40 }, (_, index) => ({
      name: `file-${index}.txt`,
      kind: "file",
    }));
    const outstanding = [];
    let active = 0;
    let maximumActive = 0;
    mockAsync("lstat", () => {
      const request = gate(statsFor("file"));
      outstanding.push(request);
      active++;
      maximumActive = Math.max(maximumActive, active);
      return request.promise.then((stat) => {
        active--;
        return stat;
      });
    });
    const loading = directory.reloadAsync();
    const settled = t.mock.fn();
    loading.then(settled);
    await nextTurn();

    assert.ok(maximumActive > 1);
    assert.ok(maximumActive <= 16);
    assert.ok(asyncCallCount("lstat") < entries.length);
    for (let round = 0; round <= entries.length && !(settled.mock.callCount() > 0); round++) {
      for (const request of outstanding.splice(0)) request.resolve(statsFor("file"));
      await nextTurn();
    }
    assert.ok(settled.mock.callCount() > 0);
    await loading;

    assert.ok(maximumActive <= 16);
    assert.equal(directory.entries.size, entries.length);
  });

  it("defers file status reads until a row in a large listing is inspected", async (t) => {
    entries = Array.from({ length: 600 }, (_, i) => ({ name: `file-${i}.txt`, kind: "file" }));
    const lookup = t.mock.method(lumine.repositories, "getBufferStatusSummary");
    await directory.reloadAsync();
    assert.equal(directory.entries.size, entries.length);
    assert.equal(lookup.mock.callCount(), 0);
    const file = directory.entries.get("file-321.txt");
    const unseen = directory.entries.get("file-599.txt");
    assert.equal(file.status, null);
    assert.equal(file.staged, false);
    const change = file.onDidStatusChange(() => {});
    assert.equal(lookup.mock.callCount(), 1);
    change.dispose();
    directory.collapse();
    assert.ok(unseen.destroyed && file.destroyed);
    assert.equal(unseen.status, null);
    assert.equal(lookup.mock.callCount(), 1, "reading a retired row cannot start observation");
  });

  it("disposes prepared models without publishing a partial wide directory on collapse", async (t) => {
    entries = Array.from({ length: 600 }, (_, i) => ({ name: `file-${i}.txt`, kind: "file" }));
    mockAsync("lstat", async () => statsFor("file"));
    const added = t.mock.fn();
    directory.onDidAddEntries(added);
    const create = directory.createEntry.bind(directory);
    const prepared = [];
    t.mock.method(directory, "createEntry", (...args) => {
      const model = create(...args);
      prepared.push(model);
      if (prepared.length === 1) queueMicrotask(() => directory.collapse());
      return model;
    });
    await directory.reloadAsync();
    assert.ok(prepared.length > 0);
    assert.ok(prepared.every((model) => model.destroyed));
    assert.equal(directory.entries.size, 0);
    assert.equal(added.mock.callCount(), 0);
  });

  it("publishes one complete sorted listing and retains unchanged models on rescan", async () => {
    const extensions = ["css", "js", "txt"];
    entries = Array.from({ length: 2400 }, (_, index) => ({
      name: `file-${String(index).padStart(4, "0")}.${extensions[index % extensions.length]}`,
      kind: "file",
    }));
    const expectedNames = extensions.flatMap((extension) =>
      entries.filter((entry) => entry.name.endsWith(`.${extension}`)).map((entry) => entry.name),
    );
    entries.reverse();
    lumine.config.set("tree-view.sortByExtension", true);
    mockAsync("lstat", async () => statsFor("file"));
    const publications = [];
    const removed = [];
    directory.onDidAddEntries((models) => publications.push(models));
    directory.onDidRemoveEntries((models) => removed.push(models));
    await directory.reloadAsync();
    assert.equal(publications.length, 1);
    assert.deepEqual(
      publications[0].map((model) => model.name),
      expectedNames,
    );
    for (const [index, model] of publications[0].entries()) {
      assert.equal(model.indexInParentDirectory, index);
    }
    const originalModels = new Map(directory.entries);

    publications.length = 0;
    await directory.reloadAsync({ rescan: true });
    assert.deepEqual(publications, []);
    assert.deepEqual(removed, []);
    for (const [name, model] of originalModels) {
      assert.equal(directory.entries.get(name), model);
    }

    const removedName = entries[0].name;
    entries = entries.slice(1).concat({ name: "new.txt", kind: "file" });
    await directory.reloadAsync({ rescan: true });
    const newModel = directory.entries.get("new.txt");
    assert.deepEqual(publications, [[newModel]]);
    assert.deepEqual(removed, [new Set([originalModels.get(removedName)])]);
    assert.equal(originalModels.get(removedName).destroyed, true);
    assert.equal(newModel.indexInParentDirectory, entries.length - 1);
    for (const [name, model] of originalModels) {
      if (name !== removedName) assert.equal(directory.entries.get(name), model);
    }
  });

  it("keeps the previous complete directory while a replacement is prepared and superseded", async (t) => {
    mockAsync("lstat", async () => statsFor("file"));
    await directory.reloadAsync();
    const first = directory.entries.get("first.txt");
    const prepared = gate();
    const release = gate();
    directory.prepareView = async (models) => {
      prepared.resolve(models);
      await release.promise;
    };
    const publish = t.mock.fn();
    directory.onDidChangeEntries(publish);
    entries = Array.from({ length: 800 }, (_, i) => ({ name: `pending-${i}`, kind: "file" }));
    const refreshing = directory.reloadAsync({ rescan: true });
    const pending = await prepared.promise;
    assert.deepEqual([...directory.entries.values()], [first]);
    assert.equal(first.destroyed, false);
    assert.equal(publish.mock.callCount(), 0);

    entries = [{ name: "latest.txt", kind: "file" }];
    assert.equal(directory.reloadAsync({ rescan: true }), refreshing);
    release.resolve();
    await refreshing;
    assert.equal(publish.mock.callCount(), 1);
    assert.ok([...pending.values()].every((entry) => entry.destroyed));
    assert.deepEqual([...directory.entries.keys()], ["latest.txt"]);
    assert.equal(first.destroyed, true);
  });

  it("rechecks the sorting policy after yielding to prepare a wide listing", async () => {
    entries = Array.from({ length: 640 }, (_, i) => ({
      name: `file-${i}.${i % 2 ? "css" : "js"}`,
      kind: "file",
    }));
    mockAsync("lstat", async () => statsFor("file"));
    directory.prepareView = async () => {
      lumine.config.set("tree-view.sortByExtension", true);
    };
    await directory.reloadAsync();
    const names = [...directory.entries.keys()];
    assert.deepEqual(names.slice(0, 3), ["file-1.css", "file-3.css", "file-5.css"]);
    assert.equal(names[320], "file-0.js");
    assert.equal(names.length, entries.length);
  });

  it("publishes the accepted listing when a removed model requests another scan", async (t) => {
    mockAsync("lstat", async () => statsFor("file"));
    await directory.reloadAsync();
    const first = directory.entries.get("first.txt");
    first.onDidDestroy(() => directory.reloadAsync({ rescan: true }));
    entries = Array.from({ length: 600 }, (_, i) => ({ name: `file-${i}`, kind: "file" }));
    const publish = t.mock.fn();
    directory.onDidChangeEntries(publish);
    await directory.reloadAsync({ rescan: true });
    assert.equal(publish.mock.callCount(), 1);
    const change = publish.mock.calls[0].arguments[0];
    assert.deepEqual([...change.removed], [first]);
    assert.equal(change.added.length, entries.length);
    assert.equal(directory.entries.size, entries.length);
  });

  it("retains ignored children and publishes the current sort when settings change during a scan", async () => {
    directory.destroy();
    directory = createDirectory({
      ignoredNames: { matches: (fullPath) => path.basename(fullPath) === "ignored.tmp" },
    });
    entries = [
      { name: "a-file.txt", kind: "file" },
      { name: "z-directory", kind: "directory" },
      { name: "ignored.tmp", kind: "file" },
    ];
    lumine.config.set("tree-view.hideIgnoredNames", true);
    const read = gate();
    mockAsync("readdir", () => read.promise);
    const loading = directory.reloadAsync();
    await nextTurn();

    lumine.config.set("tree-view.hideIgnoredNames", false);
    lumine.config.set("tree-view.sortFoldersBeforeFiles", false);
    lumine.config.set("tree-view.sortByExtension", true);
    read.resolve(entries.map((entry) => entry.name));
    await loading;
    assert.deepEqual(Array.from(directory.entries.keys()), [
      "ignored.tmp",
      "a-file.txt",
      "z-directory",
    ]);
    assert.equal(directory.entries.get("ignored.tmp").ignoredByName, true);
    const originalModels = new Map(directory.entries);
    for (const [index, entry] of Array.from(directory.entries.values()).entries()) {
      assert.equal(entry.indexInParentDirectory, index);
    }
    const removed = [];
    directory.onDidRemoveEntries((models) => removed.push(...models));

    lumine.config.set("tree-view.hideIgnoredNames", true);
    await directory.reloadAsync({ rescan: true });
    assert.deepEqual(directory.getEntries(), ["ignored.tmp", "a-file.txt", "z-directory"]);
    for (const [name, model] of originalModels) {
      assert.equal(directory.entries.get(name), model);
    }
    assert.deepEqual(removed, []);
  });

  it("refreshes retained squashed directories and symlinks without preparing their paths again", async () => {
    lumine.config.set("tree-view.squashDirectoryNames", true);
    entries = [
      { name: "squashed", kind: "directory" },
      { name: "file-link", kind: "file", symlink: true },
    ];
    const squashedPath = path.join(directoryPath, "squashed");
    const nestedPath = path.join(squashedPath, "nested");
    const canonicalDirectoryPath = path.join(directoryPath, "canonical-directory");
    const canonicalFilePath = path.join(directoryPath, "canonical-file.txt");
    mockAsync("readdir", async (fullPath) => {
      if (fullPath === directoryPath) return entries.map((entry) => entry.name);
      if (fullPath === squashedPath) return ["nested"];
      if (fullPath === nestedPath) return ["first.txt", "second.txt"];
      throw new Error(`Unexpected directory read: ${fullPath}`);
    });
    mockAsync("lstat", async (fullPath) =>
      statsFor(fullPath === nestedPath || fullPath === squashedPath ? "directory" : "symlink"),
    );
    mockAsync("realpath", async (fullPath) =>
      fullPath === nestedPath ? canonicalDirectoryPath : canonicalFilePath,
    );

    await directory.reloadAsync();
    const squashed = directory.entries.get("squashed");
    const symlink = directory.entries.get("file-link");
    assert.equal(squashed.path, nestedPath);
    assert.equal(squashed.sourcePath, squashedPath);
    assert.equal(squashed.realPath, canonicalDirectoryPath);
    assert.deepEqual(squashed.squashedNames, ["squashed" + path.sep, "nested"]);
    assert.equal(symlink.realPath, canonicalFilePath);
    for (const method of Object.keys(nativePromises)) fs.promises[method].mock.resetCalls();

    await directory.reloadAsync({ rescan: true });

    assert.equal(directory.entries.get("squashed"), squashed);
    assert.equal(directory.entries.get("file-link"), symlink);
    assert.equal(squashed.path, nestedPath);
    assert.equal(squashed.sourcePath, squashedPath);
    assert.equal(squashed.realPath, canonicalDirectoryPath);
    assert.equal(symlink.realPath, canonicalFilePath);
    const directoryReads = globalThis
      .callArgs(fs.promises.readdir)
      .filter(([fullPath]) => isFixturePath(fullPath));
    assert.deepEqual(
      directoryReads.map(([fullPath]) => fullPath),
      [directoryPath],
    );
    assert.equal(asyncCallCount("lstat"), 2);
    assert.equal(asyncCallCount("stat"), 1);
    assert.equal(asyncCallCount("realpath"), 0);

    mockAsync("stat", async () => {
      throw Object.assign(new Error("Retained symlink target disappeared"), { code: "ENOENT" });
    });
    await directory.reloadAsync({ rescan: true });
    assert.equal(directory.entries.get("squashed"), squashed);
    assert.equal(directory.entries.has("file-link"), false);
    assert.equal(symlink.destroyed, true);
  });

  it("keeps getEntries and reload synchronous when useSyncFS is false", () => {
    directory.reload();

    assert.notEqual(directory.entries.get("first.txt"), undefined);
    assert.deepEqual(directory.getEntries(), ["first.txt"]);
    assert.ok(fs.readdirSync.mock.callCount() > 0);
    assert.ok(fs.lstatSyncNoException.mock.callCount() > 0);
    assert.equal(asyncCallCount("readdir"), 0);
    assert.equal(asyncCallCount("lstat"), 0);
  });

  it("keeps immediate child creation during expand when useSyncFS is true", async () => {
    directory.destroy();
    directory = createDirectory({ useSyncFS: true });
    const expansion = directory.expand();

    assert.notEqual(directory.entries.get("first.txt"), undefined);
    assert.ok(fs.readdirSync.mock.callCount() > 0);
    assert.equal(asyncCallCount("readdir"), 0);
    watcherReady.resolve();
    await expansion;
  });
});

const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Emitter, GitRepository } = require("lumine");

describe("TreeView Git decorations during a file move", () => {
  let root, source, destination, tree, repository, events, refresh, status, previousHide;

  beforeEach((t) => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tree-move-status-")));
    source = path.join(root, "before.log");
    destination = path.join(root, "after.log");
    fs.writeFileSync(source, "example");
    previousHide = lumine.config.get("tree-view.hideVcsIgnoredFiles");
    lumine.config.set("tree-view.hideVcsIgnoredFiles", false);

    // Drive the directory scan and the repository response independently.
    const Directory = require("../../lib/directory");
    t.mock.method(Directory.prototype, "watch", async () => {});
    const getPathsResult = [root];
    t.mock.method(lumine.project, "getPaths", () => getPathsResult);
    const beginFileMoveResult = {
      ready: Promise.resolve(),
      complete: async () => {},
    };
    t.mock.method(lumine.workspace, "beginFileMove", () => beginFileMoveResult);
    events = new Emitter();
    refresh = Promise.withResolvers();
    status = new Map();
    repository = {
      getWorkingDirectory: () => root,
      getStatusPathKey: (file) => path.relative(root, file).split(path.sep).join("/"),
      getStatusSnapshot: () => ({ initialized: true, includesIgnored: true }),
      getDirectoryStatusSummary: () => null,
      getPathStatusSummary: (file) => {
        if (status.get(file) === "added") return { added: true };
        if (status.get(file) === "staged") return { modified: true, staged: true };
        return null;
      },
      isPathIgnoredCached: (file) => status.get(file) === "ignored",
      onDidChangeStatusPaths: (callback) => events.on("changed", callback),
      refreshStatusSnapshot: t.mock.fn(
        ((value) => () => {
          return value;
        })(refresh.promise),
      ),
      scheduleStatusSnapshotRefresh: t.mock.fn(),
      reportBackgroundSnapshotError: t.mock.fn(),
    };
    const getForPathResult = repository;
    t.mock.method(lumine.repositories, "getForPath", () => getForPathResult);
  });

  afterEach(async () => {
    refresh.resolve();
    await tree?.destroy();
    repository?.destroy?.();
    lumine.repositories.getForPath.mock.restore();
    events.dispose();
    if (previousHide === undefined) lumine.config.unset("tree-view.hideVcsIgnoredFiles");
    else lumine.config.set("tree-view.hideVcsIgnoredFiles", previousHide);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function openTree(t, initialStatus, afterRename) {
    status.set(source, initialStatus);
    const TreeView = require("../../lib/tree-view");
    tree = new TreeView({ directoryExpansionStates: { [root]: { isExpanded: false } } });
    await tree.roots[0].expand();
    if (afterRename) {
      const run = tree.fileOperationProcess.run.bind(tree.fileOperationProcess);
      t.mock.method(tree.fileOperationProcess, "run", async (...args) => {
        const result = await run(...args);
        await afterRename();
        return result;
      });
    }
  }

  async function finishRefresh(nextStatus) {
    assert.deepEqual(
      repository.refreshStatusSnapshot.mock.calls.map((call) => call.arguments),
      [[{ debounce: true }]],
    );
    if (nextStatus) status.set(destination, nextStatus);
    const changes = { files: [], directories: [], ignoredFiles: [], ignoredDirectories: [] };
    for (const [file, classification] of status) {
      const paths = classification === "ignored" ? changes.ignoredFiles : changes.files;
      paths.push(repository.getStatusPathKey(file));
    }
    status.delete(source);
    events.emit("changed", changes);
    refresh.resolve(repository.getStatusSnapshot());
    await new Promise((resolve) => setImmediate(resolve));
  }

  function expectRow(file, expected, staged = false) {
    const row = tree.entryForPath(file);
    assert.equal(row.getPath(), file);
    assert.deepEqual(
      Array.from(row.classList).filter((name) => name.startsWith("status-")),
      expected ? [`status-${expected}`, ...(staged ? ["status-staged"] : [])] : [],
    );
  }

  it("reconciles an ignored rename with a real Git status refresh", async (t) => {
    execFileSync("git", ["init", "--quiet", root], { windowsHide: true });
    fs.writeFileSync(path.join(root, ".gitignore"), "*.log\n");
    repository = await GitRepository.open(root);
    const mockResult = repository;
    lumine.repositories.getForPath.mock.mockImplementation(() => mockResult);
    await repository.refreshStatusSnapshot();
    t.mock.method(repository, "refreshStatusSnapshot");
    await openTree(t, "ignored");
    expectRow(source, "ignored");
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    expectRow(destination, "ignored");
    await repository.refreshStatusSnapshot.mock.calls.at(-1).result;
    assert.equal(repository.isPathIgnoredCached(source), false);
    assert.equal(repository.isPathIgnoredCached(destination), true);
    expectRow(destination, "ignored");
  });

  for (const initial of ["ignored", "added"]) {
    it(`keeps the ${initial} color when the directory scan beats the worker reply`, async (t) => {
      await openTree(t, initial, async () => {
        await tree.roots[0].directory.reloadAsync();
        expectRow(destination, initial);
      });
      expectRow(source, initial);
      await tree.runFileMove(source, destination);
      expectRow(destination, initial);
      await finishRefresh(initial);
      expectRow(destination, initial);
    });

    it(`keeps the old ${initial} row colored when Git finishes first`, async (t) => {
      await openTree(t, initial);
      await tree.runFileMove(source, destination);
      await finishRefresh(initial);
      expectRow(source, initial);
      await tree.roots[0].directory.reloadAsync();
      expectRow(destination, initial);
    });
  }

  it("keeps both names hidden when Git confirms an ignored rename before the scan", async (t) => {
    lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
    await openTree(t, "ignored");
    await tree.runFileMove(source, destination);
    await finishRefresh("ignored");
    assert.equal(tree.roots[0].children[0].getPath(), source);
    assert.equal(tree.list.querySelector("li.file"), null);
    await tree.roots[0].directory.reloadAsync();
    assert.equal(tree.roots[0].children[0].getPath(), destination);
    assert.equal(tree.list.querySelector("li.file"), null);
  });

  it("preserves staged coloring until Git classifies the new path as added", async (t) => {
    await openTree(t, "staged");
    expectRow(source, "modified", true);
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    expectRow(destination, "modified", true);
    await finishRefresh("added");
    expectRow(destination, "added");
  });

  it("applies the same rule to a renamed directory", async (t) => {
    fs.unlinkSync(source);
    fs.mkdirSync(source);
    await openTree(t, "ignored");
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    expectRow(destination, "ignored");
    await finishRefresh(null);
    expectRow(destination, null);
  });

  it("leaves the destination in another repository under its own ignore rules", async (t) => {
    const folder = path.join(root, "other");
    fs.mkdirSync(folder);
    destination = path.join(folder, "before.log");
    const other = {
      ...repository,
      getWorkingDirectory: () => folder,
      isPathIgnoredCached: () => false,
      getPathStatusSummary: () => ({ added: true }),
      scheduleStatusSnapshotRefresh: t.mock.fn(),
    };
    lumine.repositories.getForPath.mock.mockImplementation((file) =>
      file === folder || file === destination ? other : repository,
    );
    await openTree(t, "ignored");
    const target = tree.treeEntryForPath(folder);
    await target.expand();
    await tree.runFileMove(source, destination);
    await target.directory.reloadAsync();
    expectRow(destination, "added");
    assert.equal(repository.scheduleStatusSnapshotRefresh.mock.callCount(), 1);
    assert.equal(other.scheduleStatusSnapshotRefresh.mock.callCount(), 1);
    assert.equal(repository.refreshStatusSnapshot.mock.callCount(), 0);
  });

  for (const final of ["added", null]) {
    it(`changes from ignored to ${final ?? "clean"} only after Git confirms the move`, async (t) => {
      destination = path.join(root, "after.txt");
      await openTree(t, "ignored");
      await tree.runFileMove(source, destination);
      await tree.roots[0].directory.reloadAsync();
      expectRow(destination, "ignored");
      // A clean destination has no status entry or path notification of its own.
      await finishRefresh(final);
      expectRow(destination, final);
    });
  }

  it("keeps an ignored file hidden across folders until Git reports it as added", async (t) => {
    lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
    const folder = path.join(root, "other");
    fs.mkdirSync(folder);
    destination = path.join(folder, "before.log");
    await openTree(t, "ignored");
    const target = tree.treeEntryForPath(folder);
    await target.expand();
    assert.equal(tree.list.querySelector("li.file"), null);
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    await target.directory.reloadAsync();
    assert.equal(target.children[0].getPath(), destination);
    assert.equal(tree.list.querySelector("li.file"), null);
    await finishRefresh("added");
    expectRow(destination, "added");
  });

  it("releases the new row even when an unchanged snapshot emits no events", async (t) => {
    await openTree(t, "ignored");
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    expectRow(destination, "ignored");
    refresh.resolve(repository.getStatusSnapshot());
    await flushMicrotasks();
    expectRow(destination, null);
  });

  it("stops showing the old color when the post-move Git read fails", async (t) => {
    await openTree(t, "ignored");
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    const error = new Error("Git unavailable");
    refresh.reject(error);
    await flushMicrotasks();
    assert.ok(
      repository.reportBackgroundSnapshotError.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [error]),
      ),
    );
    expectRow(destination, null);
  });

  it("keeps the color through a second move when the first Git read finishes late", async (t) => {
    const next = path.join(root, "third.txt");
    const second = Promise.withResolvers();
    await openTree(t, "ignored");
    repository.refreshStatusSnapshot.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([refresh.promise, second.promise]),
    );
    const directory = tree.roots[0].directory;
    await tree.runFileMove(source, destination);
    await directory.reloadAsync();
    await tree.runFileMove(destination, next);
    refresh.resolve();
    await flushMicrotasks();
    expectRow(destination, "ignored");
    await directory.reloadAsync();
    expectRow(next, "ignored");
    status.set(next, "added");
    second.resolve();
    await flushMicrotasks();
    expectRow(next, "added");
  });

  it("does not pin the color of a replacement created at the old path", async (t) => {
    await openTree(t, "ignored");
    await tree.runFileMove(source, destination);
    await finishRefresh("ignored");
    fs.writeFileSync(source, "replacement");
    await tree.roots[0].directory.reloadAsync();
    const replacement = tree.treeEntryForPath(source);
    assert.equal(replacement.getPath(), source);
    assert.equal(replacement.item.status, null);
  });

  it("only holds confirmed moves after a partially completed batch", async (t) => {
    const remaining = path.join(root, "remaining.log");
    fs.writeFileSync(remaining, "keep");
    status.set(remaining, "ignored");
    await openTree(t, "ignored");
    const moved = { oldPath: source, newPath: destination, isDirectory: false };
    const skipped = {
      oldPath: remaining,
      newPath: path.join(root, "unused.log"),
      isDirectory: false,
    };
    const failure = Object.assign(new Error("partial move"), { renames: [moved], partial: true });
    t.mock.method(tree.fileOperationProcess, "run", async (_kind, _from, _to, { onWillRun }) => {
      onWillRun();
      await fs.promises.rename(source, destination);
      status.set(remaining, "added");
      throw failure;
    });
    await assert.rejects(
      tree.runFileMove(source, destination, {
        executionPlan: { renames: [moved, skipped] },
      }),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    await tree.roots[0].directory.reloadAsync();
    expectRow(destination, "ignored");
    expectRow(remaining, "added");
    await finishRefresh(null);
    expectRow(destination, null);
  });

  it("restores normal status updates if moving the file fails", async (t) => {
    await openTree(t, "ignored");
    const missing = path.join(root, "missing", "after.log");
    fs.writeFileSync(path.dirname(missing), "not a directory");
    await assert.rejects(tree.runFileMove(source, missing));
    assert.equal(repository.refreshStatusSnapshot.mock.callCount(), 0);
    status.clear();
    events.emit("changed", {
      files: [],
      directories: [],
      ignoredFiles: [repository.getStatusPathKey(source)],
      ignoredDirectories: [],
    });
    await new Promise((resolve) => setImmediate(resolve));
    expectRow(source, null);
  });
});

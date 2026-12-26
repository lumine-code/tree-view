const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Disposable } = require("lumine");
const File = require("../../lib/file");
const Directory = require("../../lib/directory");
const observer = require("../../lib/buffer-status-observer");

describe("tree entries with unsaved buffers", () => {
  let root, filePath, buffer, models, repository, summary, ignored;

  beforeEach((t) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tree-buffer-status-"));
    filePath = path.join(root, "example.txt");
    fs.writeFileSync(filePath, "original\n");
    models = [];
    summary = null;
    ignored = false;
    repository = {
      getWorkingDirectory: () => root,
      getStatusSnapshot: () => ({ initialized: true, files: [] }),
      getPathStatusSummary: () => summary,
      getDirectoryStatusSummary: () => summary,
      isPathIgnoredCached: () => ignored,
      onDidChangeStatusSnapshot: () => new Disposable(),
    };
    const getForPathResult = repository;
    t.mock.method(lumine.repositories, "getForPath", () => getForPathResult);
    buffer = lumine.project.bufferForPathSync(filePath);
  });

  afterEach(() => {
    for (const model of models) model.destroy();
    buffer.destroy();
    lumine.repositories.getForPath.mock.restore();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function file(candidate = filePath) {
    const model = new File({
      name: path.basename(candidate),
      fullPath: candidate,
      realPath: candidate,
    });
    models.push(model);
    return model;
  }

  function directory() {
    const model = new Directory({
      name: "project",
      fullPath: root,
      isRoot: true,
      useSyncFS: true,
    });
    models.push(model);
    return model;
  }

  it("updates the file and its directory before save and clears them on undo", async () => {
    const entry = file();
    const parent = directory();
    buffer.insert([0, 0], "changed");
    assert.equal(entry.status, "modified");
    assert.equal(parent.status, "modified");
    assert.equal(fs.readFileSync(filePath, "utf8"), "original\n");
    buffer.undo();
    await flushMicrotasks();
    assert.equal(entry.status, null);
    assert.equal(parent.status, null);
  });

  it("reads buffers already modified before the tree entry is created", async () => {
    buffer.insert([0, 0], "changed");
    assert.equal(file().status, "modified");
    assert.equal(directory().status, "modified");
  });

  it("keeps dirty files and their folders neutral outside Git", async () => {
    lumine.repositories.getForPath.mock.mockImplementation(() => null);
    const entry = file();
    const parent = directory();
    buffer.insert([0, 0], "changed");
    assert.equal(entry.status, null);
    assert.equal(parent.status, null);
    await buffer.save();
    assert.equal(entry.status, null);
    assert.equal(parent.status, null);
  });

  it("does not project a nested repository's dirty buffers onto a non-Git parent", async () => {
    lumine.repositories.getForPath.mock.mockImplementation((candidate) =>
      candidate === root ? null : repository,
    );
    const entry = file();
    const parent = directory();
    buffer.insert([0, 0], "changed");
    assert.equal(entry.status, "modified");
    assert.equal(parent.status, null);
  });

  it("does not mix a nested checkout's buffer state into a containing repository", async () => {
    const nested = { ...repository };
    lumine.repositories.getForPath.mock.mockImplementation((candidate) =>
      candidate === root ? repository : nested,
    );
    const entry = file();
    const parent = directory();
    buffer.insert([0, 0], "changed");
    assert.equal(entry.status, "modified");
    assert.equal(parent.status, null);
  });

  it("reclassifies an already dirty buffer when its repository appears or disappears", async () => {
    const routing = require("../../lib/repository-status-observer");
    lumine.repositories.getForPath.mock.mockImplementation(() => null);
    const entry = file();
    const parent = directory();
    buffer.insert([0, 0], "changed");
    assert.equal(entry.status, null);
    const mockResult = repository;
    lumine.repositories.getForPath.mock.mockImplementation(() => mockResult);
    routing.repositoriesChanged();
    await conditionPromise(() => entry.status === "modified" && parent.status === "modified");
    lumine.repositories.getForPath.mock.mockImplementation(() => null);
    routing.repositoriesChanged();
    await conditionPromise(() => entry.status === null && parent.status === null);
  });

  for (const status of ["added", "conflicted", "ignored"]) {
    it(`preserves ${status} coloring in files and directories`, async () => {
      summary = { [status]: true };
      ignored = status === "ignored";
      const entry = file();
      const parent = directory();
      buffer.insert([0, 0], "changed");
      assert.equal(entry.status, status);
      assert.equal(parent.status, status);
    });
  }

  it("restores the saved Git state after undo instead of clearing it", async () => {
    summary = { modified: true };
    const entry = file();
    buffer.insert([0, 0], "changed");
    buffer.undo();
    await flushMicrotasks();
    assert.equal(entry.status, "modified");
  });

  it("updates both paths when a dirty buffer moves", async () => {
    const original = file();
    const otherPath = path.join(root, "renamed.txt");
    fs.writeFileSync(otherPath, "original\n");
    const renamed = file(otherPath);
    buffer.insert([0, 0], "changed");
    buffer.setPath(otherPath);
    assert.equal(original.status, null);
    assert.equal(renamed.status, "modified");
  });

  it("moves a modified buffer between ancestor sets and notifies a shared parent once", (t) => {
    const target = path.join(root, "sub");
    const otherPath = path.join(target, "example.txt");
    fs.mkdirSync(target);
    fs.writeFileSync(otherPath, "original\n");
    const parentChanged = t.mock.fn();
    const registration = observer.observe({ path: root }, parentChanged);
    try {
      buffer.insert([0, 0], "changed");
      assert.equal(observer.hasModifiedDescendant(target), false);
      parentChanged.mock.resetCalls();
      buffer.setPath(otherPath);
      assert.equal(parentChanged.mock.callCount(), 1);
      assert.equal(observer.hasModifiedDescendant(root), true);
      assert.equal(observer.hasModifiedDescendant(target + path.sep), true);
      buffer.setPath(filePath);
      assert.equal(observer.hasModifiedDescendant(target), false);
      buffer.destroy();
      assert.equal(observer.hasModifiedDescendant(root), false);
    } finally {
      registration.dispose();
    }
  });

  it("checks a directory without enumerating modified files in sibling trees", () => {
    const index = new observer.BufferStatusObserver();
    const directory = path.join(root, "src");
    const target = path.join(directory, "target.js");
    const add = (filePath) => {
      const buffer = { getFileState: () => "modified", getPath: () => filePath };
      const state = { key: null, path: null };
      index.updateBuffer(buffer, state);
      return () => index.updateBuffer(buffer, state, true);
    };
    for (let i = 0; i < 2000; i++) add(path.join(root, "src-other", i + ".js"));
    const closeFirst = add(target);
    const closeSecond = add(target);
    let enumerated = 0;
    index.modifiedPaths[Symbol.iterator] = function* () {
      for (const entry of this.entries()) {
        enumerated++;
        yield entry;
      }
    };
    assert.equal(index.hasModifiedDescendant(directory), true);
    closeFirst();
    assert.equal(index.hasModifiedDescendant(directory), true);
    closeSecond();
    assert.equal(index.hasModifiedDescendant(directory), false);
    assert.ok(enumerated === 0);
    index.dispose();
    assert.ok(index.modifiedDescendants.size === 0);
  });

  it("does not revive a pending save when a clean buffer moves away and back", async () => {
    const refresh = Promise.withResolvers();
    repository.refreshStatusSnapshot = () => refresh.promise;
    const entry = file();
    const otherPath = path.join(root, "other.txt");
    fs.writeFileSync(otherPath, "changedoriginal\n");
    buffer.insert([0, 0], "changed");
    await buffer.save();
    assert.equal(entry.status, "modified");
    buffer.setPath(otherPath);
    buffer.setPath(filePath);
    assert.equal(entry.status, null);
    refresh.resolve();
    await flushMicrotasks();
    assert.equal(entry.status, null);
  });

  it("uses the current spelling for repository lookup after a case-only rename", () => {
    file();
    buffer.insert([0, 0], "changed");
    const renamed = path.join(root, "Example.txt");
    buffer.setPath(renamed);
    lumine.repositories.getForPath.mock.resetCalls();
    assert.equal(observer.hasModifiedDescendant(root, repository), true);
    assert.ok(
      lumine.repositories.getForPath.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [renamed]),
      ),
    );
  });

  it("clears the overlay when the buffer is destroyed", async () => {
    const entry = file();
    const parent = directory();
    buffer.insert([0, 0], "changed");
    buffer.destroy();
    assert.equal(entry.status, null);
    assert.equal(parent.status, null);
  });

  it("does not update unrelated entries on a buffer change", async (t) => {
    file();
    const unrelated = file(path.join(root, "other.txt"));
    t.mock.method(unrelated, "updateStatus");
    buffer.insert([0, 0], "changed");
    assert.equal(unrelated.updateStatus.mock.callCount(), 0);
  });

  it("releases buffer observers with the last entry and resumes on reopening", async () => {
    const entry = file();
    entry.destroy();
    models = [];
    assert.equal(observer.subscription, null);
    assert.ok(observer.buffers.size === 0);
    buffer.insert([0, 0], "changed");
    assert.equal(file().status, "modified");
  });

  it("clears the overlay on save when Git reports no changes", async () => {
    const entry = file();
    buffer.insert([0, 0], "changed");
    await buffer.save();
    assert.equal(entry.status, null);
  });

  for (const status of ["added", "modified"]) {
    it(`distinguishes staged ${status} files and folders from unsaved edits`, async () => {
      summary = { [status]: true, staged: true, unstaged: false };
      const entry = file();
      const parent = directory();
      assert.equal(entry.staged, true);
      assert.equal(parent.staged, true);
      buffer.insert([0, 0], "changed");
      assert.equal(entry.status, "modified");
      assert.equal(entry.staged, false);
      assert.equal(parent.staged, false);
      buffer.undo();
      await flushMicrotasks();
      assert.equal(entry.status, status);
      assert.equal(entry.staged, true);
      assert.equal(parent.staged, true);
    });
  }

  it("emits a status change when staging changes without a classification change", async (t) => {
    summary = { modified: true, staged: true, unstaged: false };
    const entry = file();
    const parent = directory();
    const changed = t.mock.fn();
    entry.onDidStatusChange(changed);
    parent.onDidStatusChange(changed);
    summary = { modified: true, staged: true, unstaged: true };
    entry.updateStatus();
    parent.updateStatus();
    assert.equal(entry.status, "modified");
    assert.equal(entry.staged, false);
    assert.equal(parent.staged, false);
    assert.equal(changed.mock.callCount(), 2);
  });

  for (const savedModified of [true, false]) {
    it(`keeps file and folder colors until Git confirms a ${savedModified ? "modified" : "clean"} save`, async () => {
      let finishRefresh;
      repository.refreshStatusSnapshot = () =>
        new Promise((resolve) => {
          finishRefresh = resolve;
        });
      const entry = file();
      const parent = directory();
      buffer.insert([0, 0], "changed");
      await buffer.save();
      assert.equal(buffer.getFileState(), "unmodified");
      assert.equal(entry.status, "modified");
      assert.equal(parent.status, "modified");
      summary = savedModified ? { modified: true, unstaged: true } : null;
      finishRefresh();
      await flushMicrotasks();
      assert.equal(entry.status, savedModified ? "modified" : null);
      assert.equal(parent.status, savedModified ? "modified" : null);
    });
  }
});

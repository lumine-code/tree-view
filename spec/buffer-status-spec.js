const fs = require("fs");
const os = require("os");
const path = require("path");
const { Disposable } = require("lumine");
const File = require("../lib/file");
const Directory = require("../lib/directory");
const observer = require("../lib/buffer-status-observer");

describe("tree entries with unsaved buffers", () => {
  let root, filePath, buffer, models, repository, summary, ignored;

  beforeEach(() => {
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
    spyOn(lumine.repositories, "getForPath").and.returnValue(repository);
    buffer = lumine.project.bufferForPathSync(filePath);
  });

  afterEach(() => {
    for (const model of models) model.destroy();
    buffer.destroy();
    lumine.repositories.getForPath.and.callThrough();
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
    expect(entry.status).toBe("modified");
    expect(parent.status).toBe("modified");
    expect(fs.readFileSync(filePath, "utf8")).toBe("original\n");
    buffer.undo();
    await flushMicrotasks();
    expect(entry.status).toBeNull();
    expect(parent.status).toBeNull();
  });

  it("reads buffers already modified before the tree entry is created", async () => {
    buffer.insert([0, 0], "changed");
    expect(file().status).toBe("modified");
    expect(directory().status).toBe("modified");
  });

  it("keeps dirty files and their folders neutral outside Git", async () => {
    lumine.repositories.getForPath.and.returnValue(null);
    const entry = file();
    const parent = directory();
    buffer.insert([0, 0], "changed");
    expect(entry.status).toBeNull();
    expect(parent.status).toBeNull();
    await buffer.save();
    expect(entry.status).toBeNull();
    expect(parent.status).toBeNull();
  });

  it("does not project a nested repository's dirty buffers onto a non-Git parent", async () => {
    lumine.repositories.getForPath.and.callFake((candidate) =>
      candidate === root ? null : repository,
    );
    const entry = file();
    const parent = directory();
    buffer.insert([0, 0], "changed");
    expect(entry.status).toBe("modified");
    expect(parent.status).toBeNull();
  });

  it("does not mix a nested checkout's buffer state into a containing repository", async () => {
    const nested = { ...repository };
    lumine.repositories.getForPath.and.callFake((candidate) =>
      candidate === root ? repository : nested,
    );
    const entry = file();
    const parent = directory();
    buffer.insert([0, 0], "changed");
    expect(entry.status).toBe("modified");
    expect(parent.status).toBeNull();
  });

  it("reclassifies an already dirty buffer when its repository appears or disappears", async () => {
    const routing = require("../lib/repository-status-observer");
    lumine.repositories.getForPath.and.returnValue(null);
    const entry = file();
    const parent = directory();
    buffer.insert([0, 0], "changed");
    expect(entry.status).toBeNull();
    lumine.repositories.getForPath.and.returnValue(repository);
    routing.repositoriesChanged();
    await conditionPromise(() => entry.status === "modified" && parent.status === "modified");
    lumine.repositories.getForPath.and.returnValue(null);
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
      expect(entry.status).toBe(status);
      expect(parent.status).toBe(status);
    });
  }

  it("restores the saved Git state after undo instead of clearing it", async () => {
    summary = { modified: true };
    const entry = file();
    buffer.insert([0, 0], "changed");
    buffer.undo();
    await flushMicrotasks();
    expect(entry.status).toBe("modified");
  });

  it("updates both paths when a dirty buffer moves", async () => {
    const original = file();
    const otherPath = path.join(root, "renamed.txt");
    fs.writeFileSync(otherPath, "original\n");
    const renamed = file(otherPath);
    buffer.insert([0, 0], "changed");
    buffer.setPath(otherPath);
    expect(original.status).toBeNull();
    expect(renamed.status).toBe("modified");
  });

  it("moves a modified buffer between ancestor sets and notifies a shared parent once", () => {
    const target = path.join(root, "sub");
    const otherPath = path.join(target, "example.txt");
    fs.mkdirSync(target);
    fs.writeFileSync(otherPath, "original\n");
    const parentChanged = jasmine.createSpy("parent");
    const registration = observer.observe({ path: root }, parentChanged);
    try {
      buffer.insert([0, 0], "changed");
      expect(observer.hasModifiedDescendant(target)).toBeFalse();
      parentChanged.calls.reset();
      buffer.setPath(otherPath);
      expect(parentChanged).toHaveBeenCalledTimes(1);
      expect(observer.hasModifiedDescendant(root)).toBeTrue();
      expect(observer.hasModifiedDescendant(target + path.sep)).toBeTrue();
      buffer.setPath(filePath);
      expect(observer.hasModifiedDescendant(target)).toBeFalse();
      buffer.destroy();
      expect(observer.hasModifiedDescendant(root)).toBeFalse();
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
    expect(index.hasModifiedDescendant(directory)).toBeTrue();
    closeFirst();
    expect(index.hasModifiedDescendant(directory)).toBeTrue();
    closeSecond();
    expect(index.hasModifiedDescendant(directory)).toBeFalse();
    expect(enumerated).toBe(0);
    index.dispose();
    expect(index.modifiedDescendants.size).toBe(0);
  });

  it("does not revive a pending save when a clean buffer moves away and back", async () => {
    const refresh = Promise.withResolvers();
    repository.refreshStatusSnapshot = () => refresh.promise;
    const entry = file();
    const otherPath = path.join(root, "other.txt");
    fs.writeFileSync(otherPath, "changedoriginal\n");
    buffer.insert([0, 0], "changed");
    await buffer.save();
    expect(entry.status).toBe("modified");
    buffer.setPath(otherPath);
    buffer.setPath(filePath);
    expect(entry.status).toBeNull();
    refresh.resolve();
    await flushMicrotasks();
    expect(entry.status).toBeNull();
  });

  it("uses the current spelling for repository lookup after a case-only rename", () => {
    file();
    buffer.insert([0, 0], "changed");
    const renamed = path.join(root, "Example.txt");
    buffer.setPath(renamed);
    lumine.repositories.getForPath.calls.reset();
    expect(observer.hasModifiedDescendant(root, repository)).toBeTrue();
    expect(lumine.repositories.getForPath).toHaveBeenCalledWith(renamed);
  });

  it("clears the overlay when the buffer is destroyed", async () => {
    const entry = file();
    const parent = directory();
    buffer.insert([0, 0], "changed");
    buffer.destroy();
    expect(entry.status).toBeNull();
    expect(parent.status).toBeNull();
  });

  it("does not update unrelated entries on a buffer change", async () => {
    file();
    const unrelated = file(path.join(root, "other.txt"));
    spyOn(unrelated, "updateStatus").and.callThrough();
    buffer.insert([0, 0], "changed");
    expect(unrelated.updateStatus).not.toHaveBeenCalled();
  });

  it("releases buffer observers with the last entry and resumes on reopening", async () => {
    const entry = file();
    entry.destroy();
    models = [];
    expect(observer.subscription).toBeNull();
    expect(observer.buffers.size).toBe(0);
    buffer.insert([0, 0], "changed");
    expect(file().status).toBe("modified");
  });

  it("clears the overlay on save when Git reports no changes", async () => {
    const entry = file();
    buffer.insert([0, 0], "changed");
    await buffer.save();
    expect(entry.status).toBeNull();
  });

  for (const status of ["added", "modified"]) {
    it(`distinguishes staged ${status} files and folders from unsaved edits`, async () => {
      summary = { [status]: true, staged: true, unstaged: false };
      const entry = file();
      const parent = directory();
      expect(entry.staged).toBe(true);
      expect(parent.staged).toBe(true);
      buffer.insert([0, 0], "changed");
      expect(entry.status).toBe("modified");
      expect(entry.staged).toBe(false);
      expect(parent.staged).toBe(false);
      buffer.undo();
      await flushMicrotasks();
      expect(entry.status).toBe(status);
      expect(entry.staged).toBe(true);
      expect(parent.staged).toBe(true);
    });
  }

  it("emits a status change when staging changes without a classification change", async () => {
    summary = { modified: true, staged: true, unstaged: false };
    const entry = file();
    const parent = directory();
    const changed = jasmine.createSpy("changed");
    entry.onDidStatusChange(changed);
    parent.onDidStatusChange(changed);
    summary = { modified: true, staged: true, unstaged: true };
    entry.updateStatus();
    parent.updateStatus();
    expect(entry.status).toBe("modified");
    expect(entry.staged).toBe(false);
    expect(parent.staged).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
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
      expect(buffer.getFileState()).toBe("unmodified");
      expect(entry.status).toBe("modified");
      expect(parent.status).toBe("modified");
      summary = savedModified ? { modified: true, unstaged: true } : null;
      finishRefresh();
      await flushMicrotasks();
      expect(entry.status).toBe(savedModified ? "modified" : null);
      expect(parent.status).toBe(savedModified ? "modified" : null);
    });
  }
});

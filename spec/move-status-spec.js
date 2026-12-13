const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Emitter, GitRepository } = require("lumine");

describe("TreeView Git decorations during a file move", () => {
  let root, source, destination, tree, repository, events, refresh, status, previousHide;

  beforeEach(() => {
    jasmine.useRealClock();
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tree-move-status-")));
    source = path.join(root, "before.log");
    destination = path.join(root, "after.log");
    fs.writeFileSync(source, "example");
    previousHide = lumine.config.get("tree-view.hideVcsIgnoredFiles");
    lumine.config.set("tree-view.hideVcsIgnoredFiles", false);

    // Drive the directory scan and the repository response independently.
    const Directory = require("../lib/directory");
    spyOn(Directory.prototype, "watch").and.resolveTo();
    spyOn(lumine.project, "getPaths").and.returnValue([root]);
    spyOn(lumine.workspace, "beginFileMove").and.returnValue({
      ready: Promise.resolve(),
      complete: async () => {},
    });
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
      refreshStatusSnapshot: jasmine.createSpy("refresh").and.returnValue(refresh.promise),
      scheduleStatusSnapshotRefresh: jasmine.createSpy("schedule"),
      reportBackgroundSnapshotError: jasmine.createSpy("report"),
    };
    spyOn(lumine.repositories, "getForPath").and.returnValue(repository);
  });

  afterEach(async () => {
    refresh.resolve();
    await tree?.destroy();
    repository?.destroy?.();
    lumine.repositories.getForPath.and.callThrough();
    events.dispose();
    if (previousHide === undefined) lumine.config.unset("tree-view.hideVcsIgnoredFiles");
    else lumine.config.set("tree-view.hideVcsIgnoredFiles", previousHide);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function openTree(initialStatus, afterRename) {
    status.set(source, initialStatus);
    const TreeView = require("../lib/tree-view");
    tree = new TreeView({ directoryExpansionStates: { [root]: { isExpanded: false } } });
    await tree.roots[0].expand();
    if (afterRename) {
      const run = tree.fileOperationProcess.run.bind(tree.fileOperationProcess);
      spyOn(tree.fileOperationProcess, "run").and.callFake(async (...args) => {
        const result = await run(...args);
        await afterRename();
        return result;
      });
    }
  }

  async function finishRefresh(nextStatus) {
    expect(repository.refreshStatusSnapshot).toHaveBeenCalledOnceWith({ debounce: true });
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
    expect(row.getPath()).toBe(file);
    expect(Array.from(row.classList).filter((name) => name.startsWith("status-"))).toEqual(
      expected ? [`status-${expected}`, ...(staged ? ["status-staged"] : [])] : [],
    );
  }

  it("reconciles an ignored rename with a real Git status refresh", async () => {
    execFileSync("git", ["init", "--quiet", root], { windowsHide: true });
    fs.writeFileSync(path.join(root, ".gitignore"), "*.log\n");
    repository = await GitRepository.open(root);
    lumine.repositories.getForPath.and.returnValue(repository);
    await repository.refreshStatusSnapshot();
    spyOn(repository, "refreshStatusSnapshot").and.callThrough();
    await openTree("ignored");
    expectRow(source, "ignored");
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    expectRow(destination, "ignored");
    await repository.refreshStatusSnapshot.calls.mostRecent().returnValue;
    expect(repository.isPathIgnoredCached(source)).toBe(false);
    expect(repository.isPathIgnoredCached(destination)).toBe(true);
    expectRow(destination, "ignored");
  });

  for (const initial of ["ignored", "added"]) {
    it(`keeps the ${initial} color when the directory scan beats the worker reply`, async () => {
      await openTree(initial, async () => {
        await tree.roots[0].directory.reloadAsync();
        expectRow(destination, initial);
      });
      expectRow(source, initial);
      await tree.runFileMove(source, destination);
      expectRow(destination, initial);
      await finishRefresh(initial);
      expectRow(destination, initial);
    });

    it(`keeps the old ${initial} row colored when Git finishes first`, async () => {
      await openTree(initial);
      await tree.runFileMove(source, destination);
      await finishRefresh(initial);
      expectRow(source, initial);
      await tree.roots[0].directory.reloadAsync();
      expectRow(destination, initial);
    });
  }

  it("keeps both names hidden when Git confirms an ignored rename before the scan", async () => {
    lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
    await openTree("ignored");
    await tree.runFileMove(source, destination);
    await finishRefresh("ignored");
    expect(tree.roots[0].children[0].getPath()).toBe(source);
    expect(tree.list.querySelector("li.file")).toBeNull();
    await tree.roots[0].directory.reloadAsync();
    expect(tree.roots[0].children[0].getPath()).toBe(destination);
    expect(tree.list.querySelector("li.file")).toBeNull();
  });

  it("preserves staged coloring until Git classifies the new path as added", async () => {
    await openTree("staged");
    expectRow(source, "modified", true);
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    expectRow(destination, "modified", true);
    await finishRefresh("added");
    expectRow(destination, "added");
  });

  it("applies the same rule to a renamed directory", async () => {
    fs.unlinkSync(source);
    fs.mkdirSync(source);
    await openTree("ignored");
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    expectRow(destination, "ignored");
    await finishRefresh(null);
    expectRow(destination, null);
  });

  it("leaves the destination in another repository under its own ignore rules", async () => {
    const folder = path.join(root, "other");
    fs.mkdirSync(folder);
    destination = path.join(folder, "before.log");
    const other = {
      ...repository,
      getWorkingDirectory: () => folder,
      isPathIgnoredCached: () => false,
      getPathStatusSummary: () => ({ added: true }),
      scheduleStatusSnapshotRefresh: jasmine.createSpy("other refresh"),
    };
    lumine.repositories.getForPath.and.callFake((file) =>
      file === folder || file === destination ? other : repository,
    );
    await openTree("ignored");
    const target = tree.treeEntryForPath(folder);
    await target.expand();
    await tree.runFileMove(source, destination);
    await target.directory.reloadAsync();
    expectRow(destination, "added");
    expect(repository.scheduleStatusSnapshotRefresh).toHaveBeenCalledTimes(1);
    expect(other.scheduleStatusSnapshotRefresh).toHaveBeenCalledTimes(1);
    expect(repository.refreshStatusSnapshot).not.toHaveBeenCalled();
  });

  for (const final of ["added", null]) {
    it(`changes from ignored to ${final ?? "clean"} only after Git confirms the move`, async () => {
      destination = path.join(root, "after.txt");
      await openTree("ignored");
      await tree.runFileMove(source, destination);
      await tree.roots[0].directory.reloadAsync();
      expectRow(destination, "ignored");
      // A clean destination has no status entry or path notification of its own.
      await finishRefresh(final);
      expectRow(destination, final);
    });
  }

  it("keeps an ignored file hidden across folders until Git reports it as added", async () => {
    lumine.config.set("tree-view.hideVcsIgnoredFiles", true);
    const folder = path.join(root, "other");
    fs.mkdirSync(folder);
    destination = path.join(folder, "before.log");
    await openTree("ignored");
    const target = tree.treeEntryForPath(folder);
    await target.expand();
    expect(tree.list.querySelector("li.file")).toBeNull();
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    await target.directory.reloadAsync();
    expect(target.children[0].getPath()).toBe(destination);
    expect(tree.list.querySelector("li.file")).toBeNull();
    await finishRefresh("added");
    expectRow(destination, "added");
  });

  it("releases the new row even when an unchanged snapshot emits no events", async () => {
    await openTree("ignored");
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    expectRow(destination, "ignored");
    refresh.resolve(repository.getStatusSnapshot());
    await flushMicrotasks();
    expectRow(destination, null);
  });

  it("stops showing the old color when the post-move Git read fails", async () => {
    await openTree("ignored");
    await tree.runFileMove(source, destination);
    await tree.roots[0].directory.reloadAsync();
    const error = new Error("Git unavailable");
    refresh.reject(error);
    await flushMicrotasks();
    expect(repository.reportBackgroundSnapshotError).toHaveBeenCalledWith(error);
    expectRow(destination, null);
  });

  it("keeps the color through a second move when the first Git read finishes late", async () => {
    const next = path.join(root, "third.txt");
    const second = Promise.withResolvers();
    await openTree("ignored");
    repository.refreshStatusSnapshot.and.returnValues(refresh.promise, second.promise);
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

  it("does not pin the color of a replacement created at the old path", async () => {
    await openTree("ignored");
    await tree.runFileMove(source, destination);
    await finishRefresh("ignored");
    fs.writeFileSync(source, "replacement");
    await tree.roots[0].directory.reloadAsync();
    const replacement = tree.treeEntryForPath(source);
    expect(replacement.getPath()).toBe(source);
    expect(replacement.item.status).toBeNull();
  });

  it("only holds confirmed moves after a partially completed batch", async () => {
    const remaining = path.join(root, "remaining.log");
    fs.writeFileSync(remaining, "keep");
    status.set(remaining, "ignored");
    await openTree("ignored");
    const moved = { oldPath: source, newPath: destination, isDirectory: false };
    const skipped = {
      oldPath: remaining,
      newPath: path.join(root, "unused.log"),
      isDirectory: false,
    };
    const failure = Object.assign(new Error("partial move"), { renames: [moved], partial: true });
    spyOn(tree.fileOperationProcess, "run").and.callFake(
      async (_kind, _from, _to, { onWillRun }) => {
        onWillRun();
        await fs.promises.rename(source, destination);
        status.set(remaining, "added");
        throw failure;
      },
    );
    await expectAsync(
      tree.runFileMove(source, destination, {
        executionPlan: { renames: [moved, skipped] },
      }),
    ).toBeRejectedWith(failure);
    await tree.roots[0].directory.reloadAsync();
    expectRow(destination, "ignored");
    expectRow(remaining, "added");
    await finishRefresh(null);
    expectRow(destination, null);
  });

  it("restores normal status updates if moving the file fails", async () => {
    await openTree("ignored");
    const missing = path.join(root, "missing", "after.log");
    fs.writeFileSync(path.dirname(missing), "not a directory");
    await expectAsync(tree.runFileMove(source, missing)).toBeRejected();
    expect(repository.refreshStatusSnapshot).not.toHaveBeenCalled();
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

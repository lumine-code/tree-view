const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { createRoot, removeRoot, sourceFile } = require("./helpers/file-operations");
const path = require("path");
const FileOperationProcess = require("../../lib/operations/file-operation-process");

describe("TreeView file operation process", () => {
  let rootPath;
  let operations;

  beforeEach(() => {
    operations = null;
    rootPath = createRoot("tree-view-operation-");
  });

  afterEach(async () => {
    try {
      await operations?.destroy();
    } finally {
      try {
        await lumine.fileWatchClient.settlePendingTeardown();
      } finally {
        removeRoot(rootPath);
      }
    }
  });

  function binarySource(megabytes = 1) {
    const sourcePath = path.join(rootPath, "source.bin");
    const contents = Buffer.alloc(megabytes * 1024 * 1024, 7);
    fs.writeFileSync(sourcePath, contents);
    return { sourcePath, contents };
  }

  it("copies and moves queued files outside the renderer", async () => {
    const { sourcePath, contents } = binarySource();
    const copyPath = path.join(rootPath, "copy.bin");
    const movedPath = path.join(rootPath, "moved.bin");

    const phases = [];
    operations = new FileOperationProcess({
      onDidProgress: ({ phase }) => phases.push(phase),
    });
    const copyPromise = operations.run("copy", sourcePath, copyPath);
    const movePromise = operations.run("move", copyPath, movedPath);

    assert.deepEqual(
      operations.getOperations().map(({ state }) => state),
      ["running", "queued"],
    );

    assert.deepEqual(await copyPromise, {
      copied: true,
      creates: [{ path: copyPath, isDirectory: false }],
    });
    assert.deepEqual(await movePromise, {
      moved: true,
      renames: [{ oldPath: copyPath, newPath: movedPath, isDirectory: false }],
    });
    assert.equal(fs.existsSync(copyPath), false);
    assert.deepEqual(fs.readFileSync(movedPath), contents);
    assert.ok(phases.includes("copying"));
    assert.ok(phases.includes("moving"));
  });

  it("cancels an active copy and removes its partial destination", async () => {
    const { sourcePath } = binarySource();
    const copyPath = path.join(rootPath, "copy.bin");

    operations = new FileOperationProcess();

    const copyPromise = operations.run("copy", sourcePath, copyPath);
    assert.equal(operations.cancel(copyPromise.operationId), true);

    assert.deepEqual(await copyPromise, { cancelled: true, creates: [] });
    assert.equal(fs.existsSync(sourcePath), true);
    assert.equal(fs.existsSync(copyPath), false);
  });

  it("waits for active worker cleanup before finishing destruction", async () => {
    const { sourcePath, contents } = binarySource(4);
    const copyPath = path.join(rootPath, "copy.bin");

    operations = new FileOperationProcess();

    const copying = operations.run("copy", sourcePath, copyPath);
    const destroying = operations.destroy();
    const result = await copying;
    await destroying;

    if (result.cancelled) {
      assert.deepEqual(result.creates, []);
      assert.equal(fs.existsSync(copyPath), false);
    } else {
      assert.deepEqual(fs.readFileSync(copyPath), contents);
    }
    assert.equal(operations.childProcess, null);
  });

  it("removes a queued operation without starting it", async (t) => {
    const { sourcePath } = binarySource();
    const firstCopyPath = path.join(rootPath, "first.bin");
    const queuedCopyPath = path.join(rootPath, "queued.bin");

    operations = new FileOperationProcess();

    const firstCopy = operations.run("copy", sourcePath, firstCopyPath);
    const onWillRun = t.mock.fn();
    const queuedCopy = operations.run("copy", sourcePath, queuedCopyPath, { onWillRun });
    assert.equal(operations.pauseQueue(), true);
    assert.equal(operations.cancel(queuedCopy.operationId), true);
    assert.equal(operations.isQueuePaused(), false);

    assert.deepEqual(await queuedCopy, { cancelled: true, creates: [] });
    assert.equal(onWillRun.mock.callCount(), 0);
    assert.deepEqual(await firstCopy, {
      copied: true,
      creates: [{ path: firstCopyPath, isDirectory: false }],
    });
    assert.equal(fs.existsSync(queuedCopyPath), false);
  });

  it("pauses before starting the next queued operation and resumes it later", async (t) => {
    const { sourcePath } = binarySource();
    const firstCopyPath = path.join(rootPath, "first.bin");
    const secondCopyPath = path.join(rootPath, "second.bin");

    operations = new FileOperationProcess();

    const firstCopy = operations.run("copy", sourcePath, firstCopyPath);
    const onWillRun = t.mock.fn();
    const secondCopy = operations.run("copy", sourcePath, secondCopyPath, { onWillRun });
    assert.deepEqual(operations.getQueueProgress(), { completed: 0, total: 2 });
    assert.equal(operations.pauseQueue(), true);
    assert.equal(operations.isQueuePaused(), true);

    assert.deepEqual(await firstCopy, {
      copied: true,
      creates: [{ path: firstCopyPath, isDirectory: false }],
    });
    assert.deepEqual(
      operations.getOperations().map(({ state }) => state),
      ["queued"],
    );
    assert.deepEqual(operations.getQueueProgress(), { completed: 1, total: 2 });
    assert.equal(fs.existsSync(secondCopyPath), false);
    assert.equal(onWillRun.mock.callCount(), 0);

    assert.equal(operations.resumeQueue(), true);
    assert.equal(onWillRun.mock.callCount(), 1);
    assert.equal(operations.isQueuePaused(), false);
    assert.deepEqual(await secondCopy, {
      copied: true,
      creates: [{ path: secondCopyPath, isDirectory: false }],
    });
    assert.deepEqual(operations.getQueueProgress(), { completed: 2, total: 2 });
    assert.equal(fs.existsSync(secondCopyPath), true);
  });

  it("clears queued operations without cancelling the running one", async () => {
    const { sourcePath } = binarySource();
    const runningCopyPath = path.join(rootPath, "running.bin");
    const queuedCopyPath = path.join(rootPath, "queued.bin");

    operations = new FileOperationProcess();

    const runningCopy = operations.run("copy", sourcePath, runningCopyPath);
    const queuedCopy = operations.run("copy", sourcePath, queuedCopyPath);

    assert.equal(operations.clearQueue(), true);
    assert.deepEqual(operations.getQueueProgress(), { completed: 0, total: 1 });
    assert.deepEqual(await queuedCopy, { cancelled: true, creates: [] });
    assert.deepEqual(await runningCopy, {
      copied: true,
      creates: [{ path: runningCopyPath, isDirectory: false }],
    });
    assert.equal(fs.existsSync(runningCopyPath), true);
    assert.equal(fs.existsSync(queuedCopyPath), false);
  });

  it("asks the renderer before replacing a conflicting file", async () => {
    const sourceDirectory = path.join(rootPath, "source");
    const destinationDirectory = path.join(rootPath, "destination");
    fs.mkdirSync(sourceDirectory);
    fs.mkdirSync(destinationDirectory);
    fs.writeFileSync(path.join(sourceDirectory, "file.txt"), "new");
    fs.writeFileSync(path.join(destinationDirectory, "file.txt"), "old");

    const conflicts = [];
    operations = new FileOperationProcess({
      async onConflict(conflict) {
        conflicts.push(conflict);
        return "replace";
      },
    });

    assert.deepEqual(await operations.run("move", sourceDirectory, destinationDirectory), {
      moved: true,
      renames: [
        {
          oldPath: path.join(sourceDirectory, "file.txt"),
          newPath: path.join(destinationDirectory, "file.txt"),
          isDirectory: false,
        },
      ],
    });
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].relativePath, path.join("destination", "file.txt"));
    assert.equal(fs.readFileSync(path.join(destinationDirectory, "file.txt"), "utf8"), "new");
    assert.equal(fs.existsSync(sourceDirectory), false);
  });

  it("does not replace a destination that changed while the conflict dialog was open", async () => {
    const { sourcePath, destinationPath } = sourceFile(rootPath);
    fs.writeFileSync(destinationPath, "old");
    operations = new FileOperationProcess({
      onConflict() {
        fs.rmSync(destinationPath);
        fs.writeFileSync(destinationPath, "external");
        return "replace";
      },
    });

    await assert.rejects(
      operations.run("move", sourcePath, destinationPath),
      (error) =>
        error instanceof Error &&
        /changed while the file operation was waiting/.test(error.message),
    );

    assert.equal(fs.readFileSync(sourcePath, "utf8"), "source");
    assert.equal(fs.readFileSync(destinationPath, "utf8"), "external");
  });

  it("does not move a source that changed while the conflict dialog was open", async () => {
    const { sourcePath, destinationPath } = sourceFile(rootPath);
    fs.writeFileSync(destinationPath, "destination");
    operations = new FileOperationProcess({
      onConflict() {
        fs.rmSync(sourcePath);
        fs.writeFileSync(sourcePath, "external");
        return "replace";
      },
    });

    await assert.rejects(
      operations.run("move", sourcePath, destinationPath),
      (error) =>
        error instanceof Error &&
        /changed while the file operation was waiting/.test(error.message),
    );

    assert.equal(fs.readFileSync(sourcePath, "utf8"), "external");
    assert.equal(fs.readFileSync(destinationPath, "utf8"), "destination");
  });

  for (const directorySource of [false, true]) {
    const code = directorySource ? "ENOTDIR" : "EISDIR";
    it(`reports ${code} for the same incompatible entries after their timestamps change`, async () => {
      const source = path.join(rootPath, "from");
      const destination = path.join(rootPath, "to");
      const file = directorySource ? destination : source;
      const directory = directorySource ? source : destination;
      fs.writeFileSync(file, "keep this file");
      fs.mkdirSync(directory);
      const before = fs.statSync(file);
      operations = new FileOperationProcess({
        onConflict() {
          // Backdating mtime before creation can also move birthtime on macOS.
          // Exercise a metadata change while keeping the same entry identity.
          const later = new Date(Math.max(before.birthtimeMs, before.mtimeMs) + 60000);
          fs.utimesSync(file, later, later);
          return "replace";
        },
      });
      await assert.rejects(operations.run("move", source, destination), { code });
      const after = fs.statSync(file);
      assert.ok(after.mtimeMs > before.mtimeMs);
      assert.equal(after.birthtimeMs, before.birthtimeMs);
      assert.equal(after.dev, before.dev);
      assert.equal(after.ino, before.ino);
      assert.equal(fs.readFileSync(file, "utf8"), "keep this file");
      assert.deepEqual(fs.readdirSync(directory), []);
    });
  }

  it("does not overwrite a file that takes the place of a conflicting directory", async () => {
    const { sourcePath, destinationPath } = sourceFile(rootPath);
    fs.mkdirSync(destinationPath);
    operations = new FileOperationProcess({
      onConflict() {
        fs.renameSync(destinationPath, path.join(rootPath, "previous-folder"));
        fs.writeFileSync(destinationPath, "new occupant");
        return "replace";
      },
    });
    await assert.rejects(operations.run("move", sourcePath, destinationPath), { code: "ESTALE" });
    assert.equal(fs.readFileSync(sourcePath, "utf8"), "source");
    assert.equal(fs.readFileSync(destinationPath, "utf8"), "new occupant");
  });

  it("treats distinct hardlinks as a conflict rather than a completed rename", async (t) => {
    const { sourcePath, destinationPath } = sourceFile(rootPath, "shared");
    fs.linkSync(sourcePath, destinationPath);
    const onConflict = t.mock.fn(() => "skip");
    operations = new FileOperationProcess({ onConflict });

    assert.deepEqual(await operations.run("move", sourcePath, destinationPath), {
      skipped: true,
      renames: [],
    });

    assert.ok(onConflict.mock.callCount() > 0);
    assert.equal(fs.existsSync(sourcePath), true);
    assert.equal(fs.existsSync(destinationPath), true);
  });

  it("reports a partial directory move when a conflict is skipped", async () => {
    const sourceDirectory = path.join(rootPath, "source");
    const destinationDirectory = path.join(rootPath, "destination");
    fs.mkdirSync(sourceDirectory);
    fs.mkdirSync(destinationDirectory);
    fs.writeFileSync(path.join(sourceDirectory, "conflict.txt"), "new");
    fs.writeFileSync(path.join(sourceDirectory, "fresh.txt"), "fresh");
    fs.writeFileSync(path.join(destinationDirectory, "conflict.txt"), "old");

    operations = new FileOperationProcess({ onConflict: () => "skip" });

    assert.deepEqual(await operations.run("move", sourceDirectory, destinationDirectory), {
      skipped: true,
      partial: true,
      renames: [
        {
          oldPath: path.join(sourceDirectory, "fresh.txt"),
          newPath: path.join(destinationDirectory, "fresh.txt"),
          isDirectory: false,
        },
      ],
    });
    assert.equal(fs.readFileSync(path.join(sourceDirectory, "conflict.txt"), "utf8"), "new");
    assert.equal(fs.readFileSync(path.join(destinationDirectory, "conflict.txt"), "utf8"), "old");
    assert.equal(fs.readFileSync(path.join(destinationDirectory, "fresh.txt"), "utf8"), "fresh");
  });

  it("preserves completed directory-merge renames on a serialized worker error", async () => {
    const sourceDirectory = path.join(rootPath, "source");
    const destinationDirectory = path.join(rootPath, "destination");
    const freshPath = path.join(sourceDirectory, "a-fresh.txt");
    const movedFreshPath = path.join(destinationDirectory, "a-fresh.txt");
    fs.mkdirSync(sourceDirectory);
    fs.mkdirSync(destinationDirectory);
    fs.writeFileSync(freshPath, "fresh");
    fs.writeFileSync(path.join(sourceDirectory, "z-conflict"), "file");
    fs.mkdirSync(path.join(destinationDirectory, "z-conflict"));

    operations = new FileOperationProcess({ onConflict: () => "replace" });

    let failure;
    try {
      await operations.run("move", sourceDirectory, destinationDirectory);
    } catch (error) {
      failure = error;
    }

    assert.ok(failure instanceof Error);
    assert.equal(failure.code, "EISDIR");
    assert.equal(failure.partial, true);
    assert.deepEqual(failure.renames, [
      { oldPath: freshPath, newPath: movedFreshPath, isDirectory: false },
    ]);
    assert.equal(fs.existsSync(freshPath), false);
    assert.equal(fs.readFileSync(movedFreshPath, "utf8"), "fresh");
  });

  it("reopens the retained document after a real Tree View worker partially moves a directory", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const source = path.join(rootPath, "source");
    const destination = path.join(rootPath, "destination");
    const original = path.join(source, "a-moved.txt");
    const moved = path.join(destination, "a-moved.txt");
    const retained = path.join(source, "z-conflict");
    fs.mkdirSync(source);
    fs.mkdirSync(destination);
    fs.mkdirSync(path.join(destination, "z-conflict"));
    fs.writeFileSync(original, "saved text");
    fs.writeFileSync(retained, "source conflict");
    const independent = path.join(rootPath, "independent.txt");
    fs.writeFileSync(independent, "independent text");

    const workspace = lumine.workspace;
    const pack = await lumine.packages.activatePackage("tree-view");
    const tree = pack.mainModule.getTreeViewInstance();
    t.mock.method(tree, "resolveFileOperationConflict", async () => "replace");
    const workerFinished = Promise.withResolvers();
    const returnWorkerResult = Promise.withResolvers();
    const run = tree.fileOperationProcess.run.bind(tree.fileOperationProcess);
    t.mock.method(tree.fileOperationProcess, "run", async (...args) => {
      try {
        return await run(...args);
      } catch (error) {
        workerFinished.resolve(error);
        await returnWorkerResult.promise;
        throw error;
      }
    });

    const editors = [];
    let moving, opening;
    try {
      const editor = await workspace.open(original);
      editors.push(editor);
      const untouched = await workspace.open(retained);
      editors.push(untouched);
      await Promise.all(editors.map((item) => item.getBuffer().getFileWatchStartPromise()));
      editor.setText("unsaved moved text");
      untouched.setText("unsaved retained text");
      const ownerPane = workspace.paneForItem(editor);
      const independentPane = ownerPane.splitRight({ activate: false });

      moving = tree.runFileMove(source, destination);
      const failure = await Promise.race([workerFinished.promise, moving]);
      assert.equal(failure.code, "EISDIR");
      assert.equal(failure.partial, true);
      assert.deepEqual(failure.renames, [
        { oldPath: original, newPath: moved, isDirectory: false },
      ]);
      assert.equal(fs.existsSync(original), false);
      assert.equal(fs.readFileSync(moved, "utf8"), "saved text");
      assert.equal(workspace.hasPendingFileMoves(), true);
      assert.equal(editor.getPath(), original);

      const openCompleted = t.mock.fn();
      opening = workspace.open(moved, { pane: ownerPane, searchAllPanes: true });
      void opening.then(openCompleted, openCompleted);
      const unrelated = await workspace.open(independent, {
        pane: independentPane,
        activatePane: false,
      });
      editors.push(unrelated);
      assert.equal(unrelated.getText(), "independent text");
      assert.equal(openCompleted.mock.callCount(), 0);

      returnWorkerResult.resolve();
      await assert.rejects(moving, (error) => error === failure);
      const reopened = await opening;
      if (reopened && reopened !== editor) editors.push(reopened);
      assert.equal(reopened, editor);
      assert.equal(workspace.hasPendingFileMoves(), false);
      assert.equal(editor.getPath(), moved);
      assert.equal(editor.getText(), "unsaved moved text");
      assert.equal(untouched.getPath(), retained);
      assert.equal(untouched.getText(), "unsaved retained text");
      assert.equal(fs.readFileSync(retained, "utf8"), "source conflict");
      assert.equal(fs.statSync(path.join(destination, "z-conflict")).isDirectory(), true);
    } finally {
      returnWorkerResult.resolve();
      await Promise.allSettled([moving, opening]);
      for (const editor of editors) editor.destroy();
      await lumine.packages.deactivatePackage("tree-view");
    }
  });
});

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const TreeView = require("../../lib/tree-view");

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
        run: t.mock.fn(async () => result),
      },
      revealCreatedPath: t.mock.fn(async () => {}),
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
        will: t.mock.fn(async () => preparation),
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
        will: t.mock.fn(async () => preparation),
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
    globalThis.assertCalledWith(complete, []);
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
    globalThis.assertCalledWith(complete, renames);
    globalThis.assertCalledWith(treeView.fileOperationEvents.did, "didRename", { files: renames });
    globalThis.assertCalledWith(treeView.fileOperationEvents.did, "didCreate", {
      paths: [retainedCopy],
      entries: creates,
    });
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
    globalThis.assertCalledWith(treeView.fileOperationEvents.will, "willCreate", payload);
    globalThis.assertCalledWith(treeView.fileOperationEvents.did, "didCreate", payload);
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

    globalThis.assertCalledWith(treeView.fileOperationEvents.did, "didRename", {
      files: [concreteRename],
    });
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
    globalThis.assertCalledWith(treeView.fileOperationEvents.will, "willRename", {
      files: expectedFiles,
      updateReferences: false,
    });
    globalThis.assertCalledWith(treeView.fileOperationEvents.did, "didRename", {
      files: expectedFiles,
    });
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
    globalThis.assertCalledWith(treeView.fileOperationEvents.will, "willRename", {
      files: expectedFiles,
      updateReferences: false,
    });
    globalThis.assertCalledWith(treeView.fileOperationEvents.did, "didRename", {
      files: expectedFiles,
    });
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
    globalThis.assertCalledWith(treeView.fileOperationEvents.will, "willRename", {
      files: expectedFiles,
      updateReferences: false,
    });
    globalThis.assertCalledWith(treeView.fileOperationEvents.did, "didRename", {
      files: expectedFiles,
    });
    assert.deepEqual(
      globalThis
        .callArgs(treeView.fileOperationProcess.run)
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

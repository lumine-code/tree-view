const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  copyPath,
  movePath,
  executeMovePlan,
  replacePathSafely,
  setJobCancelled,
} = require("../../lib/file-operation-worker");

describe("TreeView file operation worker results", () => {
  let rootPath;

  beforeEach(() => {
    rootPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-worker-")));
  });

  afterEach(() => {
    fs.rmSync(rootPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("reports the destination root actually left by a copy", async (t) => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "contents");
    const cp = fs.promises.cp.bind(fs.promises);
    let entriesDuringCopy;
    t.mock.method(fs.promises, "cp", async (...args) => {
      entriesDuringCopy = fs.readdirSync(rootPath);
      return cp(...args);
    });

    assert.deepEqual(await copyPath(sourcePath, destinationPath, 1), {
      copied: true,
      creates: [{ path: destinationPath, isDirectory: true }],
    });
    assert.ok(entriesDuringCopy.includes(path.basename(destinationPath)));
    assert.equal(
      entriesDuringCopy.some((name) => name.includes(".lumine-copy-")),
      false,
    );
    assert.equal(
      fs.readdirSync(rootPath).some((name) => name.includes(".lumine-copy-")),
      false,
    );
  });

  it("keeps relative links pointing within the copied directory", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "source");
    fs.symlinkSync("file.txt", path.join(sourcePath, "link"), "file");

    await copyPath(sourcePath, destinationPath, 1);
    fs.writeFileSync(path.join(destinationPath, "file.txt"), "copy");

    const destinationLink = path.join(destinationPath, "link");
    assert.equal(fs.readlinkSync(destinationLink), "file.txt");
    assert.equal(fs.readFileSync(destinationLink, "utf8"), "copy");
    assert.equal(fs.readFileSync(path.join(sourcePath, "link"), "utf8"), "source");
  });

  it("copies a dangling relative link as a link with the same target", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.symlinkSync("missing.txt", sourcePath, "file");

    assert.deepEqual(await copyPath(sourcePath, destinationPath, 1), {
      copied: true,
      creates: [{ path: destinationPath, isDirectory: false }],
    });
    assert.equal(fs.readlinkSync(destinationPath), "missing.txt");
  });

  it("retains the target of an absolute directory link or Windows junction", async () => {
    const targetPath = path.join(rootPath, "target");
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(targetPath);
    fs.symlinkSync(targetPath, sourcePath, process.platform === "win32" ? "junction" : "dir");

    await copyPath(sourcePath, destinationPath, 1);

    assert.equal(fs.readlinkSync(destinationPath), fs.readlinkSync(sourcePath));
    assert.equal(fs.realpathSync.native(destinationPath), fs.realpathSync.native(targetPath));
  });

  it("cleans a partial destination and reports no creation when copying fails", async (t) => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "source");
    const failure = new Error("copy failed");
    t.mock.method(fs.promises, "cp", async (_sourcePath, copiedPath) => {
      fs.writeFileSync(copiedPath, "partial");
      throw failure;
    });

    let resultError;
    try {
      await copyPath(sourcePath, destinationPath, 2);
    } catch (error) {
      resultError = error;
    }

    assert.equal(resultError, failure);
    assert.deepEqual(resultError.creates, []);
    assert.equal(fs.existsSync(destinationPath), false);
  });

  it("reports a partial destination that an error cleanup could not remove", async (t) => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "source");
    const failure = new Error("copy failed");
    t.mock.method(fs.promises, "cp", async (_sourcePath, copiedPath) => {
      fs.writeFileSync(copiedPath, "partial");
      throw failure;
    });
    t.mock.method(fs.promises, "rm", async () => {
      throw new Error("cleanup failed");
    });

    let resultError;
    try {
      await copyPath(sourcePath, destinationPath, 3);
    } catch (error) {
      resultError = error;
    }

    assert.equal(resultError, failure);
    assert.equal(resultError.partial, true);
    assert.deepEqual(resultError.creates, []);
    assert.equal(resultError.cleanupPath, destinationPath);
    assert.equal(fs.existsSync(resultError.cleanupPath), true);
  });

  it("does not remove a destination that wins the copy race", async (t) => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "source");
    const failure = new Error("copy failed");
    t.mock.method(fs.promises, "cp", async (_sourcePath, copiedPath) => {
      fs.writeFileSync(copiedPath, "partial");
      fs.rmSync(destinationPath, { recursive: true });
      fs.mkdirSync(destinationPath);
      fs.writeFileSync(path.join(destinationPath, "external.txt"), "external");
      throw failure;
    });

    let resultError;
    try {
      await copyPath(sourcePath, destinationPath, 4);
    } catch (error) {
      resultError = error;
    }

    assert.equal(resultError, failure);
    assert.deepEqual(resultError.creates, []);
    assert.equal(fs.readFileSync(path.join(destinationPath, "external.txt"), "utf8"), "external");
  });

  it("does not replace a destination that wins the file creation race", async (t) => {
    const sourcePath = path.join(rootPath, "source.txt");
    const destinationPath = path.join(rootPath, "destination.txt");
    fs.writeFileSync(sourcePath, "source");
    const open = fs.promises.open.bind(fs.promises);
    t.mock.method(fs.promises, "open", async (openedPath, flags, mode) => {
      if (openedPath === destinationPath) fs.writeFileSync(destinationPath, "external");
      return open(openedPath, flags, mode);
    });

    await assert.rejects(
      copyPath(sourcePath, destinationPath, 5),
      (error) => error instanceof Error && /EEXIST|file already exists/.test(error.message),
    );

    assert.equal(fs.readFileSync(sourcePath, "utf8"), "source");
    assert.equal(fs.readFileSync(destinationPath, "utf8"), "external");
  });

  it("copies a file directly to its destination", async () => {
    const sourcePath = path.join(rootPath, "source.txt");
    const destinationPath = path.join(rootPath, "destination.txt");
    fs.writeFileSync(sourcePath, "source");

    assert.deepEqual(await copyPath(sourcePath, destinationPath, 6), {
      copied: true,
      creates: [{ path: destinationPath, isDirectory: false }],
    });
    assert.equal(fs.readFileSync(destinationPath, "utf8"), "source");
  });

  it("reports a fresh root rename", async () => {
    const sourcePath = path.join(rootPath, "source.txt");
    const destinationPath = path.join(rootPath, "destination.txt");
    fs.writeFileSync(sourcePath, "source");

    assert.deepEqual(await movePath(sourcePath, destinationPath, 7, rootPath), {
      moved: true,
      renames: [{ oldPath: sourcePath, newPath: destinationPath, isDirectory: false }],
    });
  });

  function forceCrossDeviceMove(t, sourcePath, destinationPath) {
    const rename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (oldPath, newPath) => {
      if (oldPath === sourcePath && newPath === destinationPath) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      return rename(oldPath, newPath);
    });
  }

  it("moves an EXDEV repository directly without renaming or staging its source", async (t) => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(path.join(sourcePath, ".git", "objects"), { recursive: true });
    fs.writeFileSync(path.join(sourcePath, ".git", "HEAD"), "ref: refs/heads/master");
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "contents");
    fs.symlinkSync("file.txt", path.join(sourcePath, "link"), "file");
    forceCrossDeviceMove(t, sourcePath, destinationPath);
    const cp = fs.promises.cp.bind(fs.promises);
    t.mock.method(fs.promises, "cp", async (from, to, options) => {
      assert.equal(from.startsWith(sourcePath + path.sep), true);
      assert.equal(to.startsWith(destinationPath + path.sep), true);
      assert.equal(fs.existsSync(path.join(sourcePath, ".git", "HEAD")), true);
      assert.equal(
        fs.readdirSync(rootPath).some((name) => name.includes(".lumine-")),
        false,
      );
      return cp(from, to, options);
    });

    assert.deepEqual(await movePath(sourcePath, destinationPath, 6, rootPath), {
      moved: true,
      renames: [{ oldPath: sourcePath, newPath: destinationPath, isDirectory: true }],
    });
    assert.equal(fs.promises.rename.mock.callCount(), 1);
    assert.equal(fs.existsSync(sourcePath), false);
    assert.equal(fs.readFileSync(path.join(destinationPath, "file.txt"), "utf8"), "contents");
    assert.equal(fs.readlinkSync(path.join(destinationPath, "link")), "file.txt");
    assert.equal(fs.readFileSync(path.join(destinationPath, "link"), "utf8"), "contents");
  });

  it("keeps a complete EXDEV copy and reports concrete renames when source cleanup fails", async (t) => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "first.txt"), "first");
    fs.writeFileSync(path.join(sourcePath, "second.txt"), "second");
    forceCrossDeviceMove(t, sourcePath, destinationPath);
    const unlink = fs.promises.unlink.bind(fs.promises);
    t.mock.method(fs.promises, "unlink", async (targetPath) => {
      if (targetPath === path.join(sourcePath, "second.txt")) throw new Error("cleanup failed");
      return unlink(targetPath);
    });

    const result = await movePath(sourcePath, destinationPath, 7, rootPath);

    assert.equal(result.skipped, true);
    assert.equal(result.partial, true);
    assert.deepEqual(result.renames, [
      {
        oldPath: path.join(sourcePath, "first.txt"),
        newPath: path.join(destinationPath, "first.txt"),
        isDirectory: false,
      },
    ]);
    assert.deepEqual(result.creates, [{ path: destinationPath, isDirectory: true }]);
    assert.equal(result.cleanupPath, sourcePath);
    assert.equal(fs.existsSync(path.join(sourcePath, "first.txt")), false);
    assert.equal(fs.readFileSync(path.join(sourcePath, "second.txt"), "utf8"), "second");
    assert.equal(fs.readFileSync(path.join(destinationPath, "first.txt"), "utf8"), "first");
    assert.equal(fs.readFileSync(path.join(destinationPath, "second.txt"), "utf8"), "second");
  });

  it("keeps the source when its EXDEV destination changes during copying", async (t) => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "source");
    forceCrossDeviceMove(t, sourcePath, destinationPath);
    const cp = fs.promises.cp.bind(fs.promises);
    t.mock.method(fs.promises, "cp", async (from, to, options) => {
      await cp(from, to, options);
      fs.writeFileSync(to, "external");
    });

    await assert.rejects(
      movePath(sourcePath, destinationPath, 8, rootPath),
      (error) =>
        error instanceof Error &&
        /changed while the file operation was waiting/.test(error.message),
    );
    assert.equal(fs.readFileSync(path.join(sourcePath, "file.txt"), "utf8"), "source");
    assert.equal(fs.readFileSync(path.join(destinationPath, "file.txt"), "utf8"), "external");
  });

  it("keeps both versions when the EXDEV source changes while copying", async (t) => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "original");
    forceCrossDeviceMove(t, sourcePath, destinationPath);
    const cp = fs.promises.cp.bind(fs.promises);
    t.mock.method(fs.promises, "cp", async (from, to, options) => {
      await cp(from, to, options);
      fs.writeFileSync(from, "modified");
    });

    await assert.rejects(
      movePath(sourcePath, destinationPath, 9, rootPath),
      (error) =>
        error instanceof Error &&
        /changed while the file operation was waiting/.test(error.message),
    );
    assert.equal(fs.readFileSync(path.join(sourcePath, "file.txt"), "utf8"), "modified");
    assert.equal(fs.readFileSync(path.join(destinationPath, "file.txt"), "utf8"), "original");
    assert.equal(
      fs.readdirSync(rootPath).some((name) => name.includes(".lumine-")),
      false,
    );
  });

  it("preserves an EXDEV source edited after cleanup has begun", async (t) => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "first.txt"), "first");
    fs.writeFileSync(path.join(sourcePath, "second.txt"), "second");
    forceCrossDeviceMove(t, sourcePath, destinationPath);
    const unlink = fs.promises.unlink.bind(fs.promises);
    t.mock.method(fs.promises, "unlink", async (targetPath) => {
      await unlink(targetPath);
      if (targetPath === path.join(sourcePath, "first.txt"))
        fs.writeFileSync(path.join(sourcePath, "second.txt"), "modified");
    });

    const result = await movePath(sourcePath, destinationPath, 10, rootPath);
    assert.equal(result.partial, true);
    assert.deepEqual(result.renames, [
      {
        oldPath: path.join(sourcePath, "first.txt"),
        newPath: path.join(destinationPath, "first.txt"),
        isDirectory: false,
      },
    ]);
    assert.equal(fs.readFileSync(path.join(sourcePath, "second.txt"), "utf8"), "modified");
    assert.equal(fs.readFileSync(path.join(destinationPath, "second.txt"), "utf8"), "second");
  });

  it("cancels an EXDEV move after copying while keeping the original source", async (t) => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "contents");
    forceCrossDeviceMove(t, sourcePath, destinationPath);
    const cp = fs.promises.cp.bind(fs.promises);
    t.mock.method(fs.promises, "cp", async (from, to, options) => {
      await cp(from, to, options);
      setJobCancelled(11);
    });
    try {
      assert.deepEqual(await movePath(sourcePath, destinationPath, 11, rootPath), {
        cancelled: true,
        renames: [],
      });
    } finally {
      setJobCancelled(11, false);
    }
    assert.equal(fs.readFileSync(path.join(sourcePath, "file.txt"), "utf8"), "contents");
    assert.equal(fs.existsSync(destinationPath), false);
  });

  it("preserves edits at the visible EXDEV destination when the move is cancelled", async (t) => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "original");
    forceCrossDeviceMove(t, sourcePath, destinationPath);
    const cp = fs.promises.cp.bind(fs.promises);
    t.mock.method(fs.promises, "cp", async (from, to, options) => {
      await cp(from, to, options);
      fs.writeFileSync(to, "edited destination");
      setJobCancelled(12);
    });
    let result;
    try {
      result = await movePath(sourcePath, destinationPath, 12, rootPath);
    } finally {
      setJobCancelled(12, false);
    }
    assert.equal(result.cancelled, true);
    assert.deepEqual(result.renames, []);
    assert.deepEqual(result.creates, [{ path: destinationPath, isDirectory: true }]);
    assert.equal(result.cleanupPath, destinationPath);
    assert.equal(fs.readFileSync(path.join(sourcePath, "file.txt"), "utf8"), "original");
    assert.equal(
      fs.readFileSync(path.join(destinationPath, "file.txt"), "utf8"),
      "edited destination",
    );
  });

  it("restores a replaced destination when an EXDEV move is cancelled", async (t) => {
    const sourcePath = path.join(rootPath, "source.txt");
    const destinationPath = path.join(rootPath, "destination.txt");
    fs.writeFileSync(sourcePath, "source");
    fs.writeFileSync(destinationPath, "destination");
    const sourceStat = fs.lstatSync(sourcePath);
    const destinationStat = fs.lstatSync(destinationPath);
    const rename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (oldPath, newPath) => {
      if (oldPath === sourcePath && newPath === destinationPath) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      return rename(oldPath, newPath);
    });
    setJobCancelled(10);

    let result;
    try {
      result = await replacePathSafely(
        sourcePath,
        destinationPath,
        10,
        sourceStat,
        destinationStat,
      );
    } finally {
      setJobCancelled(10, false);
    }

    assert.deepEqual(result, { cancelled: true, renames: [] });
    assert.equal(fs.readFileSync(sourcePath, "utf8"), "source");
    assert.equal(fs.readFileSync(destinationPath, "utf8"), "destination");
    assert.equal(
      fs.readdirSync(rootPath).some((name) => name.includes(".lumine-")),
      false,
    );
  });

  it("reports only the child and subtree roots physically moved by a directory merge", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    const sourceExistingPath = path.join(sourcePath, "existing", "child.txt");
    const destinationExistingPath = path.join(destinationPath, "existing", "child.txt");
    const sourceSubtreePath = path.join(sourcePath, "subtree");
    const destinationSubtreePath = path.join(destinationPath, "subtree");
    fs.mkdirSync(path.dirname(sourceExistingPath), { recursive: true });
    fs.mkdirSync(path.dirname(destinationExistingPath), { recursive: true });
    fs.mkdirSync(sourceSubtreePath);
    fs.writeFileSync(sourceExistingPath, "child");
    fs.writeFileSync(path.join(sourceSubtreePath, "nested.txt"), "nested");

    const result = await movePath(sourcePath, destinationPath, 8, rootPath);
    result.renames.sort((left, right) => left.oldPath.localeCompare(right.oldPath));

    assert.deepEqual(result, {
      moved: true,
      renames: [
        {
          oldPath: sourceExistingPath,
          newPath: destinationExistingPath,
          isDirectory: false,
        },
        {
          oldPath: sourceSubtreePath,
          newPath: destinationSubtreePath,
          isDirectory: true,
        },
      ],
    });
    assert.equal(fs.existsSync(sourcePath), false);
  });

  it("executes a prepared directory merge without discovering new decisions", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    const sourceChildPath = path.join(sourcePath, "existing", "child.txt");
    const destinationChildPath = path.join(destinationPath, "existing", "child.txt");
    const sourceSubtreePath = path.join(sourcePath, "subtree");
    const destinationSubtreePath = path.join(destinationPath, "subtree");
    fs.mkdirSync(path.dirname(sourceChildPath), { recursive: true });
    fs.mkdirSync(path.dirname(destinationChildPath), { recursive: true });
    fs.mkdirSync(sourceSubtreePath);
    fs.writeFileSync(sourceChildPath, "child");
    fs.writeFileSync(path.join(sourceSubtreePath, "nested.txt"), "nested");
    const snapshot = (filePath) => {
      const stat = fs.lstatSync(filePath);
      return {
        dev: stat.dev,
        ino: stat.ino,
        isDirectory: stat.isDirectory(),
        isSymbolicLink: stat.isSymbolicLink(),
      };
    };
    const sourceSnapshot = snapshot(sourcePath);
    const existingSnapshot = snapshot(path.join(sourcePath, "existing"));
    const childSnapshot = snapshot(sourceChildPath);
    const subtreeSnapshot = snapshot(sourceSubtreePath);
    const renames = [
      { oldPath: sourceChildPath, newPath: destinationChildPath, isDirectory: false },
      { oldPath: sourceSubtreePath, newPath: destinationSubtreePath, isDirectory: true },
    ];

    const result = await executeMovePlan(
      {
        version: 1,
        checks: [
          { path: sourcePath, snapshot: sourceSnapshot },
          { path: sourceChildPath, snapshot: childSnapshot },
          { path: destinationChildPath, snapshot: null },
          { path: sourceSubtreePath, snapshot: subtreeSnapshot },
          { path: destinationSubtreePath, snapshot: null },
        ],
        actions: [
          {
            type: "rename",
            sourcePath: sourceChildPath,
            destinationPath: destinationChildPath,
            sourceSnapshot: childSnapshot,
            destinationSnapshot: null,
            replace: false,
            sameFile: false,
          },
          {
            type: "remove-directory",
            path: path.join(sourcePath, "existing"),
            snapshot: existingSnapshot,
          },
          {
            type: "rename",
            sourcePath: sourceSubtreePath,
            destinationPath: destinationSubtreePath,
            sourceSnapshot: subtreeSnapshot,
            destinationSnapshot: null,
            replace: false,
            sameFile: false,
          },
          { type: "remove-directory", path: sourcePath, snapshot: sourceSnapshot },
        ],
        renames,
        skipped: false,
        removesRoot: true,
      },
      8,
    );

    assert.deepEqual(result, { moved: true, renames });
    assert.equal(fs.existsSync(sourcePath), false);
    assert.equal(fs.readFileSync(destinationChildPath, "utf8"), "child");
    assert.equal(
      fs.readFileSync(path.join(destinationSubtreePath, "nested.txt"), "utf8"),
      "nested",
    );
  });

  it("rejects a stale prepared move before applying any action", async () => {
    const sourcePath = path.join(rootPath, "source.txt");
    const destinationPath = path.join(rootPath, "destination.txt");
    fs.writeFileSync(sourcePath, "source");
    const sourceStat = fs.lstatSync(sourcePath);
    const sourceSnapshot = {
      dev: sourceStat.dev,
      ino: sourceStat.ino,
      isDirectory: false,
      isSymbolicLink: false,
    };
    const plan = {
      version: 1,
      checks: [
        { path: sourcePath, snapshot: sourceSnapshot },
        { path: destinationPath, snapshot: null },
      ],
      actions: [
        {
          type: "rename",
          sourcePath,
          destinationPath,
          sourceSnapshot,
          destinationSnapshot: null,
          replace: false,
          sameFile: false,
        },
      ],
      renames: [{ oldPath: sourcePath, newPath: destinationPath, isDirectory: false }],
      skipped: false,
      removesRoot: true,
    };
    fs.writeFileSync(destinationPath, "external");

    let failure;
    try {
      await executeMovePlan(plan, 9);
    } catch (error) {
      failure = error;
    }

    assert.equal(failure.code, "ESTALE");
    assert.deepEqual(failure.renames, undefined);
    assert.equal(fs.readFileSync(sourcePath, "utf8"), "source");
    assert.equal(fs.readFileSync(destinationPath, "utf8"), "external");
  });
});

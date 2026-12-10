const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  copyPath,
  movePath,
  executeMovePlan,
  replacePathSafely,
  setJobCancelled,
} = require("../lib/file-operation-worker");

describe("TreeView file operation worker results", () => {
  let rootPath;

  beforeEach(() => {
    rootPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-worker-")));
  });

  afterEach(() => {
    fs.rmSync(rootPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("reports the destination root actually left by a copy", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "contents");
    const cp = fs.promises.cp.bind(fs.promises);
    let entriesDuringCopy;
    spyOn(fs.promises, "cp").and.callFake(async (...args) => {
      entriesDuringCopy = fs.readdirSync(rootPath);
      return cp(...args);
    });

    expect(await copyPath(sourcePath, destinationPath, 1)).toEqual({
      copied: true,
      creates: [{ path: destinationPath, isDirectory: true }],
    });
    expect(entriesDuringCopy).toContain(path.basename(destinationPath));
    expect(entriesDuringCopy.some((name) => name.includes(".lumine-copy-"))).toBe(false);
    expect(fs.readdirSync(rootPath).some((name) => name.includes(".lumine-copy-"))).toBe(false);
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
    expect(fs.readlinkSync(destinationLink)).toBe("file.txt");
    expect(fs.readFileSync(destinationLink, "utf8")).toBe("copy");
    expect(fs.readFileSync(path.join(sourcePath, "link"), "utf8")).toBe("source");
  });

  it("copies a dangling relative link as a link with the same target", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.symlinkSync("missing.txt", sourcePath, "file");

    expect(await copyPath(sourcePath, destinationPath, 1)).toEqual({
      copied: true,
      creates: [{ path: destinationPath, isDirectory: false }],
    });
    expect(fs.readlinkSync(destinationPath)).toBe("missing.txt");
  });

  it("retains the target of an absolute directory link or Windows junction", async () => {
    const targetPath = path.join(rootPath, "target");
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(targetPath);
    fs.symlinkSync(targetPath, sourcePath, process.platform === "win32" ? "junction" : "dir");

    await copyPath(sourcePath, destinationPath, 1);

    expect(fs.readlinkSync(destinationPath)).toBe(fs.readlinkSync(sourcePath));
    expect(fs.realpathSync.native(destinationPath)).toBe(fs.realpathSync.native(targetPath));
  });

  it("cleans a partial destination and reports no creation when copying fails", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "source");
    const failure = new Error("copy failed");
    spyOn(fs.promises, "cp").and.callFake(async (_sourcePath, copiedPath) => {
      fs.writeFileSync(copiedPath, "partial");
      throw failure;
    });

    let resultError;
    try {
      await copyPath(sourcePath, destinationPath, 2);
    } catch (error) {
      resultError = error;
    }

    expect(resultError).toBe(failure);
    expect(resultError.creates).toEqual([]);
    expect(fs.existsSync(destinationPath)).toBe(false);
  });

  it("reports a partial destination that an error cleanup could not remove", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "source");
    const failure = new Error("copy failed");
    spyOn(fs.promises, "cp").and.callFake(async (_sourcePath, copiedPath) => {
      fs.writeFileSync(copiedPath, "partial");
      throw failure;
    });
    spyOn(fs.promises, "rm").and.callFake(async () => {
      throw new Error("cleanup failed");
    });

    let resultError;
    try {
      await copyPath(sourcePath, destinationPath, 3);
    } catch (error) {
      resultError = error;
    }

    expect(resultError).toBe(failure);
    expect(resultError.partial).toBe(true);
    expect(resultError.creates).toEqual([]);
    expect(resultError.cleanupPath).toBe(destinationPath);
    expect(fs.existsSync(resultError.cleanupPath)).toBe(true);
  });

  it("does not remove a destination that wins the copy race", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "source");
    const failure = new Error("copy failed");
    spyOn(fs.promises, "cp").and.callFake(async (_sourcePath, copiedPath) => {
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

    expect(resultError).toBe(failure);
    expect(resultError.creates).toEqual([]);
    expect(fs.readFileSync(path.join(destinationPath, "external.txt"), "utf8")).toBe("external");
  });

  it("does not replace a destination that wins the file creation race", async () => {
    const sourcePath = path.join(rootPath, "source.txt");
    const destinationPath = path.join(rootPath, "destination.txt");
    fs.writeFileSync(sourcePath, "source");
    const open = fs.promises.open.bind(fs.promises);
    spyOn(fs.promises, "open").and.callFake(async (openedPath, flags, mode) => {
      if (openedPath === destinationPath) fs.writeFileSync(destinationPath, "external");
      return open(openedPath, flags, mode);
    });

    await expectAsync(copyPath(sourcePath, destinationPath, 5)).toBeRejectedWithError(
      /EEXIST|file already exists/,
    );

    expect(fs.readFileSync(sourcePath, "utf8")).toBe("source");
    expect(fs.readFileSync(destinationPath, "utf8")).toBe("external");
  });

  it("copies a file directly to its destination", async () => {
    const sourcePath = path.join(rootPath, "source.txt");
    const destinationPath = path.join(rootPath, "destination.txt");
    fs.writeFileSync(sourcePath, "source");

    expect(await copyPath(sourcePath, destinationPath, 6)).toEqual({
      copied: true,
      creates: [{ path: destinationPath, isDirectory: false }],
    });
    expect(fs.readFileSync(destinationPath, "utf8")).toBe("source");
  });

  it("reports a fresh root rename", async () => {
    const sourcePath = path.join(rootPath, "source.txt");
    const destinationPath = path.join(rootPath, "destination.txt");
    fs.writeFileSync(sourcePath, "source");

    expect(await movePath(sourcePath, destinationPath, 7, rootPath)).toEqual({
      moved: true,
      renames: [{ oldPath: sourcePath, newPath: destinationPath, isDirectory: false }],
    });
  });

  function forceCrossDeviceMove(sourcePath, destinationPath) {
    const rename = fs.promises.rename.bind(fs.promises);
    spyOn(fs.promises, "rename").and.callFake(async (oldPath, newPath) => {
      if (oldPath === sourcePath && newPath === destinationPath) {
        const error = new Error("cross-device");
        error.code = "EXDEV";
        throw error;
      }
      return rename(oldPath, newPath);
    });
  }

  it("moves an EXDEV repository directly without renaming or staging its source", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(path.join(sourcePath, ".git", "objects"), { recursive: true });
    fs.writeFileSync(path.join(sourcePath, ".git", "HEAD"), "ref: refs/heads/master");
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "contents");
    fs.symlinkSync("file.txt", path.join(sourcePath, "link"), "file");
    forceCrossDeviceMove(sourcePath, destinationPath);
    const cp = fs.promises.cp.bind(fs.promises);
    spyOn(fs.promises, "cp").and.callFake(async (from, to, options) => {
      expect(from.startsWith(sourcePath + path.sep)).toBe(true);
      expect(to.startsWith(destinationPath + path.sep)).toBe(true);
      expect(fs.existsSync(path.join(sourcePath, ".git", "HEAD"))).toBe(true);
      expect(fs.readdirSync(rootPath).some((name) => name.includes(".lumine-"))).toBe(false);
      return cp(from, to, options);
    });

    expect(await movePath(sourcePath, destinationPath, 6, rootPath)).toEqual({
      moved: true,
      renames: [{ oldPath: sourcePath, newPath: destinationPath, isDirectory: true }],
    });
    expect(fs.promises.rename).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(sourcePath)).toBe(false);
    expect(fs.readFileSync(path.join(destinationPath, "file.txt"), "utf8")).toBe("contents");
    expect(fs.readlinkSync(path.join(destinationPath, "link"))).toBe("file.txt");
    expect(fs.readFileSync(path.join(destinationPath, "link"), "utf8")).toBe("contents");
  });

  it("keeps a complete EXDEV copy and reports concrete renames when source cleanup fails", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "first.txt"), "first");
    fs.writeFileSync(path.join(sourcePath, "second.txt"), "second");
    forceCrossDeviceMove(sourcePath, destinationPath);
    const unlink = fs.promises.unlink.bind(fs.promises);
    spyOn(fs.promises, "unlink").and.callFake(async (targetPath) => {
      if (targetPath === path.join(sourcePath, "second.txt")) throw new Error("cleanup failed");
      return unlink(targetPath);
    });

    const result = await movePath(sourcePath, destinationPath, 7, rootPath);

    expect(result.skipped).toBe(true);
    expect(result.partial).toBe(true);
    expect(result.renames).toEqual([
      {
        oldPath: path.join(sourcePath, "first.txt"),
        newPath: path.join(destinationPath, "first.txt"),
        isDirectory: false,
      },
    ]);
    expect(result.creates).toEqual([{ path: destinationPath, isDirectory: true }]);
    expect(result.cleanupPath).toBe(sourcePath);
    expect(fs.existsSync(path.join(sourcePath, "first.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(sourcePath, "second.txt"), "utf8")).toBe("second");
    expect(fs.readFileSync(path.join(destinationPath, "first.txt"), "utf8")).toBe("first");
    expect(fs.readFileSync(path.join(destinationPath, "second.txt"), "utf8")).toBe("second");
  });

  it("keeps the source when its EXDEV destination changes during copying", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "source");
    forceCrossDeviceMove(sourcePath, destinationPath);
    const cp = fs.promises.cp.bind(fs.promises);
    spyOn(fs.promises, "cp").and.callFake(async (from, to, options) => {
      await cp(from, to, options);
      fs.writeFileSync(to, "external");
    });

    await expectAsync(movePath(sourcePath, destinationPath, 8, rootPath)).toBeRejectedWithError(
      /changed while the file operation was waiting/,
    );
    expect(fs.readFileSync(path.join(sourcePath, "file.txt"), "utf8")).toBe("source");
    expect(fs.readFileSync(path.join(destinationPath, "file.txt"), "utf8")).toBe("external");
  });

  it("keeps both versions when the EXDEV source changes while copying", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "original");
    forceCrossDeviceMove(sourcePath, destinationPath);
    const cp = fs.promises.cp.bind(fs.promises);
    spyOn(fs.promises, "cp").and.callFake(async (from, to, options) => {
      await cp(from, to, options);
      fs.writeFileSync(from, "modified");
    });

    await expectAsync(movePath(sourcePath, destinationPath, 9, rootPath)).toBeRejectedWithError(
      /changed while the file operation was waiting/,
    );
    expect(fs.readFileSync(path.join(sourcePath, "file.txt"), "utf8")).toBe("modified");
    expect(fs.readFileSync(path.join(destinationPath, "file.txt"), "utf8")).toBe("original");
    expect(fs.readdirSync(rootPath).some((name) => name.includes(".lumine-"))).toBe(false);
  });

  it("preserves an EXDEV source edited after cleanup has begun", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "first.txt"), "first");
    fs.writeFileSync(path.join(sourcePath, "second.txt"), "second");
    forceCrossDeviceMove(sourcePath, destinationPath);
    const unlink = fs.promises.unlink.bind(fs.promises);
    spyOn(fs.promises, "unlink").and.callFake(async (targetPath) => {
      await unlink(targetPath);
      if (targetPath === path.join(sourcePath, "first.txt"))
        fs.writeFileSync(path.join(sourcePath, "second.txt"), "modified");
    });

    const result = await movePath(sourcePath, destinationPath, 10, rootPath);
    expect(result.partial).toBe(true);
    expect(result.renames).toEqual([
      {
        oldPath: path.join(sourcePath, "first.txt"),
        newPath: path.join(destinationPath, "first.txt"),
        isDirectory: false,
      },
    ]);
    expect(fs.readFileSync(path.join(sourcePath, "second.txt"), "utf8")).toBe("modified");
    expect(fs.readFileSync(path.join(destinationPath, "second.txt"), "utf8")).toBe("second");
  });

  it("cancels an EXDEV move after copying while keeping the original source", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "contents");
    forceCrossDeviceMove(sourcePath, destinationPath);
    const cp = fs.promises.cp.bind(fs.promises);
    spyOn(fs.promises, "cp").and.callFake(async (from, to, options) => {
      await cp(from, to, options);
      setJobCancelled(11);
    });
    try {
      expect(await movePath(sourcePath, destinationPath, 11, rootPath)).toEqual({
        cancelled: true,
        renames: [],
      });
    } finally {
      setJobCancelled(11, false);
    }
    expect(fs.readFileSync(path.join(sourcePath, "file.txt"), "utf8")).toBe("contents");
    expect(fs.existsSync(destinationPath)).toBe(false);
  });

  it("preserves edits at the visible EXDEV destination when the move is cancelled", async () => {
    const sourcePath = path.join(rootPath, "source");
    const destinationPath = path.join(rootPath, "destination");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "original");
    forceCrossDeviceMove(sourcePath, destinationPath);
    const cp = fs.promises.cp.bind(fs.promises);
    spyOn(fs.promises, "cp").and.callFake(async (from, to, options) => {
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
    expect(result.cancelled).toBe(true);
    expect(result.renames).toEqual([]);
    expect(result.creates).toEqual([{ path: destinationPath, isDirectory: true }]);
    expect(result.cleanupPath).toBe(destinationPath);
    expect(fs.readFileSync(path.join(sourcePath, "file.txt"), "utf8")).toBe("original");
    expect(fs.readFileSync(path.join(destinationPath, "file.txt"), "utf8")).toBe(
      "edited destination",
    );
  });

  it("restores a replaced destination when an EXDEV move is cancelled", async () => {
    const sourcePath = path.join(rootPath, "source.txt");
    const destinationPath = path.join(rootPath, "destination.txt");
    fs.writeFileSync(sourcePath, "source");
    fs.writeFileSync(destinationPath, "destination");
    const sourceStat = fs.lstatSync(sourcePath);
    const destinationStat = fs.lstatSync(destinationPath);
    const rename = fs.promises.rename.bind(fs.promises);
    spyOn(fs.promises, "rename").and.callFake(async (oldPath, newPath) => {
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

    expect(result).toEqual({ cancelled: true, renames: [] });
    expect(fs.readFileSync(sourcePath, "utf8")).toBe("source");
    expect(fs.readFileSync(destinationPath, "utf8")).toBe("destination");
    expect(fs.readdirSync(rootPath).some((name) => name.includes(".lumine-"))).toBe(false);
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

    expect(result).toEqual({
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
    expect(fs.existsSync(sourcePath)).toBe(false);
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

    expect(result).toEqual({ moved: true, renames });
    expect(fs.existsSync(sourcePath)).toBe(false);
    expect(fs.readFileSync(destinationChildPath, "utf8")).toBe("child");
    expect(fs.readFileSync(path.join(destinationSubtreePath, "nested.txt"), "utf8")).toBe("nested");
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

    expect(failure.code).toBe("ESTALE");
    expect(failure.renames).toEqual(undefined);
    expect(fs.readFileSync(sourcePath, "utf8")).toBe("source");
    expect(fs.readFileSync(destinationPath, "utf8")).toBe("external");
  });
});

const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { GitRepository } = require("lumine");
const { movePath } = require("../../lib/operations/file-operation-worker");

describe("TreeView cross-volume Git moves", () => {
  let rootPath;
  let originalPaths;
  let originalWatchDiscovery;
  let originalScanDepth;

  beforeEach(() => {
    originalPaths = lumine.project.getPaths();
    originalWatchDiscovery = lumine.config.get("git.watchDiscovery");
    originalScanDepth = lumine.config.get("git.scanDepth");
    lumine.config.set("git.watchDiscovery", false);
    lumine.config.set("git.scanDepth", 1);
    rootPath = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-git-move-")),
    );
  });

  afterEach(async () => {
    lumine.project.setPaths(originalPaths);
    lumine.config.set("git.watchDiscovery", originalWatchDiscovery);
    lumine.config.set("git.scanDepth", originalScanDepth);
    await lumine.repositories.rescan();
    await lumine.repositories.fileChangeValidationTail;
    await lumine.fileWatchClient.settlePendingTeardown();
    await fs.promises.rm(rootPath, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  it("keeps the source available while copying and registers a working Git facade at the destination", async (t) => {
    const sourceRoot = path.join(rootPath, "A");
    const destinationRoot = path.join(rootPath, "B");
    const sourcePath = path.join(sourceRoot, "repository");
    const destinationPath = path.join(destinationRoot, "repository");
    fs.mkdirSync(sourceRoot);
    fs.mkdirSync(destinationRoot);
    // Automatic maintenance must finish with fixture setup instead of removing
    // its transient lock files while the cross-volume copy enumerates .git.
    const git = (...args) =>
      execFileSync("git", ["-c", "maintenance.autoDetach=false", ...args], {
        encoding: "utf8",
        windowsHide: true,
      });
    git("init", "-b", "master", sourcePath);
    fs.writeFileSync(path.join(sourcePath, "tracked.txt"), "tracked contents\n");
    git("-C", sourcePath, "add", "tracked.txt");
    git(
      "-C",
      sourcePath,
      "-c",
      "user.name=Spec Author",
      "-c",
      "user.email=spec@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      `core.hooksPath=${path.join(rootPath, "empty-hooks")}`,
      "commit",
      "-m",
      "Initial commit",
    );
    const headOid = git("-C", sourcePath, "rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(sourcePath, "pending.txt"), "untracked contents\n");

    lumine.project.setPaths([sourceRoot, destinationRoot]);
    await lumine.repositories.rescan();
    const original = await lumine.repositories.resolveForPath(sourcePath, { refresh: true });
    assert.ok(original instanceof GitRepository);

    const planned = { oldPath: sourcePath, newPath: destinationPath, isDirectory: true };
    const transaction = lumine.workspace.beginFileMove([planned]);
    const rename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (oldPath, newPath) => {
      if (oldPath === sourcePath && newPath === destinationPath) {
        throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
      }
      return rename(oldPath, newPath);
    });
    const cp = fs.promises.cp.bind(fs.promises);
    t.mock.method(fs.promises, "cp", async (from, to, options) => {
      assert.equal(from.startsWith(sourcePath + path.sep), true);
      assert.equal(to.startsWith(destinationPath + path.sep), true);
      assert.equal(git("-C", sourcePath, "rev-parse", "--is-inside-work-tree").trim(), "true");
      assert.equal(
        fs.readdirSync(sourceRoot).some((name) => name.includes(".lumine-")),
        false,
      );
      assert.equal(
        fs.readdirSync(destinationRoot).some((name) => name.includes(".lumine-")),
        false,
      );
      return cp(from, to, options);
    });

    let result;
    try {
      await transaction.ready;
      result = await movePath(sourcePath, destinationPath, 1, destinationRoot);
    } finally {
      await transaction.complete(result?.renames || []);
    }

    assert.deepEqual(result, { moved: true, renames: [planned] });
    assert.ok(fs.promises.cp.mock.callCount() > 0);
    assert.equal(fs.promises.rename.mock.callCount(), 1);
    assert.equal(fs.existsSync(sourcePath), false);
    assert.equal(original.isDestroyed(), true);
    const moved = lumine.repositories.getForPath(destinationPath);
    assert.ok(moved instanceof GitRepository);
    assert.notEqual(moved, original);
    assert.equal(
      fs.realpathSync.native(moved.getWorkingDirectory()),
      fs.realpathSync.native(destinationPath),
    );

    const [status, refs] = await Promise.all([
      moved.refreshStatusSnapshot(),
      moved.refreshRefsSnapshot(),
    ]);
    assert.equal(status.initialized, true);
    assert.equal(status.head.oid, headOid);
    assert.ok(status.files.some((file) => file.path === "pending.txt" && file.untracked === true));
    assert.equal(refs.initialized, true);
    assert.equal(refs.head.oid, headOid);
    assert.ok(refs.branches.some((branch) => branch.name === "master" && branch.oid === headOid));
    assert.deepEqual(fs.readdirSync(sourceRoot), []);
    assert.deepEqual(fs.readdirSync(destinationRoot), ["repository"]);
  });
});

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const path = require("path");

const Directory = require("../../lib/entries/directory");
const File = require("../../lib/entries/file");
const fs = require("../../lib/operations/fs-compat");

function realPathError(code) {
  return Object.assign(new Error(`${code}: realpath failed`), { code });
}

function createFile(fullPath) {
  return new File({ name: path.basename(fullPath), fullPath, useSyncFS: false, stats: {} });
}

function createDirectory(fullPath) {
  return new Directory({
    name: path.basename(fullPath),
    fullPath,
    expansionState: {},
    ignoredNames: { matches: () => false },
    useSyncFS: false,
    stats: {},
  });
}

describe("TreeView real-path resolution", () => {
  it("does not warn when a file or directory disappears during resolution", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const entries = [];
    let errorCode;
    t.mock.method(fs, "realpath", (entryPath, callback) => callback(realPathError(errorCode)));

    for (const code of ["ENOENT", "ENOTDIR"]) {
      errorCode = code;
      const missingPath = path.join(os.tmpdir(), `tree-view-missing-${code}`);
      entries.push(createFile(missingPath), createDirectory(missingPath));
    }

    assert.equal(warn.mock.callCount(), 0);
    for (const entry of entries) entry.destroy();
  });

  it("still warns about real filesystem failures", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    t.mock.method(fs, "realpath", (entryPath, callback) => callback(realPathError("EACCES")));
    const file = createFile(path.join(os.tmpdir(), "tree-view-inaccessible"));

    assert.ok(warn.mock.callCount() > 0);
    assert.ok(warn.mock.calls.at(-1).arguments[0].includes("EACCES"));
    file.destroy();
  });

  it("settles directory real-path loading after a stale-path error", async (t) => {
    t.mock.method(console, "warn", () => {});
    t.mock.method(fs, "realpath", (entryPath, callback) => callback(realPathError("ENOENT")));
    const directory = createDirectory(path.join(os.tmpdir(), "tree-view-removed-directory"));

    await directory.loadRealPathPromise();

    assert.equal(fs.realpath.mock.callCount(), 2);
    directory.destroy();
  });
});

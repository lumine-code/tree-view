const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const path = require("path");
const naturalCompare = require("natural-compare-lite");
const Directory = require("../../lib/entries/directory");
const { sortEntries, sortEntriesAsync } = require("../../lib/entries/entry-sorting");
const fs = require("../../lib/operations/fs-compat");

const DATE_VALUES = {
  atime: 0,
  birthtime: 1700000000001,
  ctime: 1700000000002,
  mtime: 1700000000003,
};

// Mock directory names so case-only ties can also be tested on Windows.
const MIXED_ENTRIES = [
  { name: "notes.Z", kind: "file" },
  { name: "file10.js", kind: "directory" },
  { name: "alpha.txt", kind: "file" },
  { name: "Alpha.TXT", kind: "directory" },
  { name: ".env.local", kind: "file" },
  { name: "archive.tar.gz", kind: "file" },
  { name: "archive.tar.GZ", kind: "directory" },
  { name: "file2.js", kind: "file" },
  { name: "file02.js", kind: "directory" },
  { name: "éclair.MD", kind: "directory" },
  { name: "Éclair.md", kind: "file" },
  { name: "e\u0301clair.md", kind: "file" },
  { name: ".env", kind: "file" },
  { name: "notes.a", kind: "file" },
  { name: "notes", kind: "file" },
  { name: "beta", kind: "directory" },
  { name: "directory-link", kind: "directory", symlink: true },
  { name: "file-link", kind: "file", symlink: true },
];

it("merges descending runs, retaining the original order at touching boundaries", async () => {
  for (const count of [513, 1024, 2059]) {
    const records = Array.from({ length: count }, (_, index) => {
      const number = index === 512 ? 511 : index;
      return { kind: "file", name: `file-${count - number}.jpg`, index };
    });
    for (const sortMethod of ["default", "natural"]) {
      const options = { sortMethod };
      const expected = sortEntries(records.slice(), options);
      const actual = await sortEntriesAsync(records.slice(), options, () => true);
      assert.deepEqual(
        actual.map((item) => item.index),
        expected.map((item) => item.index),
      );
      const boundary = actual.indexOf(records[511]);
      assert.ok(actual[boundary + 1] === records[512], "left run kept the first equal item");
    }
  }
});

it("keeps Unicode spelling, stable ties and mixed folders across asynchronous sort runs", async () => {
  const records = Array.from({ length: 1543 }, (_, i) => ({
    ...MIXED_ENTRIES[(i * 13) % MIXED_ENTRIES.length],
    ordinal: i,
  }));
  for (const sortMethod of ["default", "natural"]) {
    for (const sortByBase of [true, false]) {
      for (const sortByExtension of [true, false]) {
        for (const sortFoldersBeforeFiles of [true, false]) {
          const policy = { sortMethod, sortByBase, sortByExtension, sortFoldersBeforeFiles };
          const expected = sortEntries(records.slice(), policy);
          const actual = await sortEntriesAsync(records.slice(), policy, () => true);
          assert.equal(actual.length, records.length);
          assert.ok(
            actual.every((entry, i) => entry === expected[i]),
            JSON.stringify(policy),
          );
        }
      }
    }
  }
});

function referenceNames(entries, { sortMethod, sortByBase, foldersFirst }) {
  const compare =
    sortMethod === "natural"
      ? naturalCompare
      : new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
  const compareNames = (first, second) => {
    const a = first.name.toLowerCase();
    const b = second.name.toLowerCase();
    if (!sortByBase) return compare(a, b);
    const aExt = path.extname(a);
    const bExt = path.extname(b);
    const aBase = aExt ? a.slice(0, -aExt.length) : a;
    const bBase = bExt ? b.slice(0, -bExt.length) : b;
    return compare(aBase, bBase) || compare(aExt, bExt);
  };

  return entries
    .slice()
    .sort((first, second) => {
      const byKind = Number(second.kind === "directory") - Number(first.kind === "directory");
      return (
        (foldersFirst ? byKind : 0) ||
        compareNames(first, second) ||
        byKind ||
        (first.name < second.name ? -1 : first.name > second.name ? 1 : 0)
      );
    })
    .map((entry) => entry.name);
}

describe("TreeView Directory sorting and incremental enumeration", () => {
  let directory;
  let entries;
  let dateReads;
  let originalSettings;
  const directoryPath = path.join(os.tmpdir(), "tree-view-mocked-sorting");
  const settings = {
    "tree-view.sortMethod": "default",
    "tree-view.sortByBase": true,
    "tree-view.sortByExtension": false,
    "tree-view.sortFoldersBeforeFiles": true,
    "tree-view.squashDirectoryNames": false,
    "tree-view.hideIgnoredNames": false,
    "tree-view.hideVcsIgnoredFiles": false,
  };

  function makeStats(kind) {
    // Node 24 exposes the Date properties as prototype getters. They should
    // only be materialized for a model that is actually being constructed.
    const prototype = {
      isDirectory: () => kind === "directory",
      isFile: () => kind === "file",
      isSymbolicLink: () => kind === "symlink",
    };
    for (const [key, milliseconds] of Object.entries(DATE_VALUES)) {
      Object.defineProperty(prototype, key, {
        get() {
          dateReads++;
          return new Date(milliseconds);
        },
      });
    }
    return Object.assign(Object.create(prototype), { size: 123, mtimeMs: DATE_VALUES.mtime });
  }

  function entryForPath(fullPath) {
    return entries.find((entry) => entry.name === path.basename(fullPath));
  }

  function setSorting({ sortMethod, sortByBase, foldersFirst }) {
    lumine.config.set("tree-view.sortMethod", sortMethod);
    lumine.config.set("tree-view.sortByBase", sortByBase);
    lumine.config.set("tree-view.sortFoldersBeforeFiles", foldersFirst);
  }

  beforeEach((t) => {
    entries = MIXED_ENTRIES.slice();
    dateReads = 0;
    originalSettings = new Map();
    for (const [key, value] of Object.entries(settings)) {
      originalSettings.set(key, lumine.config.get(key));
      lumine.config.set(key, value);
    }
    t.mock.method(lumine.repositories, "getForPath", () => null);
    const isCaseInsensitiveResult = process.platform === "win32";
    t.mock.method(fs, "isCaseInsensitive", () => isCaseInsensitiveResult);
    t.mock.method(fs, "realpathSync", (fullPath) => fullPath);
    t.mock.method(fs, "readdirSync", () => entries.map((entry) => entry.name));
    t.mock.method(fs, "lstatSyncNoException", (fullPath) => {
      const entry = entryForPath(fullPath);
      return entry ? makeStats(entry.symlink ? "symlink" : entry.kind) : false;
    });
    t.mock.method(fs, "statSyncNoException", (fullPath) => {
      const entry = entryForPath(fullPath);
      return entry ? makeStats(entry.kind) : false;
    });
    directory = new Directory({
      name: "mocked-sorting",
      fullPath: directoryPath,
      isRoot: true,
      ignoredNames: { matches: () => false },
      useSyncFS: true,
    });
  });

  afterEach(() => {
    directory.destroy();
    for (const [key, value] of originalSettings) {
      if (value === undefined) lumine.config.unset(key);
      else lumine.config.set(key, value);
    }
  });

  for (const sortMethod of ["default", "natural"]) {
    for (const sortByBase of [false, true]) {
      for (const foldersFirst of [false, true]) {
        const options = { sortMethod, sortByBase, foldersFirst };
        it(`preserves ordering and insertion indices for ${sortMethod}, base=${sortByBase}, folders=${foldersFirst}`, () => {
          setSorting(options);
          const added = [];
          const removed = [];
          directory.onDidAddEntries((models) => added.push(models));
          directory.onDidRemoveEntries((models) => removed.push(models));

          directory.reload();
          const expectedInitial = referenceNames(entries, options);
          assert.deepEqual(
            added[0].map((entry) => entry.name),
            expectedInitial,
          );
          for (const [index, name] of expectedInitial.entries()) {
            assert.equal(directory.entries.get(name).indexInParentDirectory, index);
          }
          assert.equal(directory.entries.get("directory-link").symlink, true);
          assert.equal(directory.entries.get("file-link").symlink, true);

          const originalModels = new Map(directory.entries);
          entries = entries
            .filter((entry) => entry.name !== ".env" && entry.name !== "beta")
            .concat([
              { name: "file3.js", kind: "file" },
              { name: "aardvark", kind: "directory" },
            ]);
          directory.reload();
          const expectedReload = referenceNames(entries, options);

          assert.equal(added.length, 2);
          assert.deepEqual(
            added[1].map((entry) => entry.name),
            expectedReload.filter((name) => !originalModels.has(name)),
          );
          for (const entry of added[1]) {
            assert.equal(entry.indexInParentDirectory, expectedReload.indexOf(entry.name));
          }
          for (const [name, model] of originalModels) {
            if (name === ".env" || name === "beta") {
              assert.equal(directory.entries.has(name), false);
              assert.equal(model.destroyed, true);
            } else {
              assert.equal(directory.entries.get(name), model);
              assert.equal(model.destroyed, false);
            }
          }
          assert.equal(removed.length, 1);
          assert.deepEqual(
            removed[0],
            new Set([originalModels.get(".env"), originalModels.get("beta")]),
          );
          assert.deepEqual(directory.getEntries(), expectedReload);

          directory.reload();
          assert.equal(added.length, 2);
          assert.equal(removed.length, 1);
        });
      }
    }
  }

  it("re-reads sorting settings and renamed paths between enumerations", () => {
    setSorting({ sortMethod: "default", sortByBase: false, foldersFirst: false });
    directory.reload();
    const originalModels = new Map(directory.entries);
    const added = [];
    const removed = [];
    directory.onDidAddEntries((models) => added.push(models));
    directory.onDidRemoveEntries((models) => removed.push(models));

    let options;
    dateReads = 0;
    for (const sortMethod of ["default", "natural"]) {
      for (const sortByBase of [false, true]) {
        for (const foldersFirst of [false, true]) {
          options = { sortMethod, sortByBase, foldersFirst };
          setSorting(options);
          assert.deepEqual(directory.getEntries(), referenceNames(entries, options));
          directory.reload();
          for (const [name, model] of originalModels) {
            assert.equal(directory.entries.get(name), model);
          }
        }
      }
    }
    assert.deepEqual(added, []);
    assert.deepEqual(removed, []);
    assert.equal(dateReads, 0);

    const originalName = "file2.js";
    const renamedName = "file20.a";
    entries = entries.map((entry) =>
      entry.name === originalName ? { ...entry, name: renamedName } : entry,
    );
    directory.reload();
    const expectedNames = referenceNames(entries, options);
    const renamedModel = directory.entries.get(renamedName);

    assert.deepEqual(directory.getEntries(), expectedNames);
    assert.equal(directory.entries.has(originalName), false);
    assert.equal(originalModels.get(originalName).destroyed, true);
    assert.equal(renamedModel.path, path.join(directoryPath, renamedName));
    assert.equal(renamedModel.indexInParentDirectory, expectedNames.indexOf(renamedName));
    assert.deepEqual(added, [[renamedModel]]);
    assert.deepEqual(removed, [new Set([originalModels.get(originalName)])]);
    for (const [name, model] of originalModels) {
      if (name !== originalName) assert.equal(directory.entries.get(name), model);
    }
  });

  it("uses the last suffix for files and deterministic spelling for collation ties", () => {
    entries = [
      { name: "z1.TS", kind: "file" },
      { name: ".env.local", kind: "file" },
      { name: "archive.tar.gz", kind: "file" },
      { name: "a1.v2", kind: "file" },
      { name: "z.v02", kind: "file" },
      { name: "z01.ts", kind: "file" },
      { name: "É.txt", kind: "file" },
      { name: "e.txt", kind: "file" },
      { name: "a.v1", kind: "file" },
      { name: ".env", kind: "file" },
      { name: "README.", kind: "file" },
      { name: "x.v2", kind: "file" },
      { name: "a0.v02", kind: "file" },
      { name: "z.css", kind: "directory" },
      { name: "a.js", kind: "directory" },
    ];
    const expected = [
      "a.js",
      "z.css",
      ".env",
      "README.",
      "archive.tar.gz",
      ".env.local",
      "z01.ts",
      "z1.TS",
      "e.txt",
      "É.txt",
      "a.v1",
      "a0.v02",
      "z.v02",
      "a1.v2",
      "x.v2",
    ];
    for (const sortByBase of [true, false]) {
      setSorting({ sortMethod: "default", sortByBase, foldersFirst: true });
      lumine.config.set("tree-view.sortByExtension", true);
      directory.reload();
      assert.deepEqual(directory.getEntries(), expected);
      entries.reverse();
      assert.deepEqual(directory.getEntries(), expected);
    }
  });

  it("copies millisecond dates for new entries and skips date getters for retained models", () => {
    entries = [
      { name: "existing.txt", kind: "file" },
      { name: "existing-directory", kind: "directory" },
    ];
    directory.reload();
    const originalModels = new Map(directory.entries);
    for (const entry of directory.entries.values()) {
      assert.deepEqual(entry.stats, { size: 123, mtimeMs: DATE_VALUES.mtime, ...DATE_VALUES });
    }
    assert.ok(dateReads > 0);

    dateReads = 0;
    directory.reload();
    assert.equal(dateReads, 0);
    for (const [name, model] of originalModels) {
      assert.equal(directory.entries.get(name), model);
    }

    entries.push({ name: "new.txt", kind: "file" });
    directory.reload();
    assert.ok(dateReads > 0);
    assert.deepEqual(directory.entries.get("new.txt").stats, {
      size: 123,
      mtimeMs: DATE_VALUES.mtime,
      ...DATE_VALUES,
    });
  });
});

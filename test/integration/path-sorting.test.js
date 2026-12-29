const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const TreeViewPackage = require("../../lib/tree-view-package");
const { sortEntries } = require("../../lib/entries/entry-sorting");

describe("tree-view.sorting", () => {
  const defaults = {
    sortMethod: "default",
    sortByBase: true,
    sortByExtension: false,
    sortFoldersBeforeFiles: true,
    hideIgnoredNames: true,
    hideVcsIgnoredFiles: true,
    squashDirectoryNames: true,
  };
  let main, sorting, original;

  beforeEach(() => {
    original = new Map();
    for (const [name, value] of Object.entries(defaults)) {
      const key = "tree-view." + name;
      original.set(key, lumine.config.get(key));
      lumine.config.set(key, value);
    }
    main = new TreeViewPackage();
    main.initialize();
    sorting = main.provideTreeViewSorting();
  });

  afterEach(async () => {
    await main.deactivate();
    for (const [key, value] of original) {
      if (value === undefined) lumine.config.unset(key);
      else lumine.config.set(key, value);
    }
  });

  it("orders the supplied paths without looking up files or creating a tree", async () => {
    const nested = path.join("src", "components", "deleted.js");
    const paths = Object.freeze([
      "README.md",
      "src/file10.js",
      "lib",
      "lib/.git/hidden",
      nested,
      "src/file2.js",
      "lib/index.js",
      "src/file2.js",
    ]);
    assert.deepEqual(await sorting.sortPaths(paths), [
      "lib/.git/hidden",
      "lib/index.js",
      nested,
      "src/file2.js",
      "src/file2.js",
      "src/file10.js",
      "lib",
      "README.md",
    ]);
    assert.deepEqual(await sorting.sortPaths([]), []);
    assert.equal(main.treeView, undefined);
    if (path.sep === "/") {
      assert.deepEqual(await sorting.sortPaths(["a\\b", "z/c"]), ["z/c", "a\\b"]);
    }
  });

  it("uses the tree's sibling order at every depth for all sorting policies", async () => {
    const files = ["a.txt", "a.b.js", "Z.css", "f10.js", "f2.js", ".env", "é.md", "E.md"];
    const expand = (depth) => {
      const entries = files.map((name) => ({ kind: "file", name }));
      if (depth) entries.push({ kind: "directory", name: "b" });
      return sortEntries(entries).flatMap(({ name, kind }) =>
        kind === "file" ? name : expand(depth - 1).map((child) => name + "/" + child),
      );
    };
    const input = expand(2).reverse();
    for (const method of ["default", "natural"]) {
      lumine.config.set("tree-view.sortMethod", method);
      for (let mask = 0; mask < 8; mask++) {
        lumine.config.set("tree-view.sortByBase", Boolean(mask & 1));
        lumine.config.set("tree-view.sortByExtension", Boolean(mask & 2));
        lumine.config.set("tree-view.sortFoldersBeforeFiles", Boolean(mask & 4));
        assert.deepEqual(await sorting.sortPaths(input), expand(2));
      }
    }
  });

  it("keeps the initial policy while yielding during a large listing", async () => {
    const files = Array.from({ length: 2050 }, (_, i) => "z/file" + i);
    const result = sorting.sortPaths(["a", ...files.toReversed()]);
    lumine.config.set("tree-view.sortFoldersBeforeFiles", false);
    assert.deepEqual(await result, [...files, "a"]);
    assert.deepEqual(await sorting.sortPaths(["z/file", "a"]), ["a", "z/file"]);
  });

  it("orders records by project root, nearest nested root, external path and then untitled", async (t) => {
    const z = path.resolve("z");
    const a = path.resolve("a");
    const nested = path.join(z, "inner");
    const roots = [z, a, nested];
    t.mock.method(lumine.project, "getPaths", () => roots);
    const files = [
      null,
      path.resolve("other"),
      path.join(a, "first"),
      path.join(nested, "a"),
      path.join(z, "file10"),
      path.join(z, "file2"),
      path.join(z, "file2"),
      null,
    ];
    const records = files.map((file, id) => ({ file, id }));
    const sorted = await sorting.sortProjectPaths(records, { getPath: (item) => item.file });
    assert.deepEqual(
      sorted.map((item) => item.id),
      [5, 6, 4, 2, 3, 1, 0, 7],
    );
    assert.equal(sorted[0], records[5]);
  });

  it("sorts sibling records without changing the array and cancels large requests", async () => {
    const entries = [
      { name: "a", kind: "file" },
      { name: "z", kind: "directory" },
    ];
    assert.deepEqual(await sorting.sortEntries(entries), [entries[1], entries[0]]);
    const controller = new AbortController();
    const pending = sorting.sortPaths(
      Array.from({ length: 5000 }, (_, i) => String(i)),
      { signal: controller.signal },
    );
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
  });

  it("observes root changes only for consumers of project ordering", async (t) => {
    const projectChanged = t.mock.fn(),
      relativeChanged = t.mock.fn();
    const project = sorting.onDidChange(projectChanged, { project: true });
    const relative = sorting.onDidChange(relativeChanged);
    const previous = lumine.project.getPaths();
    try {
      const root = await globalThis.createTempDirectory("tree-view-order-");
      lumine.project.setPaths([root]);
      assert.ok(projectChanged.mock.callCount() > 0);
      assert.equal(relativeChanged.mock.callCount(), 0);
    } finally {
      project.dispose();
      relative.dispose();
      lumine.project.setPaths(previous);
    }
  });

  it("only observes ordering changes and releases each subscription", async (t) => {
    const changed = t.mock.fn();
    const lease = sorting.onDidChange(changed);
    lumine.config.set("tree-view.hideIgnoredNames", false);
    lumine.config.set("tree-view.hideVcsIgnoredFiles", false);
    lumine.config.set("tree-view.squashDirectoryNames", false);
    assert.equal(changed.mock.callCount(), 0);
    lumine.config.set("tree-view.sortMethod", "natural");
    lumine.config.set("tree-view.sortByBase", false);
    lumine.config.set("tree-view.sortByExtension", true);
    lumine.config.set("tree-view.sortFoldersBeforeFiles", false);
    assert.equal(changed.mock.callCount(), 4);
    lease.dispose();
    lumine.config.set("tree-view.sortByBase", true);
    sorting.onDidChange(changed);
    await main.deactivate();
    main.initialize();
    lumine.config.set("tree-view.sortByBase", false);
    assert.equal(changed.mock.callCount(), 4);
  });
});

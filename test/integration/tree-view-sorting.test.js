const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Tree View extension sorting", () => {
  const namesByName = ["a.js", "b.css", "c.js", "d.css"];
  const namesByExtension = ["b.css", "d.css", "a.js", "c.js"];
  const settings = {
    "tree-view.sortMethod": "default",
    "tree-view.sortByBase": true,
    "tree-view.sortFoldersBeforeFiles": false,
    "tree-view.sortByExtension": false,
    "tree-view.hideIgnoredNames": false,
    "tree-view.squashDirectoryNames": false,
  };
  let projectPath;
  let projectPaths;
  let previousSettings;

  beforeEach(() => {
    projectPaths = lumine.project.getPaths();
    previousSettings = new Map();
    for (const [key, value] of Object.entries(settings)) {
      previousSettings.set(key, lumine.config.get(key));
      lumine.config.set(key, value);
    }

    projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-extension-sort-")));
    const nestedPath = path.join(projectPath, "b.nested");
    fs.mkdirSync(nestedPath);
    fs.mkdirSync(path.join(projectPath, "z.folder"));
    for (const directory of [projectPath, nestedPath]) {
      for (const name of namesByName) fs.writeFileSync(path.join(directory, name), "");
    }
    lumine.project.setPaths([projectPath]);
    globalThis.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("tree-view");
    lumine.project.setPaths(projectPaths);
    for (const [key, value] of previousSettings) {
      if (value === undefined) lumine.config.unset(key);
      else lumine.config.set(key, value);
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function renderedChildren(tree, parent) {
    return Array.from(tree.list.querySelectorAll(".tree-view-row"), (row) => row.treeEntry)
      .filter((entry) => entry.parent === parent)
      .map((entry) => entry.name);
  }

  it("reorders files in open directories while retaining selection, models and live observation", async () => {
    const { mainModule } = await lumine.packages.activatePackage("tree-view");
    const tree = mainModule.getTreeViewInstance();
    await tree.show();
    const [root] = tree.roots;
    await root.expand();
    const nested = tree.treeEntryForPath(path.join(projectPath, "b.nested"));
    await nested.expand();
    const rootFile = tree.treeEntryForPath(path.join(projectPath, "a.js"));
    const nestedFile = tree.treeEntryForPath(path.join(nested.getPath(), "d.css"));
    tree.selectEntry(rootFile);
    tree.selectMultipleEntries(nestedFile);
    const rootWatch = root.directory.watchSubscription;
    const nestedWatch = nested.directory.watchSubscription;
    const rootFileRow = tree.elementForTreeEntry(rootFile);
    const nestedFileRow = tree.elementForTreeEntry(nestedFile);
    assert.deepEqual(renderedChildren(tree, root), [
      "a.js",
      "b.css",
      "b.nested",
      "c.js",
      "d.css",
      "z.folder",
    ]);
    assert.deepEqual(renderedChildren(tree, nested), namesByName);

    lumine.config.set("tree-view.sortByExtension", true);
    await flushMicrotasks();

    assert.deepEqual(renderedChildren(tree, root), [
      "b.css",
      "d.css",
      "b.nested",
      "a.js",
      "c.js",
      "z.folder",
    ]);
    assert.deepEqual(renderedChildren(tree, nested), namesByExtension);
    assert.equal(tree.roots[0], root);
    assert.equal(tree.treeEntryForPath(nested.getPath()), nested);
    assert.equal(tree.treeEntryForPath(rootFile.getPath()), rootFile);
    assert.equal(tree.treeEntryForPath(nestedFile.getPath()), nestedFile);
    assert.equal(tree.elementForTreeEntry(rootFile), rootFileRow);
    assert.equal(tree.elementForTreeEntry(nestedFile), nestedFileRow);
    assert.equal(root.isExpanded, true);
    assert.equal(nested.isExpanded, true);
    assert.deepEqual(new Set(tree.getSelectedEntries()), new Set([rootFile, nestedFile]));
    assert.equal(tree.selectedEntry(), nestedFile);
    assert.equal(root.directory.watchSubscription, rootWatch);
    assert.equal(nested.directory.watchSubscription, nestedWatch);
    assert.equal(rootWatch?.isDisposed, false);
    assert.equal(nestedWatch?.isDisposed, false);

    lumine.config.set("tree-view.sortFoldersBeforeFiles", true);
    await flushMicrotasks();
    assert.deepEqual(renderedChildren(tree, root), ["b.nested", "z.folder", ...namesByExtension]);

    const addedPath = path.join(nested.getPath(), "aa.css");
    fs.writeFileSync(addedPath, "");
    await conditionPromise(
      () => tree.treeEntryForPath(addedPath)?.getPath() === addedPath,
      "the newly created file row",
    );
    assert.deepEqual(renderedChildren(tree, nested), ["aa.css", ...namesByExtension]);

    lumine.config.set("tree-view.sortByExtension", false);
    await flushMicrotasks();
    assert.deepEqual(renderedChildren(tree, root), ["b.nested", "z.folder", ...namesByName]);
    assert.deepEqual(renderedChildren(tree, nested), ["a.js", "aa.css", "b.css", "c.js", "d.css"]);
    assert.equal(tree.selectedEntry(), nestedFile);
    assert.equal(nested.directory.watchSubscription, nestedWatch);
  });
});

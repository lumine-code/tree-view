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
    jasmine.useRealClock();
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
    jasmine.attachToDOM(lumine.workspace.getElement());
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
    expect(renderedChildren(tree, root)).toEqual([
      "a.js",
      "b.css",
      "b.nested",
      "c.js",
      "d.css",
      "z.folder",
    ]);
    expect(renderedChildren(tree, nested)).toEqual(namesByName);

    lumine.config.set("tree-view.sortByExtension", true);
    await flushMicrotasks();

    expect(renderedChildren(tree, root)).toEqual([
      "b.css",
      "d.css",
      "b.nested",
      "a.js",
      "c.js",
      "z.folder",
    ]);
    expect(renderedChildren(tree, nested)).toEqual(namesByExtension);
    expect(tree.roots[0]).toBe(root);
    expect(tree.treeEntryForPath(nested.getPath())).toBe(nested);
    expect(tree.treeEntryForPath(rootFile.getPath())).toBe(rootFile);
    expect(tree.treeEntryForPath(nestedFile.getPath())).toBe(nestedFile);
    expect(tree.elementForTreeEntry(rootFile)).toBe(rootFileRow);
    expect(tree.elementForTreeEntry(nestedFile)).toBe(nestedFileRow);
    expect(root.isExpanded).toBe(true);
    expect(nested.isExpanded).toBe(true);
    expect(new Set(tree.getSelectedEntries())).toEqual(new Set([rootFile, nestedFile]));
    expect(tree.selectedEntry()).toBe(nestedFile);
    expect(root.directory.watchSubscription).toBe(rootWatch);
    expect(nested.directory.watchSubscription).toBe(nestedWatch);
    expect(rootWatch?.isDisposed).toBe(false);
    expect(nestedWatch?.isDisposed).toBe(false);

    lumine.config.set("tree-view.sortFoldersBeforeFiles", true);
    await flushMicrotasks();
    expect(renderedChildren(tree, root)).toEqual(["b.nested", "z.folder", ...namesByExtension]);

    const addedPath = path.join(nested.getPath(), "aa.css");
    fs.writeFileSync(addedPath, "");
    await conditionPromise(
      () => tree.treeEntryForPath(addedPath)?.getPath() === addedPath,
      "the newly created file row",
    );
    expect(renderedChildren(tree, nested)).toEqual(["aa.css", ...namesByExtension]);

    lumine.config.set("tree-view.sortByExtension", false);
    await flushMicrotasks();
    expect(renderedChildren(tree, root)).toEqual(["b.nested", "z.folder", ...namesByName]);
    expect(renderedChildren(tree, nested)).toEqual(["a.js", "aa.css", "b.css", "c.js", "d.css"]);
    expect(tree.selectedEntry()).toBe(nestedFile);
    expect(nested.directory.watchSubscription).toBe(nestedWatch);
  });
});

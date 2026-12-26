const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Tree View entries replaced with another filesystem kind", () => {
  let tree;
  let scratch;
  let scratchInput;
  let projectPaths;

  beforeEach((t) => {
    for (const launcher of ["openExternal", "openPath", "showItemInFolder", "openApplication"]) {
      const mockResult = Promise.resolve();
      t.mock.method(lumine.shell, launcher, () => mockResult);
    }
    const openWindowResult = Promise.resolve();
    t.mock.method(lumine.application, "openWindow", () => openWindowResult);
    projectPaths = lumine.project.getPaths();
    scratchInput = fs.mkdtempSync(path.join(os.tmpdir(), "tree-entry-kind-"));
    scratch = fs.realpathSync.native(scratchInput);
    lumine.config.set("tree-view.squashDirectoryNames", true);
  });

  afterEach(async () => {
    for (const editor of lumine.workspace.getTextEditors()) editor.destroy();
    if (lumine.packages.isPackageActive("tree-view")) {
      await lumine.packages.deactivatePackage("tree-view");
    }
    if (lumine.packages.getLoadedPackage("tree-view")) {
      await lumine.packages.unloadPackage("tree-view");
    }
    lumine.project.setPaths(projectPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const tempRoot = fs.realpathSync.native(os.tmpdir());
    const relative = path.relative(tempRoot, fs.realpathSync.native(scratch));
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error("Scratch directory escaped the private temporary root");
    }
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function startTree(projectPath = scratch) {
    lumine.project.setPaths([projectPath]);
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("tree-view");
    tree = lumine.packages.getActivePackage("tree-view").mainModule.getTreeViewInstance();
    await tree.show();
    await tree.roots[0].expand();
    // The synchronous disk replacement completes before either explicit
    // refresh starts; normal watchers remain active and use the async API.
    return tree.roots[0].directory;
  }

  function createDirectoryTarget(target) {
    fs.mkdirSync(path.join(target, "inner"), { recursive: true });
    fs.writeFileSync(path.join(target, "inner", "readme.txt"), "nested content\n");
  }

  for (const refresh of ["reload", "reloadAsync"]) {
    it(`${refresh} replaces a squashed directory row with an openable file`, async (t) => {
      const target = path.join(scratch, "changing");
      createDirectoryTarget(target);
      const directory = await startTree();
      const previous = directory.entries.get("changing");
      assert.equal(previous.path, path.join(target, "inner"));
      fs.unlinkSync(path.join(target, "inner", "readme.txt"));
      fs.rmdirSync(path.join(target, "inner"));
      fs.rmdirSync(target);
      fs.writeFileSync(target, "replacement content\n");

      await directory[refresh]();

      const entry = tree.treeEntryForPath(target);
      assert.notEqual(directory.entries.get("changing"), previous);
      assert.equal(entry?.kind, "file");
      assert.equal(directory.entries.get("changing").realPath, target);
      if (entry?.kind !== "file") return;
      tree.selectEntry(entry);
      t.mock.method(tree, "openSelectedEntry");
      lumine.commands.dispatch(tree.element, "tree-view:open-selected-entry");
      await tree.openSelectedEntry.mock.calls.at(-1).result;
      assert.equal(lumine.workspace.getActiveTextEditor().getPath(), target);
      assert.equal(lumine.workspace.getActiveTextEditor().getText(), "replacement content\n");
    });

    it(`${refresh} replaces a file row with a freshly squashed expandable directory`, async () => {
      const target = path.join(scratch, "changing");
      fs.writeFileSync(target, "original file\n");
      const directory = await startTree();
      const previous = directory.entries.get("changing");
      fs.unlinkSync(target);
      createDirectoryTarget(target);

      await directory[refresh]();

      const entry = tree.treeEntryForPath(path.join(target, "inner"));
      assert.notEqual(directory.entries.get("changing"), previous);
      assert.equal(entry?.kind, "directory");
      assert.equal(directory.entries.get("changing").realPath, path.join(target, "inner"));
      if (entry?.kind !== "directory") return;
      await entry.expand();
      assert.equal(tree.treeEntryForPath(path.join(target, "inner", "readme.txt"))?.kind, "file");
    });
  }

  it("keeps unchanged file and expanded directory models across both refresh APIs", async () => {
    fs.writeFileSync(path.join(scratch, "stable.txt"), "stable\n");
    createDirectoryTarget(path.join(scratch, "stable-directory"));
    const directory = await startTree(scratchInput);
    const file = directory.entries.get("stable.txt");
    const folder = directory.entries.get("stable-directory");
    const folderEntry = tree.treeEntryForPath(folder.path);
    await folderEntry.expand();

    directory.reload();
    await directory.reloadAsync();

    assert.equal(directory.entries.get("stable.txt"), file);
    assert.equal(directory.entries.get("stable-directory"), folder);
    assert.equal(tree.treeEntryForPath(folder.path), folderEntry);
    assert.equal(folderEntry.isExpanded, true);
    assert.equal(fs.realpathSync.native(directory.realPath), scratch);
    assert.equal(fs.realpathSync.native(file.realPath), path.join(scratch, "stable.txt"));
  });
});

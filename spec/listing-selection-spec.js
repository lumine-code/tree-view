const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Directory = require("../lib/directory");
const TreeView = require("../lib/tree-view");

describe("Tree selection at listing publication", () => {
  let project, originalPaths, tree, root, source, other, settings;
  beforeEach(async () => {
    originalPaths = lumine.project.getPaths();
    settings = new Map();
    for (const key of [
      "tree-view.confirmDelete",
      "tree-view.squashDirectoryNames",
      "tree-view.autoReveal",
    ]) {
      settings.set(key, lumine.config.get(key));
      lumine.config.set(key, false);
    }
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-listing-")));
    source = path.join(project, "before.txt");
    other = path.join(project, "other.txt");
    for (const file of [source, other]) fs.writeFileSync(file, "content");
    // Control the order of shell, workspace and watcher notifications.
    spyOn(Directory.prototype, "watch").and.resolveTo();
    lumine.project.setPaths([project]);
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    tree = new TreeView({});
    await tree.show();
    root = tree.roots[0];
    await root.expand();
    tree.selectEntryForPath(source);
  });

  afterEach(async () => {
    await tree?.destroy();
    lumine.project.setPaths(originalPaths);
    for (const [key, value] of settings) lumine.config.set(key, value);
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  for (const first of ["shell", "listing"]) {
    it(`hands the selection to the parent only when the row disappears (${first} first)`, async () => {
      const row = tree.entryForPath(source);
      const changes = [];
      tree.onDidChangeSelection(({ paths }) => changes.push([paths, row.isConnected]));
      spyOn(lumine.shell, "trashItem").and.callFake(async (file) => {
        fs.unlinkSync(file);
        if (first === "listing") {
          await root.directory.reloadAsync();
          expect(tree.selectedEntry()).toBe(root);
        }
      });
      await tree.removeSelectedEntries({ target: tree.element });
      if (first === "shell") {
        expect(row).toHaveClass("selected");
        expect(tree.selectedPaths()).toEqual([source]);
        expect(changes).toEqual([]);
        await root.directory.reloadAsync();
      }
      expect(changes).toEqual([[[project], false]]);
      expect(tree.elementForTreeEntry(root)).toHaveClass("selected");
    });
  }

  it("keeps the surviving part of a failed deletion selected", async () => {
    spyOn(lumine.notifications, "addError");
    spyOn(lumine.shell, "trashItem").and.callFake(async (file) => {
      if (file === other) throw new Error("locked");
      fs.unlinkSync(file);
    });
    tree.selectMultipleEntries(tree.treeEntryForPath(other));
    await tree.removeSelectedEntries({ target: tree.element });
    await root.directory.reloadAsync();
    expect(tree.selectedPaths()).toEqual([other]);
    await tree.removeSelectedEntries({ target: tree.element });
    expect(tree.selectedPaths()).toEqual([other]);
  });

  it("does not undo a click while trash is pending", async () => {
    spyOn(lumine.shell, "trashItem").and.callFake(async (file) => {
      tree.selectEntryForPath(other);
      fs.unlinkSync(file);
    });
    await tree.removeSelectedEntries({ target: tree.element });
    await root.directory.reloadAsync();
    expect(tree.selectedPaths()).toEqual([other]);
  });

  for (const first of ["document", "listing"]) {
    it(`selects a renamed active file without an intermediate parent (${first} first)`, async () => {
      const next = path.join(project, "next.txt");
      const editor = await lumine.workspace.open(source);
      tree.selectEntryForPath(source);
      const changes = [];
      tree.onDidChangeSelection(({ paths }) => changes.push(paths));
      if (first === "listing") {
        const run = tree.fileOperationProcess.run.bind(tree.fileOperationProcess);
        spyOn(tree.fileOperationProcess, "run").and.callFake(async (...args) => {
          const result = await run(...args);
          await root.directory.reloadAsync();
          return result;
        });
      }
      await tree.runFileMove(source, next);
      expect(editor.getPath()).toBe(next);
      if (first === "document") {
        expect(tree.selectedPaths()).toEqual([source]);
        await root.directory.reloadAsync();
      }
      expect(tree.selectedPaths()).toEqual([next]);
      expect(changes).toEqual([[next]]);
    });
  }

  it("does not let the active document retargeting undo a newer click", async () => {
    await lumine.workspace.open(source);
    const run = tree.fileOperationProcess.run.bind(tree.fileOperationProcess);
    spyOn(tree.fileOperationProcess, "run").and.callFake(async (...args) => {
      tree.selectEntryForPath(other);
      return run(...args);
    });
    await tree.runFileMove(source, path.join(project, "renamed.txt"));
    await root.directory.reloadAsync();
    expect(tree.selectedPaths()).toEqual([other]);
  });

  it("does not jump to the destination or expand it when moving an active file", async () => {
    const folder = path.join(project, "folder");
    fs.mkdirSync(folder);
    await root.directory.reloadAsync();
    await lumine.workspace.open(source);
    tree.selectEntryForPath(source);
    const changes = [];
    tree.onDidChangeSelection(({ paths }) => changes.push(paths));
    await tree.runFileMove(source, path.join(folder, path.basename(source)));
    expect(changes).toEqual([]);
    await root.directory.reloadAsync();
    expect(changes).toEqual([[project]]);
    expect(tree.treeEntryForPath(folder).isExpanded).toBeFalse();
  });

  it("keeps the original selection until the listing changes in collapsed directory mode", async () => {
    lumine.config.set("tree-view.squashDirectoryNames", true);
    root = tree.roots[0];
    await root.expand();
    tree.selectEntryForPath(source);
    spyOn(lumine.shell, "trashItem").and.callFake((file) => fs.unlinkSync(file));
    await tree.removeSelectedEntries({ target: tree.element });
    expect(tree.selectedPaths()).toEqual([source]);
    await root.directory.reloadAsync();
    expect(tree.selectedEntry()).toBe(root);
  });

  it("restores selection on a directory that becomes part of a squashed chain", async () => {
    const parent = path.join(project, "folder"),
      nested = path.join(parent, "nested");
    fs.mkdirSync(nested, { recursive: true });
    const file = path.join(parent, "file.txt");
    fs.writeFileSync(file, "example");
    lumine.config.set("tree-view.squashDirectoryNames", true);
    await tree.roots[0].expand();
    const folder = tree.treeEntryForPath(parent);
    await folder.expand();
    tree.selectEntryForPath(file);
    const update = spyOn(tree, "updateRoots").and.callThrough();
    fs.unlinkSync(file);
    await folder.directory.reloadAsync();
    await update.calls.mostRecent().returnValue;
    expect(tree.selectedPaths()).toEqual([nested]);
  });

  it("reveals a newly created directory after rebuilding squashed paths", async () => {
    lumine.config.set("tree-view.squashDirectoryNames", true);
    await tree.roots[0].expand();
    tree.selectEntry(tree.roots[0]);
    const created = new Promise((resolve) => tree.onDirectoryCreated(resolve));
    tree.add(false);
    const editor = document.querySelector(".tree-view-dialog lumine-text-editor").getModel();
    editor.setText(path.join("one", "two"));
    lumine.commands.dispatch(editor.element, "tree-view:confirm");
    await created;
    expect(tree.selectedPaths()).toEqual([path.join(project, "one", "two")]);
    expect(tree.selectedEntry().isExpanded).toBeFalse();
  });
});

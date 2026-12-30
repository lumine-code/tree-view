const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Directory = require("../../lib/entries/directory");
const TreeView = require("../../lib/tree-view");

describe("Tree selection at listing publication", () => {
  let project, originalPaths, tree, root, source, other, settings;
  beforeEach(async (t) => {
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
    t.mock.method(Directory.prototype, "watch", async () => {});
    lumine.project.setPaths([project]);
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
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

  it("keeps the mounted selected row and its label through an atomic save", async () => {
    const previous = tree.treeEntryForPath(source);
    const row = tree.elementForTreeEntry(previous);
    const label = row.fileName;
    const changes = [];
    tree.onDidChangeSelection(({ paths }) => changes.push(paths));
    tree.focus();
    const focus = document.activeElement;
    let mutations = 0;
    const observer = new MutationObserver((records) => {
      mutations += records.length;
    });
    observer.observe(tree.list, { childList: true, subtree: true });
    try {
      const staging = path.join(project, "staging");
      fs.writeFileSync(staging, "replacement");
      fs.renameSync(staging, source);
      await root.directory.reloadAsync({
        rescan: true,
        changedNames: new Set([path.basename(source)]),
      });
      const current = tree.treeEntryForPath(source);
      assert.ok(previous.file.destroyed && current !== previous, "file identity was replaced");
      assert.ok(tree.elementForTreeEntry(current) === row, "same row");
      assert.ok(row.isConnected && row.fileName === label, "same label");
      assert.ok(row.file === current.file && row.treeEntry === current, "current model");
      assert.ok(!previous.views.has(tree.rowViews.get(current)), "released old view binding");
      assert.ok(document.activeElement === focus, "focus stayed in the tree");
      assert.ok(tree.selectedEntry() === current, "selection follows the file");
      assert.deepEqual(changes, []);
      assert.equal(mutations + observer.takeRecords().length, 0);
    } finally {
      observer.disconnect();
    }
  });

  it("replaces selected and offscreen files without rebuilding a wide or hidden tree", async (t) => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.resolve(__dirname, "../../styles/main.css"),
    );
    t.after(() => stylesheet.dispose());
    tree.element.style.cssText = "position:fixed;inset:0;width:300px;height:340px";
    for (let i = 0; i < 700; i++) fs.writeFileSync(path.join(project, `row-${i}.txt`), "x");
    await root.directory.reloadAsync();
    await globalThis.waitForFrames(
      () => tree.scroller.clientHeight > 0 && tree.scrollportHeight === tree.scroller.clientHeight,
    );
    const rowWindow = tree.rowWindow;
    const offscreen = [...rowWindow.widthBlocks.keys()].findLast(
      (entry) => entry.file && !tree.rowViews.has(entry),
    );
    assert.ok(offscreen, "fixture has an unmounted width block anchor");
    const block = rowWindow.widthBlocks.get(offscreen);
    const selected = tree.treeEntryForPath(source);
    const row = tree.elementForTreeEntry(selected);
    const tops = tree.rowTops;
    const layout = t.mock.method(tree, "rebuildVisibleRows");
    const prepare = t.mock.method(root.directory, "prepareView");
    // Cross the metadata concurrency boundary with a mixture of mounted
    // and offscreen rows, including a width block anchor.
    const paths = new Set([offscreen.getPath(), source]);
    for (let i = 0; i < 32; i++) paths.add(path.join(project, `row-${i}.txt`));
    for (const target of paths) {
      const staging = path.join(project, "staging");
      fs.writeFileSync(staging, "replacement");
      fs.renameSync(staging, target);
    }
    await root.directory.reloadAsync({
      rescan: true,
      changedNames: new Set(Array.from(paths, (target) => path.basename(target))),
    });
    const current = tree.treeEntryForPath(offscreen.getPath());
    assert.ok(current !== offscreen && offscreen.file.destroyed, "offscreen model replaced");
    assert.ok(!rowWindow.widthBlocks.has(offscreen));
    assert.ok(rowWindow.widthBlocks.get(current) === block, "width block transferred");
    assert.ok(!tree.rowViews.has(current), "offscreen file stayed unmounted");
    assert.ok(tree.visibleRows[current.index] === current, "current visible slot");
    assert.ok(
      tree.selectedEntry() !== selected && selected.file.destroyed,
      "selected model replaced",
    );
    assert.ok(tree.elementForTreeEntry(tree.selectedEntry()) === row, "same selected row");
    assert.ok(tree.rowTops === tops, "same geometry");
    await tree.hide();
    fs.writeFileSync(path.join(project, "staging"), "hidden replacement");
    fs.renameSync(path.join(project, "staging"), source);
    await root.directory.reloadAsync({
      rescan: true,
      changedNames: new Set([path.basename(source)]),
    });
    assert.equal(layout.mock.callCount(), 0);
    assert.equal(prepare.mock.callCount(), 0);
    await tree.show();
    assert.ok(tree.entryForPath(source) === row, "same row after reveal");
    assert.ok(
      row.file === root.directory.entries.get(path.basename(source)),
      "latest file after reveal",
    );
    assert.deepEqual(tree.selectedPaths(), [source]);
  });

  for (const first of ["shell", "listing"]) {
    it(`hands the selection to the parent only when the row disappears (${first} first)`, async (t) => {
      const row = tree.entryForPath(source);
      const changes = [];
      tree.onDidChangeSelection(({ paths }) => changes.push([paths, row.isConnected]));
      t.mock.method(lumine.shell, "trashItem", async (file) => {
        fs.unlinkSync(file);
        if (first === "listing") {
          await root.directory.reloadAsync();
          assert.equal(tree.selectedEntry(), root);
        }
      });
      await tree.removeSelectedEntries({ target: tree.element });
      if (first === "shell") {
        assert.ok(row.classList.contains("selected"));
        assert.deepEqual(tree.selectedPaths(), [source]);
        assert.deepEqual(changes, []);
        await root.directory.reloadAsync();
      }
      assert.deepEqual(changes, [[[project], false]]);
      assert.ok(tree.elementForTreeEntry(root).classList.contains("selected"));
    });
  }

  it("keeps the surviving part of a failed deletion selected", async (t) => {
    t.mock.method(lumine.notifications, "addError", () => {});
    t.mock.method(lumine.shell, "trashItem", async (file) => {
      if (file === other) throw new Error("locked");
      fs.unlinkSync(file);
    });
    tree.selectMultipleEntries(tree.treeEntryForPath(other));
    await tree.removeSelectedEntries({ target: tree.element });
    await root.directory.reloadAsync();
    assert.deepEqual(tree.selectedPaths(), [other]);
    await tree.removeSelectedEntries({ target: tree.element });
    assert.deepEqual(tree.selectedPaths(), [other]);
  });

  it("does not undo a click while trash is pending", async (t) => {
    t.mock.method(lumine.shell, "trashItem", async (file) => {
      tree.selectEntryForPath(other);
      fs.unlinkSync(file);
    });
    await tree.removeSelectedEntries({ target: tree.element });
    await root.directory.reloadAsync();
    assert.deepEqual(tree.selectedPaths(), [other]);
  });

  for (const first of ["document", "listing"]) {
    it(`selects a renamed active file without an intermediate parent (${first} first)`, async (t) => {
      const next = path.join(project, "next.txt");
      const editor = await lumine.workspace.open(source);
      tree.selectEntryForPath(source);
      const changes = [];
      tree.onDidChangeSelection(({ paths }) => changes.push(paths));
      if (first === "listing") {
        const run = tree.fileOperationProcess.run.bind(tree.fileOperationProcess);
        t.mock.method(tree.fileOperationProcess, "run", async (...args) => {
          const result = await run(...args);
          await root.directory.reloadAsync();
          return result;
        });
      }
      await tree.runFileMove(source, next);
      assert.equal(editor.getPath(), next);
      if (first === "document") {
        assert.deepEqual(tree.selectedPaths(), [source]);
        await root.directory.reloadAsync();
      }
      assert.deepEqual(tree.selectedPaths(), [next]);
      assert.deepEqual(changes, [[next]]);
    });
  }

  it("does not let the active document retargeting undo a newer click", async (t) => {
    await lumine.workspace.open(source);
    const run = tree.fileOperationProcess.run.bind(tree.fileOperationProcess);
    t.mock.method(tree.fileOperationProcess, "run", async (...args) => {
      tree.selectEntryForPath(other);
      return run(...args);
    });
    await tree.runFileMove(source, path.join(project, "renamed.txt"));
    await root.directory.reloadAsync();
    assert.deepEqual(tree.selectedPaths(), [other]);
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
    assert.deepEqual(changes, []);
    await root.directory.reloadAsync();
    assert.deepEqual(changes, [[project]]);
    assert.equal(tree.treeEntryForPath(folder).isExpanded, false);
  });

  it("keeps the original selection until the listing changes in collapsed directory mode", async (t) => {
    lumine.config.set("tree-view.squashDirectoryNames", true);
    root = tree.roots[0];
    await root.expand();
    tree.selectEntryForPath(source);
    t.mock.method(lumine.shell, "trashItem", (file) => fs.unlinkSync(file));
    await tree.removeSelectedEntries({ target: tree.element });
    assert.deepEqual(tree.selectedPaths(), [source]);
    await root.directory.reloadAsync();
    assert.equal(tree.selectedEntry(), root);
  });

  it("restores selection on a directory that becomes part of a squashed chain", async (t) => {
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
    const update = t.mock.method(tree, "updateRoots");
    fs.unlinkSync(file);
    await folder.directory.reloadAsync();
    await update.mock.calls.at(-1).result;
    assert.deepEqual(tree.selectedPaths(), [nested]);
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
    assert.deepEqual(tree.selectedPaths(), [path.join(project, "one", "two")]);
    assert.equal(tree.selectedEntry().isExpanded, false);
  });
});

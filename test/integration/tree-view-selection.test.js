const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const TreeEntry = require("../../lib/rows/tree-entry");
const useProjectTree = require("./helpers/project-tree");

describe("TreeView construction", () => {
  const createTree = useProjectTree();
  let treeView;

  describe("the selection a package reads", () => {
    it("publishes only the completed range and leaves retained rows untouched", async (t) => {
      treeView = createTree();
      await treeView.roots[0].expand();
      const [first, anchor, third, fourth] = treeView.visibleRows;
      treeView.selectRange(anchor, third);
      const snapshots = [];
      const subscription = treeView.onDidChangeSelection((state) => snapshots.push(state));
      t.after(() => subscription.dispose());
      const sync = t.mock.method(anchor, "syncViews");
      treeView.selectRange(anchor, fourth);
      assert.deepEqual(
        snapshots.map((state) => state.paths),
        [[anchor.getPath(), third.getPath(), fourth.getPath()]],
      );
      assert.equal(sync.mock.callCount(), 0);
      snapshots.length = 0;
      treeView.selectRange(anchor, first);
      assert.deepEqual(
        snapshots.map((state) => state.paths),
        [[first.getPath(), anchor.getPath()]],
      );
      assert.equal(sync.mock.callCount(), 0);
      assert.equal(snapshots[0].primary.path, anchor.getPath());
    });

    it("announces the retained keyboard anchor when selecting all rows", async (t) => {
      treeView = createTree();
      await treeView.roots[0].expand();
      const anchor = treeView.visibleRows[2];
      treeView.selectEntry(anchor);
      const snapshots = [];
      const subscription = treeView.onDidChangeSelection((state) => snapshots.push(state));
      t.after(() => subscription.dispose());
      treeView.selectAll();
      assert.equal(treeView.selectedEntry(), anchor);
      assert.equal(treeView.getSelectionSnapshot().primary.path, anchor.getPath());
      assert.equal(snapshots.length, 1);
      assert.deepEqual(snapshots[0].paths, treeView.selectedPaths());
    });

    it("releases a keyboard anchor on deselection and starts from the first row", async () => {
      treeView = createTree();
      await treeView.roots[0].expand();
      treeView.selectEntry(treeView.visibleRows[2]);
      treeView.deselect();
      assert.equal(treeView.keyboardIndex(), -1);
      treeView.moveDown();
      assert.equal(treeView.selectedEntry(), treeView.roots[0]);
    });

    it("resets the context menu on a plain keyboard move after Shift selection", async () => {
      treeView = createTree();
      await treeView.roots[0].expand();
      treeView.selectEntry(treeView.roots[0]);
      treeView.extendSelection(1);
      assert.equal(treeView.multiSelectEnabled(), true);
      treeView.moveDown();
      assert.equal(treeView.multiSelectEnabled(), false);
      assert.equal(treeView.stickyHeaderList.classList.contains("full-menu"), true);
    });

    it("keeps the active row and published anchor in sync when toggling off another row", async () => {
      treeView = createTree();
      await treeView.roots[0].expand();
      const [, first, second, third] = treeView.visibleRows;
      treeView.selectEntry(first);
      treeView.selectMultipleEntries(second);
      treeView.selectMultipleEntries(third);
      const target = treeView.elementForTreeEntry(first);
      for (const type of ["mousedown", "mouseup"]) {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, metaKey: true }));
      }
      assert.deepEqual(treeView.getSelectedEntries(), [second, third]);
      assert.equal(treeView.selectedEntry(), third);
      assert.equal(treeView.getSelectionSnapshot().primary.path, third.getPath());
      treeView.selectContinuousEntries(second);
      assert.deepEqual(treeView.getSelectedEntries(), [second, third]);
    });

    it("matches the active file once without comparing unrelated file names", async (t) => {
      treeView = createTree();
      await treeView.revealPath(__filename, { show: false, focus: false });
      const target = treeView.selectedEntry();
      const other = [...treeView.treeEntries].find(
        (entry) => entry.kind === "file" && entry !== target,
      );
      assert.ok(other);
      treeView.selectEntry(other);
      const lookup = t.mock.method(treeView, "treeEntryForPath");
      const pathRead = t.mock.method(other, "getPath");
      const alias = t.mock.method(other, "isPathEqual");
      const active = t.mock.method(treeView, "getActivePath", () => __filename);
      treeView.selectActiveFile();
      assert.equal(treeView.selectedEntry(), target);
      assert.equal(lookup.mock.callCount(), 1);
      assert.equal(pathRead.mock.callCount(), 0);
      assert.equal(alias.mock.callCount(), 0);
      active.mock.mockImplementation(() => path.join(__dirname, "missing-file.js"));
      treeView.selectActiveFile();
      assert.ok(treeView.selectedEntry() === target.parent, "nearest directory is selected");
      active.mock.mockImplementation(() => path.resolve(__dirname, "../../../outside.txt"));
      treeView.selectActiveFile();
      assert.equal(treeView.selectedEntry(), null);
      assert.equal(pathRead.mock.callCount(), 0);
      assert.equal(alias.mock.callCount(), 0);
      active.mock.mockImplementation(() => undefined);
      treeView.selectActiveFile();
      assert.equal(treeView.selectedEntry(), null);
      assert.equal(pathRead.mock.callCount(), 0);
      assert.equal(alias.mock.callCount(), 0);
    });

    it("resolves aliases without scanning ordinary siblings on misses and releases removed roots", async (t) => {
      treeView = createTree();
      await treeView.roots[0].expand();
      const folder = path.resolve(__dirname, "../../../linked");
      const real = path.resolve(__dirname, "../../../canonical");
      const directory = { path: folder, entries: new Map(), listingOrder: {} };
      const parent = treeView.registerTreeEntry(
        new TreeEntry(treeView, { item: directory, kind: "directory", projectRoot: true }),
      );
      function add(name, target, symlink = false) {
        const file = {
          name,
          path: path.join(folder, name),
          realPath: path.join(real, target),
          symlink,
          indexInParentDirectory: parent.children.length,
          isPathEqual(candidate) {
            return candidate === this.path || candidate === this.realPath;
          },
        };
        directory.entries.set(name, file);
        const row = treeView.createFileTreeEntry(file, parent);
        parent.children.push(row);
        return row;
      }
      const file = add("file.txt", "file.txt");
      const link = add("shortcut", "other.txt", true);
      const read = t.mock.method(file, "getPath");
      assert.equal(treeView.treeEntryForPath(path.join(real, "missing.txt")), null);
      assert.equal(read.mock.callCount(), 0);
      assert.ok(treeView.treeEntryForPath(file.file.realPath) === file, "canonical parent");
      assert.ok(treeView.treeEntryForPath(link.file.realPath) === link, "file link");
      treeView.unregisterTreeEntry(parent);
      assert.equal(treeView.treeEntryForPath(file.file.realPath), null);
      assert.ok(!treeView.aliasParents.has(parent));
      assert.ok(!treeView.pathCandidates.has(link));
    });

    it("leaves out the section header, which is a label rather than a path", () => {
      treeView = createTree();
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
      });

      treeView.selectEntry(section.root);
      treeView.selectMultipleEntries(section.entries[0]);

      assert.deepEqual(treeView.selectedPaths(), [__filename]);
    });

    it("reconciles a selected batch by model slot without rescanning earlier siblings", async (t) => {
      treeView = createTree();
      await treeView.roots[0].expand();
      const root = treeView.roots[0];
      const files = root.children.filter((child) => child.file);
      assert.ok(files.length > 3);
      const untouched = files.shift();
      const reads = t.mock.method(untouched, "getPath");
      treeView.selectedEntries.clear();
      for (const current of files) {
        const retired = new TreeEntry(treeView, {
          kind: "file",
          parent: root,
          item: { name: current.name, path: current.getPath() },
        });
        treeView.selectedEntries.add(retired);
        treeView.lastFocusedEntry = retired;
      }
      treeView.reconcileSelection(treeView.treeEntries);
      assert.equal(reads.mock.callCount(), 0);
      assert.equal(treeView.selectedEntries.size, files.length);
      assert.ok(files.every((file) => treeView.selectedEntries.has(file)));
      assert.ok(treeView.lastFocusedEntry === files.at(-1), "focus followed the new model");
    });
  });

  describe("copying the selected entry's path", () => {
    beforeEach((t) => {
      t.mock.method(lumine.clipboard, "write", () => {});
    });

    it("copies the path the first time an entry is selected", () => {
      treeView = createTree();
      const root = treeView.roots[0];

      treeView.selectEntry(root);
      treeView.copySelectedEntryPath();

      globalThis.assertCalledWith(lumine.clipboard.write, root.getPath());
    });

    it("copies every selected path, one per line and in row order", async () => {
      treeView = createTree();
      await treeView.revealPath(__filename);
      const file = treeView.selectedEntry();
      const root = treeView.roots[0];

      treeView.selectEntry(root);
      treeView.selectMultipleEntries(file);
      treeView.copySelectedEntryPath();

      globalThis.assertCalledWith(lumine.clipboard.write, `${root.getPath()}\n${__filename}`);
    });

    it("leaves out the rows a relative path cannot be made of", async () => {
      treeView = createTree();
      await treeView.revealPath(__filename);
      const file = treeView.selectedEntry();

      // The project folder relativizes to nothing, so the line it would
      // contribute is empty — it drops out rather than copying a blank line.
      treeView.selectEntry(treeView.roots[0]);
      treeView.selectMultipleEntries(file);
      treeView.copySelectedEntryPath(true);

      globalThis.assertCalledWith(
        lumine.clipboard.write,
        path.relative(path.resolve(__dirname, "../.."), __filename),
      );
    });

    it("copies a path on screen twice only once", async () => {
      treeView = createTree();
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
      });
      await treeView.revealPath(__filename);
      const projectRow = treeView.selectedEntry();

      // A pinned row and the project row stand for the same file, and the
      // header for no file at all.
      treeView.selectEntry(section.root);
      treeView.selectMultipleEntries(section.entries[0]);
      treeView.selectMultipleEntries(projectRow);
      treeView.copySelectedEntryPath();

      globalThis.assertCalledWith(lumine.clipboard.write, __filename);
    });

    it("copies a path relative to the project folder holding it", async () => {
      treeView = createTree();
      await treeView.revealPath(__filename);

      treeView.copySelectedEntryPath(true);

      globalThis.assertCalledWith(
        lumine.clipboard.write,
        path.relative(path.resolve(__dirname, "../.."), __filename),
      );
    });

    it("leaves the clipboard alone for a project folder, which relativizes to nothing", () => {
      treeView = createTree();

      treeView.selectEntry(treeView.roots[0]);
      treeView.copySelectedEntryPath(true);

      assert.equal(lumine.clipboard.write.mock.callCount(), 0);
    });

    it("leaves the clipboard alone for a section header, which owns no path", () => {
      treeView = createTree();
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
      });

      treeView.selectEntry(section.root);
      treeView.copySelectedEntryPath();

      assert.equal(lumine.clipboard.write.mock.callCount(), 0);
    });
  });

  describe("expanding the selected entry", () => {
    beforeEach((t) => {
      const openResult = Promise.resolve();
      t.mock.method(lumine.workspace, "open", () => openResult);
    });

    it("leaves a selected file closed", async () => {
      treeView = createTree();
      await treeView.revealPath(__filename);
      const selectedFile = treeView.selectedEntry();

      lumine.commands.dispatch(treeView.element, "tree-view:expand-item");

      assert.equal(treeView.selectedEntry(), selectedFile);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("still delegates a selected directory to its expand behavior", (t) => {
      treeView = createTree();
      const root = treeView.roots[0];
      treeView.selectEntry(root);
      t.mock.method(treeView, "expandDirectory");

      lumine.commands.dispatch(treeView.element, "tree-view:expand-item");

      assert.notEqual(treeView.expandDirectory.mock.callCount(), 0);
    });
  });

  describe("the context menu of a project folder", () => {
    let pack, disposable;

    const openMenu = () => {
      const packagePath = path.resolve(__dirname, "../..");
      pack = lumine.packages.loadPackage(packagePath);
      assert.equal(pack.path, packagePath);
      const [, menu] = pack.menus.find(([menuPath]) => menuPath.endsWith("main.jsonc"));
      disposable = lumine.contextMenu.add(menu["context-menu"]);

      treeView = createTree();
      lumine.workspace.getLeftDock().getActivePane().getElement().appendChild(treeView.element);
      globalThis.attachToDOM(lumine.workspace.getElement());
      return treeView.elementForTreeEntry(treeView.roots[0]).querySelector(":scope > .header");
    };

    const labels = (element) =>
      lumine.contextMenu
        .templateForElement(element)
        .filter((item) => item.visible !== false)
        .map((item) => item.label);

    afterEach(async () => {
      disposable?.dispose();
      if (pack) await lumine.packages.unloadPackage(pack.name);
      disposable = pack = null;
    });

    it("claims the project-relative path item so the whole-tree menu cannot offer it", () => {
      const rootHeader = openMenu();

      assert.ok(labels(rootHeader).includes("Copy Full Path"));
      assert.ok(!labels(rootHeader).includes("Copy Project Path"));
      assert.ok(labels(treeView.list).includes("Copy Project Path"));
    });

    // Project management stays together after file operations and path copying.
    it("keeps the items that act on the project in one run", () => {
      const rootHeader = openMenu();
      const shown = labels(rootHeader);
      const at = (label) => shown.indexOf(label);

      const project = [
        "Add Project Folder…",
        "Remove Project Folder",
        "Collapse All Project Folders",
      ];
      for (const label of project) assert.ok(at(label) > -1);
      assert.deepEqual(
        project.map(at),
        project.map((_, i) => at(project[0]) + i),
      );

      assert.ok(!shown.includes("Open in New Window"));
      assert.ok(!shown.includes("Open in Detached Window"));
      assert.ok(!shown.includes("Open in This Window"));
      assert.ok(at("Add Project Folder…") > at("Paste"));
      assert.ok(at("Copy Full Path") < at("Add Project Folder…"));
    });

    it("keeps path items before project actions without old window actions", () => {
      openMenu();
      const shown = labels(treeView.list);
      const at = (label) => shown.indexOf(label);

      assert.ok(!shown.includes("Open in New Window"));
      assert.ok(!shown.includes("Open in Detached Window"));
      assert.ok(!shown.includes("Open in This Window"));
      assert.ok(at("Add Project Folder…") > at("Paste"));
      assert.ok(at("Copy Full Path") < at("Add Project Folder…"));
      assert.equal(at("Copy Project Path"), at("Copy Full Path") + 1);
    });

    // The same four rows core writes flat in the pane menu, spelled the same
    // way. Core's block is scoped away from dock panes so it never reaches the
    // tree, which means there is nothing here to collide with and no reason to
    // hide them behind a submenu the user would have to hunt for.
    it("writes core's flat split rows, on files only", async () => {
      openMenu();
      await treeView.revealPath(__filename);
      treeView.showFullMenu();
      const splits = (element) =>
        lumine.contextMenu
          .templateForElement(element)
          .filter((item) => item.label?.startsWith("Split"));

      const fileRow = treeView.elementForTreeEntry(treeView.selectedEntry());
      const fileLabels = labels(fileRow);
      assert.ok(!fileLabels.includes("Open in New Window"));
      assert.ok(!fileLabels.includes("Open in Detached Window"));
      assert.ok(!fileLabels.includes("Open in This Window"));
      assert.ok(
        !labels(treeView.elementForTreeEntry(treeView.roots[0])).includes(
          "Open in Detached Window",
        ),
      );
      assert.deepEqual(
        splits(fileRow).map((item) => item.label),
        ["Split Up", "Split Down", "Split Left", "Split Right"],
      );
      assert.equal(
        splits(fileRow).every((item) => item.submenu == null),
        true,
      );

      // A folder cannot be opened into a pane, so it is offered nothing.
      assert.deepEqual(splits(treeView.elementForTreeEntry(treeView.roots[0])), []);
    });

    // The commands read the whole selection, so the menu that only appears
    // for a whole selection has to offer them.
    it("offers both path items to a multiple selection", () => {
      openMenu();
      treeView.showMultiSelectMenu();
      const shown = labels(treeView.list);

      assert.ok(shown.includes("Copy Full Path"));
      assert.equal(shown.indexOf("Copy Project Path"), shown.indexOf("Copy Full Path") + 1);
      // Still the multi-select menu, not the single-entry one.
      assert.ok(!shown.includes("Rename"));
    });
  });

  describe("the context menu marker for a virtual selection", () => {
    it("marks the list only while every selected row is virtual", () => {
      treeView = createTree();
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
      });

      treeView.selectEntry(section.entries[0]);
      treeView.showFullMenu();
      assert.ok(treeView.list.classList.contains("special-select"));

      treeView.selectEntry(treeView.roots[0]);
      treeView.showFullMenu();
      assert.ok(!treeView.list.classList.contains("special-select"));
    });
  });
});

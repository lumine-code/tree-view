const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const useProjectTree = require("./helpers/project-tree");

describe("TreeView construction", () => {
  const createTree = useProjectTree();
  let treeView;

  it("keeps registered root sections before mounted project rows", (t) => {
    treeView = createTree();
    const rebuildVisibleRows = t.mock.method(treeView, "rebuildVisibleRows");
    const section = treeView.addSpecialRoot({
      name: "Recent",
      className: "recent",
      entryClassName: "recent-entry",
      iconClass: "icon-history",
      getEntries: () => [__filename],
    });

    assert.equal(rebuildVisibleRows.mock.callCount(), 1);
    assert.equal(treeView.list.firstElementChild, section.element);
    assert.equal(
      section.element.nextElementSibling,
      treeView.elementForTreeEntry(treeView.roots[0]),
    );
    assert.equal(
      treeView.elementForTreeEntry(section.root).querySelectorAll(".tree-view-indent-guide").length,
      0,
    );
    assert.equal(
      treeView.elementForTreeEntry(section.entries[0]).querySelectorAll(".tree-view-indent-guide")
        .length,
      1,
    );
  });

  it("refreshes all registered sections before rebuilding the rows once", (t) => {
    treeView = createTree();
    const sections = ["Recent", "Favourites"].map((name) =>
      treeView.addSpecialRoot({
        name,
        className: name.toLowerCase(),
        getEntries: () => [__filename],
      }),
    );
    const updates = sections.map((section) => t.mock.method(section, "refreshEntries"));
    const render = t.mock.method(treeView, "rebuildVisibleRows");
    treeView.refreshSpecialRoots();
    for (const update of updates) assert.equal(update.mock.callCount(), 1);
    assert.equal(render.mock.callCount(), 1);
    for (const section of sections) {
      const entry = section.entries[0];
      assert.equal(treeView.elementForTreeEntry(entry).parentElement, section.element);
    }
  });

  describe("when a root section stops showing its entries", () => {
    function sectionWithSelectedEntry() {
      treeView = createTree();
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
      });
      treeView.selectEntry(section.entries[0]);
      assert.deepEqual(treeView.getSelectedEntries(), [section.entries[0]]);
      return section;
    }

    // A closed section keeps its entries registered, so nothing drops them out
    // of the selection on its own — the selection would stay on a row that is
    // no longer rendered, and every command reading it would act on that row.
    it("hands the selection to the section root when it collapses", () => {
      const section = sectionWithSelectedEntry();

      section.collapse();

      assert.equal(treeView.selectedEntries.has(section.entries[0]), false);
      assert.deepEqual(treeView.getSelectedEntries(), [section.root]);
      assert.equal(treeView.lastFocusedEntry, section.root);
    });

    it("falls back to a project row when the section itself is hidden", () => {
      const section = sectionWithSelectedEntry();

      section.toggleVisible();

      assert.equal(treeView.selectedEntries.has(section.entries[0]), false);
      assert.deepEqual(treeView.getSelectedEntries(), [treeView.roots[0]]);
    });

    it("leaves a selection outside the section alone", () => {
      const section = sectionWithSelectedEntry();
      treeView.selectEntry(treeView.roots[0]);

      section.collapse();

      assert.deepEqual(treeView.getSelectedEntries(), [treeView.roots[0]]);
    });
  });

  describe("a folder pinned in a root section", () => {
    const specDirectory = __dirname;
    let entries, config;

    function register(overrides = {}) {
      treeView = createTree();
      entries = [specDirectory];
      config = {
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => entries,
        ...overrides,
      };
      return treeView.addSpecialRoot(config);
    }

    it("is backed by a real directory, so it expands like a project folder", async () => {
      const section = register();
      const pinned = section.entries[0];

      assert.equal(pinned.kind, "directory");
      assert.equal(pinned.special, true);
      assert.equal(pinned.section, section);

      await pinned.expand();

      assert.equal(pinned.isExpanded, true);
      assert.ok(pinned.children.length > 0);
      const child = pinned.children.find((entry) => entry.name === path.basename(__filename));
      assert.notEqual(child, undefined);
      // Only the pinned row is virtual — everything under it is an ordinary
      // entry that renames and deletes like any other.
      assert.equal(child.special, false);
      assert.equal(child.section, section);
      assert.equal(child.entryClassName, "recent-entry");
    });

    it("leaves the project copy of a pinned path as the one to reveal", async () => {
      const section = register();
      await section.entries[0].expand();

      const found = treeView.treeEntryForPath(specDirectory);

      assert.notEqual(found, section.entries[0]);
      assert.equal(found.section, null);
    });

    it("renders the rows it reveals inside the section's own list", async () => {
      const section = register();
      await section.entries[0].expand();
      treeView.rebuildVisibleRows();

      const child = section.entries[0].children[0];
      assert.equal(treeView.elementForTreeEntry(child).parentElement, section.element);
    });

    it("stays open across a refresh that leaves its path alone", async () => {
      const section = register();
      const pinned = section.entries[0];
      await pinned.expand();

      entries = [specDirectory, __filename];
      section.refresh();

      assert.equal(section.entries[0], pinned);
      assert.equal(pinned.isExpanded, true);
      assert.equal(section.entries[1].kind, "file");
    });

    it("reopens at the same folders after the section is rebuilt", async () => {
      const expansionStates = new Map();
      treeView = createTree();
      entries = [specDirectory];
      config = {
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => entries,
      };
      const section = treeView.addSpecialRoot(config, expansionStates);
      await section.entries[0].expand();
      treeView.removeSpecialRoot(section);

      const rebuilt = treeView.addSpecialRoot(config, expansionStates);

      assert.equal(rebuilt.entries[0].item.expansionState.isExpanded, true);
    });

    it("drops a path that is gone and re-reads one whose kind changed", () => {
      const section = register();
      const first = section.entries[0];

      entries = [path.join(specDirectory, "does-not-exist")];
      section.refresh();

      assert.equal(section.entries.length, 1);
      assert.notEqual(section.entries[0], first);
      assert.equal(section.entries[0].kind, "file");
      assert.equal(section.entries[0].exists, false);
      assert.equal(treeView.treeEntries.has(first), false);
    });

    it("retires the missing placeholder only once when a pinned file appears", (t) => {
      const file = path.join(globalThis.createTempDirectory("tree-view-pinned-"), "appeared.js");
      const section = register({ getEntries: () => [file] });
      const placeholder = section.entries[0];
      assert.equal(placeholder.exists, false);
      treeView.selectEntry(placeholder);
      const snapshots = [];
      const listener = treeView.onDidChangeSelection((snapshot) => snapshots.push(snapshot.paths));
      t.after(() => listener.dispose());
      const destroy = t.mock.method(placeholder.item, "destroy");
      fs.writeFileSync(file, "created");
      section.refresh();
      assert.equal(destroy.mock.callCount(), 1);
      assert.notEqual(section.entries[0], placeholder);
      assert.equal(section.entries[0].exists, true);
      assert.equal(treeView.treeEntries.has(placeholder), false);
      assert.equal(treeView.selectedEntry(), section.entries[0]);
      assert.deepEqual(snapshots, []);
    });
  });
});

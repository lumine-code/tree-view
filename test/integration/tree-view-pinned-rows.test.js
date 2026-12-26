const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const useProjectTree = require("./helpers/project-tree");

describe("TreeView construction", () => {
  const createTree = useProjectTree();

  describe("removing a selection that includes pinned rows", () => {
    let previousConfirmDelete, previousCloseDeletedFileTabs;

    beforeEach(() => {
      previousConfirmDelete = lumine.config.get("tree-view.confirmDelete");
      previousCloseDeletedFileTabs = lumine.config.get("core.closeDeletedFileTabs");
      lumine.config.set("tree-view.confirmDelete", true);
    });

    afterEach(async () => {
      lumine.config.set("tree-view.confirmDelete", previousConfirmDelete);
      lumine.config.set("core.closeDeletedFileTabs", previousCloseDeletedFileTabs);
    });

    function selectFiles(t, paths) {
      const treeView = createTree();
      const entries = paths.map((file) => ({
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => file,
      }));
      t.mock.method(treeView, "hasFocus", () => true);
      t.mock.method(treeView, "selectedPaths", () => paths);
      t.mock.method(treeView, "getSelectedEntries", () => entries);
      return treeView;
    }

    function prepareTrash(t, file) {
      const treeView = selectFiles(t, [file]);
      t.mock.method(treeView, "updateRoots", () => {});
      t.mock.method(lumine.window, "confirm", async () => 0);
      t.mock.method(lumine.shell, "trashItem", async () => {});
      return treeView;
    }

    it("trashes an ordinary entry through the shell service", async (t) => {
      const treeView = prepareTrash(t, __filename);
      await treeView.removeSelectedEntries();
      assert.notEqual(lumine.window.confirm.mock.callCount(), 0);
      assert.deepEqual(globalThis.callArgs(lumine.shell.trashItem), [[__filename]]);
    });

    it("leaves editor closing to the workspace file-state observer", async (t) => {
      lumine.config.set("core.closeDeletedFileTabs", true);
      const editor = await lumine.workspace.open(__filename);
      await prepareTrash(t, __filename).removeSelectedEntries();
      assert.equal(editor.isDestroyed(), false);
    });

    for (const [title, count] of [
      ["lists up to five selected paths in the trash confirmation", 5],
      ["shows only the item count above the trash confirmation path limit", 6],
    ]) {
      it(title, async (t) => {
        const paths = Array.from({ length: count }, (_, index) =>
          path.join(__dirname, "../../spec", "selected-" + index),
        );
        const treeView = selectFiles(t, paths);
        const confirm = t.mock.method(lumine.window, "confirm", async () => 1);
        await treeView.removeSelectedEntries();
        const prompt =
          count === 5
            ? {
                message: "Are you sure you want to delete the selected items?",
                detail: "You are deleting:\n" + paths.join("\n"),
              }
            : { message: "Are you sure you want to delete 6 items?" };
        assert.deepEqual(globalThis.callArgs(confirm), [
          [{ ...prompt, buttons: ["Move to Trash", "Cancel"] }],
        ]);
      });
    }

    it("skips the trash confirmation when configured", async (t) => {
      const temporaryPath = fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-confirm-delete-"));
      const selectedPath = path.join(temporaryPath, "selected.txt");
      try {
        // The selected file belongs to this spec, independent of the loaded test program.
        fs.writeFileSync(selectedPath, "selected");
        lumine.config.set("tree-view.confirmDelete", false);
        const treeView = prepareTrash(t, selectedPath);

        await treeView.removeSelectedEntries();

        assert.equal(lumine.window.confirm.mock.callCount(), 0);
        globalThis.assertCalledWith(lumine.shell.trashItem, selectedPath);
      } finally {
        fs.rmSync(temporaryPath, { recursive: true, force: true });
      }
    });

    it("does not trash a replacement that appears while delete is being prepared", async (t) => {
      lumine.config.set("tree-view.confirmDelete", false);
      const temporaryPath = fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-delete-"));
      const selectedPath = path.join(temporaryPath, "selected");
      fs.writeFileSync(selectedPath, "original");
      const treeView = createTree();
      const entry = {
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => selectedPath,
      };
      t.mock.method(treeView, "hasFocus", () => true);
      const selectedPathsResult6 = [selectedPath];
      t.mock.method(treeView, "selectedPaths", () => selectedPathsResult6);
      const getSelectedEntriesResult6 = [entry];
      t.mock.method(treeView, "getSelectedEntries", () => getSelectedEntriesResult6);
      const trashItemResult4 = Promise.resolve();
      t.mock.method(lumine.shell, "trashItem", () => trashItemResult4);
      treeView.fileOperationEvents = {
        will: t.mock.fn(() => {
          fs.rmSync(selectedPath);
          fs.mkdirSync(selectedPath);
          return true;
        }),
        did: t.mock.fn(),
      };

      await treeView.removeSelectedEntries();

      assert.equal(lumine.shell.trashItem.mock.callCount(), 0);
      assert.equal(fs.statSync(selectedPath).isDirectory(), true);
      assert.equal(treeView.fileOperationEvents.did.mock.callCount(), 0);
      fs.rmSync(temporaryPath, { recursive: true, force: true });
    });

    it("reports successful deletions once after every selected path settles", async (t) => {
      lumine.config.set("tree-view.confirmDelete", false);
      const temporaryPath = fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-delete-"));
      const paths = ["deleted.txt", "failed.txt"].map((name) => {
        const filePath = path.join(temporaryPath, name);
        fs.writeFileSync(filePath, name);
        return filePath;
      });
      const treeView = createTree();
      const entries = paths.map((selectedPath) => ({
        special: false,
        specialRoot: false,
        parent: null,
        getPath: () => selectedPath,
      }));
      t.mock.method(treeView, "hasFocus", () => true);
      const selectedPathsResult7 = paths;
      t.mock.method(treeView, "selectedPaths", () => selectedPathsResult7);
      const getSelectedEntriesResult7 = entries;
      t.mock.method(treeView, "getSelectedEntries", () => getSelectedEntriesResult7);
      t.mock.method(lumine.shell, "trashItem", (selectedPath) =>
        selectedPath === paths[0] ? Promise.resolve() : Promise.reject(new Error("failed")),
      );
      treeView.fileOperationEvents = {
        will: t.mock.fn(async () => true),
        did: t.mock.fn(async () => {}),
      };

      await treeView.removeSelectedEntries();

      assert.equal(treeView.fileOperationEvents.did.mock.callCount(), 1);
      globalThis.assertCalledWith(treeView.fileOperationEvents.did, "didDelete", {
        paths: [paths[0]],
        entries: [{ path: paths[0], isDirectory: false }],
      });
      fs.rmSync(temporaryPath, { recursive: true, force: true });
    });

    it("retains each path and cause when synchronous and asynchronous trash operations fail", async (t) => {
      lumine.config.set("tree-view.confirmDelete", false);
      const temporaryPath = fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-trash-errors-"));
      try {
        const paths = ["[a] locked.txt", "[b] full.txt"].map((name) => {
          const filePath = path.join(temporaryPath, name);
          fs.writeFileSync(filePath, name);
          return filePath;
        });
        const errors = [
          new Error(`EACCES: cannot move '${paths[0]}'`),
          new Error(`ENOSPC: no space left on device for '${paths[1]}'`),
        ];
        const treeView = createTree();
        const entries = paths.map((selectedPath) => ({
          special: false,
          specialRoot: false,
          parent: null,
          getPath: () => selectedPath,
        }));
        t.mock.method(treeView, "hasFocus", () => true);
        const selectedPathsResult8 = paths;
        t.mock.method(treeView, "selectedPaths", () => selectedPathsResult8);
        const getSelectedEntriesResult8 = entries;
        t.mock.method(treeView, "getSelectedEntries", () => getSelectedEntriesResult8);
        t.mock.method(treeView.emitter, "emit");
        t.mock.method(lumine.notifications, "addError", () => {});
        t.mock.method(lumine.shell, "trashItem", (selectedPath) => {
          if (selectedPath === paths[0]) throw errors[0];
          return Promise.reject(errors[1]);
        });

        await treeView.removeSelectedEntries();

        assert.deepEqual(globalThis.callArgs(lumine.notifications.addError), [
          [
            "Failed to move 2 entries to Trash",
            {
              description: treeView.formatTrashEnabledMessage(),
              detailCollapsed: true,
              detail: `Path: ${paths[0]}\n${errors[0].message}\n\nPath: ${paths[1]}\n${errors[1].message}`,
              dismissable: true,
            },
          ],
        ]);
        for (const selectedPath of paths) {
          globalThis.assertCalledWith(treeView.emitter.emit, "delete-entry-failed", {
            pathToDelete: selectedPath,
          });
          assert.equal(fs.existsSync(selectedPath), true);
        }
      } finally {
        fs.rmSync(temporaryPath, { recursive: true, force: true });
      }
    });

    it("hands the pinned paths to the section instead of deleting them", async (t) => {
      const onRemove = t.mock.fn();
      const treeView = createTree();
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
        onRemove,
      });
      t.mock.method(treeView, "hasFocus", () => true);
      t.mock.method(lumine.window, "confirm", () => {});
      treeView.selectEntry(section.entries[0]);

      await treeView.removeSelectedEntries();

      globalThis.assertCalledWith(onRemove, [__filename]);
      // The path itself is never handed to the delete machinery.
      assert.equal(lumine.window.confirm.mock.callCount(), 0);
    });

    it("does nothing for the section header, which is not a path", async (t) => {
      const onRemove = t.mock.fn();
      const treeView = createTree();
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
        onRemove,
      });
      t.mock.method(treeView, "hasFocus", () => true);
      t.mock.method(lumine.window, "confirm", () => {});
      treeView.selectEntry(section.root);

      await treeView.removeSelectedEntries();

      assert.equal(onRemove.mock.callCount(), 0);
      assert.equal(lumine.window.confirm.mock.callCount(), 0);
    });
  });

  describe("dropping onto a root section", () => {
    it("hands the dropped paths to the section that owns the header", async (t) => {
      const onDrop = t.mock.fn();
      const treeView = createTree();
      const section = treeView.addSpecialRoot({
        name: "Recent",
        className: "recent",
        entryClassName: "recent-entry",
        iconClass: "icon-history",
        getEntries: () => [__filename],
        onDrop,
      });
      treeView.rebuildVisibleRows();
      const header = treeView.elementForTreeEntry(section.root);
      const data = {};
      const dataTransfer = {
        get items() {
          return Object.keys(data).map((type) => ({ kind: "string", type }));
        },
        setData(type, value) {
          data[type] = `${value}`;
        },
        getData(type) {
          return data[type] ?? "";
        },
        clearData(type) {
          delete data[type];
        },
      };
      lumine.workspaceDrops.write(dataTransfer, {
        kind: "tree-entries",
        effect: "copyMove",
        allowedLocations: ["center"],
        source: { windowId: lumine.window.getId() },
        items: [{ type: "file", path: "/dropped.js" }],
      });
      dataTransfer.setData("initialPaths", JSON.stringify(["/dropped.js"]));
      const event = {
        target: header,
        preventDefault() {},
        stopPropagation() {},
        dataTransfer,
      };

      await treeView.onDrop(event);

      globalThis.assertCalledWith(onDrop, ["/dropped.js"]);
    });
  });
});

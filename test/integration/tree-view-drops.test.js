const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { webUtils } = require("electron");
const { AnimationFrame } = require("lumine");
const TreeView = require("../../lib/tree-view");

describe("TreeView OS file drops", () => {
  let originalProjectPaths, temporaryPath, projectPath, folderPath, filePath, treeView;
  let nativePaths;

  beforeEach((t) => {
    originalProjectPaths = lumine.project.getPaths();
    temporaryPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-os-drop-")));
    projectPath = path.join(temporaryPath, "project");
    folderPath = path.join(temporaryPath, "incoming-folder");
    filePath = path.join(temporaryPath, "incoming.txt");
    fs.mkdirSync(projectPath);
    fs.mkdirSync(folderPath);
    fs.writeFileSync(filePath, "incoming\n");
    fs.writeFileSync(path.join(projectPath, "existing.txt"), "existing\n");
    lumine.project.setPaths([projectPath]);
    nativePaths = new Map();
    t.mock.method(webUtils, "getPathForFile", (file) => nativePaths.get(file) || "");
  });

  afterEach(async () => {
    await treeView?.destroy();
    treeView = null;
    lumine.project.setPaths(originalProjectPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(temporaryPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function transferFor(paths) {
    const files = paths.map((entryPath) => {
      const file = {};
      nativePaths.set(file, entryPath);
      return file;
    });
    return {
      types: ["Files"],
      files,
      items: paths.map((entryPath) => ({
        kind: "file",
        webkitGetAsEntry: () => ({
          isDirectory: fs.statSync(entryPath).isDirectory(),
          isFile: fs.statSync(entryPath).isFile(),
        }),
      })),
      getData: () => "",
      effectAllowed: "all",
      dropEffect: "none",
    };
  }

  function dispatchDrag(t, type, target, dataTransfer) {
    const event = new CustomEvent(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    t.mock.method(event, "stopPropagation");
    target.dispatchEvent(event);
    return event;
  }

  async function showTree(t) {
    globalThis.attachToDOM(lumine.workspace.getElement());
    treeView = new TreeView({});
    await treeView.show();
    t.mock.method(treeView, "pastePaths", async () => {});
    t.mock.method(treeView, "onDrop");
  }

  for (const surface of [
    "empty tree",
    "blank tree",
    "directory row",
    "file row",
    "sticky header",
    "special header",
  ]) {
    it(`adds an OS folder as a project root when dropped on the ${surface}`, async (t) => {
      if (surface === "empty tree") lumine.project.setPaths([]);
      await showTree(t);
      let target = treeView.scroller;
      let sectionDrop;
      if (surface === "directory row") {
        target = treeView.elementForTreeEntry(treeView.roots[0]).querySelector(".name");
      } else if (surface === "file row") {
        await treeView.revealPath(path.join(projectPath, "existing.txt"));
        target = treeView.elementForTreeEntry(treeView.selectedEntry()).querySelector(".name");
      } else if (surface === "sticky header") {
        treeView.renderStickyHeaderEntries([treeView.roots[0]]);
        target = treeView.stickyHeaderList.querySelector(".name");
      } else if (surface === "special header") {
        sectionDrop = t.mock.fn();
        const section = treeView.addSpecialRoot({
          name: "Recent",
          className: "recent",
          entryClassName: "recent-entry",
          getEntries: () => [path.join(projectPath, "existing.txt")],
          onDrop: sectionDrop,
        });
        treeView.rebuildVisibleRows();
        target = treeView.elementForTreeEntry(section.root).querySelector(".name");
      }
      const dataTransfer = transferFor([folderPath]);
      const files = dataTransfer.files;
      // FileList is protected before drop; available entry types guide its preview.
      dataTransfer.files = [];
      const over = dispatchDrag(t, "dragover", target, dataTransfer);

      assert.equal(over.defaultPrevented, true);
      assert.notEqual(over.stopPropagation.mock.callCount(), 0);
      assert.equal(dataTransfer.dropEffect, "copy");
      dataTransfer.files = files;
      const drop = dispatchDrag(t, "drop", target, dataTransfer);
      dataTransfer.files = [];
      assert.notEqual(treeView.onDrop.mock.callCount(), 0);
      await treeView.onDrop.mock.calls.at(-1).result;

      assert.equal(drop.defaultPrevented, true);
      assert.notEqual(drop.stopPropagation.mock.callCount(), 0);
      assert.deepEqual(
        lumine.project.getPaths(),
        surface === "empty tree" ? [folderPath] : [projectPath, folderPath],
      );
      assert.equal(treeView.pastePaths.mock.callCount(), 0);
      if (sectionDrop) assert.equal(sectionDrop.mock.callCount(), 0);
      assert.equal(fs.existsSync(folderPath), true);
      assert.equal(fs.existsSync(path.join(projectPath, "incoming-folder")), false);
    });
  }

  it("accepts Files-only protected metadata over blank tree space", async (t) => {
    await showTree(t);
    const dataTransfer = transferFor([folderPath]);
    const files = dataTransfer.files;
    dataTransfer.files = [];
    dataTransfer.items = [];

    const over = dispatchDrag(t, "dragover", treeView.scroller, dataTransfer);

    assert.equal(over.defaultPrevented, true);
    assert.notEqual(over.stopPropagation.mock.callCount(), 0);
    assert.equal(dataTransfer.dropEffect, "copy");
    dataTransfer.files = files;
    dispatchDrag(t, "drop", treeView.scroller, dataTransfer);
    dataTransfer.files = [];
    assert.notEqual(treeView.onDrop.mock.callCount(), 0);
    await treeView.onDrop.mock.calls.at(-1).result;
    assert.deepEqual(lumine.project.getPaths(), [projectPath, folderPath]);
    assert.equal(treeView.pastePaths.mock.callCount(), 0);
  });

  it("ignores unresolved paths and ordinary files dropped on blank tree space", async (t) => {
    await showTree(t);
    const dataTransfer = transferFor([filePath]);
    dataTransfer.files.push({});
    t.mock.method(lumine.project, "addPaths");

    dispatchDrag(t, "drop", treeView.scroller, dataTransfer);
    assert.notEqual(treeView.onDrop.mock.callCount(), 0);
    await treeView.onDrop.mock.calls.at(-1).result;

    assert.equal(lumine.project.addPaths.mock.callCount(), 0);
    assert.deepEqual(lumine.project.getPaths(), [projectPath]);
    assert.equal(treeView.pastePaths.mock.callCount(), 0);
  });

  it("keeps both files from a native drop under distinct names", async (t) => {
    const second = path.join(folderPath, "incoming.txt");
    fs.writeFileSync(second, "second");
    await showTree(t);
    treeView.pastePaths.mock.restore();
    const confirm = t.mock.method(lumine.window, "confirm", async () => 0);
    const target = treeView.elementForTreeEntry(treeView.roots[0]);
    dispatchDrag(t, "drop", target, transferFor([filePath, second]));
    await treeView.onDrop.mock.calls.at(-1).result;

    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(fs.readFileSync(path.join(projectPath, "incoming.txt"), "utf8"), "incoming\n");
    assert.equal(fs.readFileSync(path.join(projectPath, "incoming (2).txt"), "utf8"), "second");
    assert.equal(fs.existsSync(filePath), false);
    assert.equal(fs.existsSync(second), false);
  });

  it("adds all directories from a mixed native drop in one project change and pastes the file", async (t) => {
    const secondFolderPath = path.join(temporaryPath, "another-folder");
    fs.mkdirSync(secondFolderPath);
    await showTree(t);
    const dataTransfer = transferFor([folderPath, filePath, secondFolderPath]);
    const target = treeView.elementForTreeEntry(treeView.roots[0]);
    const didChangePaths = t.mock.fn();
    const subscription = lumine.project.onDidChangePaths(didChangePaths);

    try {
      dispatchDrag(t, "drop", target, dataTransfer);
      dataTransfer.files = [];
      assert.notEqual(treeView.onDrop.mock.callCount(), 0);
      await treeView.onDrop.mock.calls.at(-1).result;
    } finally {
      subscription.dispose();
    }

    const expectedPaths = [projectPath, folderPath, secondFolderPath];
    assert.deepEqual(lumine.project.getPaths(), expectedPaths);
    assert.deepEqual(globalThis.callArgs(didChangePaths), [[expectedPaths]]);
    globalThis.assertCalledWith(treeView.pastePaths, [filePath], "cut", projectPath);
  });

  for (const contents of ["files", "files and folders"]) {
    it(`shows move or copy consistently with the native modifier for ${contents} on a directory`, async (t) => {
      await showTree(t);
      const dataTransfer = transferFor(contents === "files" ? [filePath] : [filePath, folderPath]);
      const target = treeView.elementForTreeEntry(treeView.roots[0]);
      dataTransfer.files = [];

      for (const copy of [false, true]) {
        const event = new CustomEvent("dragover", { bubbles: true, cancelable: true });
        Object.defineProperties(event, {
          dataTransfer: { value: dataTransfer },
          ctrlKey: { value: process.platform !== "darwin" && copy },
          altKey: { value: process.platform === "darwin" && copy },
        });
        t.mock.method(event, "stopPropagation");
        target.dispatchEvent(event);

        assert.equal(event.defaultPrevented, true);
        assert.notEqual(event.stopPropagation.mock.callCount(), 0);
        assert.equal(dataTransfer.dropEffect, copy ? "copy" : "move");
      }
    });
  }
});

describe("TreeView native copy-drag modifiers", () => {
  for (const source of ["tree", "os"]) {
    for (const platform of ["win32", "linux", "darwin"]) {
      it(`uses the native copy modifier for ${source} drops on ${platform}`, async (t) => {
        const destination = path.resolve(__dirname, "../../spec", "destination");
        const sourcePath = __filename;
        const entryElement = document.createElement("li");
        entryElement.className = "entry directory";
        const treeView = {
          setDropTargetRow: TreeView.prototype.setDropTargetRow,
          rootDragAndDrop: { isDragging: () => false },
          isLumineTreeViewEvent: () => true,
          treeEntryForElement: () => ({ getPath: () => destination }),
          treeEntryForPath: () => null,
          pastePaths: t.mock.fn(async () => {}),
        };
        if (source === "os") t.mock.method(webUtils, "getPathForFile", () => sourcePath);
        const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
        Object.defineProperty(process, "platform", { ...descriptor, value: platform });
        try {
          for (let modifiers = 0; modifiers < 8; modifiers++) {
            const event = {
              target: entryElement,
              ctrlKey: Boolean(modifiers & 1),
              metaKey: Boolean(modifiers & 2),
              altKey: Boolean(modifiers & 4),
              dataTransfer: {
                getData: () => (source === "tree" ? JSON.stringify([sourcePath]) : ""),
                files: source === "os" ? [{}] : [],
              },
              preventDefault() {},
              stopPropagation() {},
            };
            await TreeView.prototype.onDrop.call(treeView, event);
            const copied = platform === "darwin" ? event.altKey : event.ctrlKey;
            assert.deepEqual(treeView.pastePaths.mock.calls.at(-1).arguments, [
              [sourcePath],
              copied ? "copy" : "cut",
              destination,
            ]);
          }
        } finally {
          Object.defineProperty(process, "platform", descriptor);
        }
      });
    }
  }
});

describe("TreeView workspace file drags", () => {
  function dragEntries(t, entries) {
    const rows = new Map();
    const container = document.createElement("ol");
    for (const entry of entries) {
      const row = document.createElement("li");
      row.classList.add("entry", entry.kind);
      row.textContent = path.basename(entry.getPath());
      rows.set(entry, row);
      container.appendChild(row);
    }
    globalThis.attachToDOM(container);

    const data = {};
    const dataTransfer = {
      effectAllowed: "uninitialized",
      setData(key, value) {
        data[key] = `${value}`;
      },
      getData(key) {
        return data[key] ?? "";
      },
      setDragImage: t.mock.fn(),
    };
    const selectedEntries = new Set(entries);
    const treeView = {
      dragImageFrame: new AnimationFrame(),
      setDropTargetRow: TreeView.prototype.setDropTargetRow,
      rootDragAndDrop: { canDragStart: () => false },
      treeEntryForElement: () => entries[0],
      getSelectedEntries: () => entries,
      selectedEntries,
      elementForTreeEntry: (entry) => rows.get(entry),
    };
    const event = {
      target: rows.get(entries[0]),
      dataTransfer,
      stopPropagation: t.mock.fn(),
    };

    TreeView.prototype.onDragStart.call(treeView, event);
    return { dataTransfer, event, treeView };
  }

  it("removes the previous drag image when a second drag starts before paint", (t) => {
    const callbacks = [];
    t.mock.method(window, "requestAnimationFrame", (callback) => callbacks.push(callback));
    const { dataTransfer, event, treeView } = dragEntries(t, [
      { kind: "file", parent: null, getPath: () => __filename },
    ]);
    const first = dataTransfer.setDragImage.mock.calls.at(-1).arguments[0];
    assert.equal(first.isConnected, true);
    TreeView.prototype.onDragStart.call(treeView, event);
    const second = dataTransfer.setDragImage.mock.calls.at(-1).arguments[0];
    assert.equal(first.isConnected, false);
    assert.equal(second.isConnected, true);
    assert.equal(callbacks.length, 1);
    callbacks[0]();
    assert.equal(second.isConnected, false);
    assert.equal(treeView.dragImage, null);
  });

  it("publishes selected files through the workspace drop protocol", (t) => {
    const firstPath = __filename;
    const secondPath = path.resolve(__dirname, "../..", "package.json");
    const directoryPath = __dirname;
    const windowId = lumine.window.getId();
    const write = t.mock.method(lumine.workspaceDrops, "write");
    const entries = [
      { kind: "file", parent: null, getPath: () => firstPath },
      { kind: "directory", parent: null, getPath: () => directoryPath },
      { kind: "file", parent: null, getPath: () => secondPath },
    ];

    const { dataTransfer, event } = dragEntries(t, entries);

    assert.deepEqual(JSON.parse(dataTransfer.getData("initialPaths")), [
      firstPath,
      directoryPath,
      secondPath,
    ]);
    globalThis.assertCalledWith(write, dataTransfer, {
      kind: "tree-entries",
      effect: "copyMove",
      allowedLocations: ["center"],
      source: { windowId },
      items: [
        { type: "file", path: firstPath },
        { type: "directory", path: directoryPath },
        { type: "file", path: secondPath },
      ],
    });
    assert.equal(dataTransfer.effectAllowed, "copyMove");
    assert.equal(dataTransfer.getData("text/plain"), [firstPath, secondPath].join("\n"));
    const uriList = dataTransfer.getData("text/uri-list").split("\r\n");
    assert.deepEqual(uriList, [pathToFileURL(firstPath).href, pathToFileURL(secondPath).href]);
    assert.notEqual(dataTransfer.setDragImage.mock.callCount(), 0);
    assert.notEqual(event.stopPropagation.mock.callCount(), 0);
  });

  it("keeps directory-only drags internal to the tree view", (t) => {
    const directoryPath = __dirname;
    const write = t.mock.method(lumine.workspaceDrops, "write");
    const { dataTransfer } = dragEntries(t, [
      { kind: "directory", parent: null, getPath: () => directoryPath },
    ]);

    assert.deepEqual(JSON.parse(dataTransfer.getData("initialPaths")), [directoryPath]);
    globalThis.assertCalledWith(write, dataTransfer, {
      kind: "tree-entries",
      effect: "copyMove",
      allowedLocations: ["center"],
      source: { windowId: lumine.window.getId() },
      items: [{ type: "directory", path: directoryPath }],
    });
    assert.equal(dataTransfer.getData("text/plain"), "");
    assert.equal(dataTransfer.getData("text/uri-list"), "");
  });
});

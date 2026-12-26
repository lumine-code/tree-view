const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const TreeView = require("../../lib/tree-view");

describe("TreeView revealing created paths", () => {
  let originalProjectPaths;
  let projectPath;
  let treeView;

  beforeEach((t) => {
    originalProjectPaths = lumine.project.getPaths();
    // Realpath it: macOS hands out a symlinked tmpdir and the project reports
    // roots resolved.
    projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-add-")));
    lumine.project.setPaths([projectPath]);
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const openResult2 = Promise.resolve();
    t.mock.method(lumine.workspace, "open", () => openResult2);
    treeView = new TreeView({});
  });

  afterEach(async () => {
    await treeView?.destroy();
    lumine.project.setPaths(originalProjectPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  // The dialog is attached to the workspace rather than handed back, so reach
  // it the way a keystroke does: through the element and the command.
  function confirmAddDialog(name, command) {
    treeView.add(true);
    const editor = document.querySelector(".tree-view-dialog lumine-text-editor").getModel();
    editor.setText(name);
    lumine.commands.dispatch(editor.element, command);
    return path.join(projectPath, name);
  }

  it("reveals the new file in the tree and leaves it closed", async () => {
    const createdEvent = new Promise((resolve) => treeView.onFileCreated(resolve));
    const createdPath = confirmAddDialog("created.txt", "tree-view:confirm");
    await createdEvent;

    assert.equal(fs.existsSync(createdPath), true);
    assert.ok(
      !lumine.workspace.open.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [createdPath]),
      ),
    );
    assert.deepEqual(treeView.selectedPaths(), [createdPath]);
  });

  it("expands a collapsed destination to reveal a nested new file", async () => {
    const directoryPath = path.join(projectPath, "nested");
    fs.mkdirSync(directoryPath);
    const createdEvent = new Promise((resolve) => treeView.onFileCreated(resolve));
    const createdPath = confirmAddDialog(path.join("nested", "created.txt"), "tree-view:confirm");
    await createdEvent;

    assert.equal(treeView.treeEntryForPath(directoryPath).isExpanded, true);
    assert.deepEqual(treeView.selectedPaths(), [createdPath]);
  });

  it("reveals and opens the new file when the confirm is the open variant", async () => {
    const createdEvent = new Promise((resolve) => treeView.onFileCreated(resolve));
    const createdPath = confirmAddDialog("opened.txt", "tree-view:confirm-and-open");
    await createdEvent;

    assert.equal(fs.existsSync(createdPath), true);
    assert.deepEqual(treeView.selectedPaths(), [createdPath]);
    globalThis.assertCalledWith(lumine.workspace.open, createdPath);
  });

  for (const method of ["moveSelectedEntry", "copySelectedEntry"]) {
    it(`${method} keeps a tree command on its selected file after focus leaves`, async (t) => {
      const sourcePath = path.join(projectPath, "source.txt");
      fs.writeFileSync(sourcePath, "content");
      treeView.treeEntryForPath(sourcePath).reload();
      await treeView.revealPath(sourcePath);
      t.mock.method(treeView, "hasFocus", () => false);
      const getActivePathResult = path.join(projectPath, "unrelated.txt");
      t.mock.method(treeView, "getActivePath", () => getActivePathResult);
      let dialog;
      t.mock.method(treeView, "observeOperationDialog", (value) => {
        dialog = value;
        return true;
      });

      treeView[method]({ target: treeView.element });

      assert.equal(dialog.initialPath, sourcePath);
      dialog.cancel();
    });
  }

  it("renames the clicked tab's file even while the tree retains focus", (t) => {
    const sourcePath = path.join(projectPath, "tab.txt");
    fs.writeFileSync(sourcePath, "content");
    const tab = document.createElement("li");
    tab.className = "tab";
    tab.item = { getPath: () => sourcePath };
    t.mock.method(treeView, "hasFocus", () => true);

    const dialog = treeView.moveSelectedEntry({
      target: tab,
      context: { documentItem: { getPath: () => path.join(projectPath, "unrelated.txt") } },
    });

    assert.equal(dialog.initialPath, sourcePath);
    dialog.cancel();
  });

  it("does not reveal a file duplicated through the copy dialog", async (t) => {
    const sourcePath = path.join(projectPath, "source.txt");
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    t.mock.method(treeView, "hasFocus", () => true);
    t.mock.method(treeView, "revealPath");
    const copiedEvent = new Promise((resolve) => treeView.onEntryCopied(resolve));

    treeView.copySelectedEntry();
    const editor = document.querySelector(".tree-view-dialog lumine-text-editor").getModel();
    editor.setText("copied.txt");
    lumine.commands.dispatch(editor.element, "tree-view:confirm");
    await copiedEvent;

    const copiedPath = path.join(projectPath, "copied.txt");
    assert.equal(fs.existsSync(copiedPath), true);
    assert.equal(treeView.revealPath.mock.callCount(), 0);
  });

  it("does not reveal a file renamed through the move dialog", async (t) => {
    const sourcePath = path.join(projectPath, "source.txt");
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    t.mock.method(treeView, "revealPath");
    t.mock.method(treeView, "hasFocus", () => true);

    const dialog = treeView.moveSelectedEntry();
    dialog.miniEditor.setText("moved.txt");
    await dialog.confirm();

    const movedPath = path.join(projectPath, "moved.txt");
    assert.equal(fs.existsSync(sourcePath), false);
    assert.equal(fs.existsSync(movedPath), true);
    assert.equal(treeView.revealPath.mock.callCount(), 0);
  });

  for (const [command, updateReferences] of [
    ["core:confirm", false],
    ["tree-view:confirm-and-open", false],
    ["tree-view:confirm-and-update-references", true],
  ]) {
    it(`passes the reference-update choice to rename guards (${command})`, async (t) => {
      const sourcePath = path.join(projectPath, "source.py");
      const movedPath = path.join(projectPath, "source.ipy");
      fs.writeFileSync(sourcePath, "content");
      treeView.treeEntryForPath(sourcePath).reload();
      await treeView.revealPath(sourcePath);
      t.mock.method(treeView, "hasFocus", () => true);
      treeView.fileOperationEvents = {
        will: t.mock.fn(async () => true),
        did: t.mock.fn(async () => {}),
      };

      const dialog = treeView.moveSelectedEntry();
      dialog.miniEditor.setText("source.ipy");
      await lumine.commands.dispatch(dialog.miniEditor.element, command);
      await dialog.confirmPromise;

      const files = [{ oldPath: sourcePath, newPath: movedPath, isDirectory: false }];
      globalThis.assertCalledWith(treeView.fileOperationEvents.will, "willRename", {
        files,
        updateReferences,
        signal: treeView.fileOperationEvents.will.mock.calls.at(-1).arguments[1].signal,
      });
      globalThis.assertCalledWith(treeView.fileOperationEvents.did, "didRename", { files });
      assert.equal(fs.existsSync(sourcePath), false);
      assert.equal(fs.readFileSync(movedPath, "utf8"), "content");
    });
  }

  it("still lets ordinary rename guards cancel the filesystem operation", async (t) => {
    const sourcePath = path.join(projectPath, "source.py");
    const movedPath = path.join(projectPath, "source.ipy");
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    t.mock.method(treeView, "hasFocus", () => true);
    t.mock.method(treeView.fileOperationProcess, "run");
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => false),
      did: t.mock.fn(async () => {}),
    };
    const dialog = treeView.moveSelectedEntry();
    dialog.miniEditor.setText("source.ipy");

    await lumine.commands.dispatch(dialog.miniEditor.element, "core:confirm");
    await dialog.confirmPromise;

    globalThis.assertCalledWith(treeView.fileOperationEvents.will, "willRename", {
      files: [{ oldPath: sourcePath, newPath: movedPath, isDirectory: false }],
      updateReferences: false,
      signal: treeView.fileOperationEvents.will.mock.calls.at(-1).arguments[1].signal,
    });
    assert.equal(treeView.fileOperationProcess.run.mock.callCount(), 0);
    assert.equal(treeView.fileOperationEvents.did.mock.callCount(), 0);
    assert.equal(fs.readFileSync(sourcePath, "utf8"), "content");
    assert.equal(fs.existsSync(movedPath), false);
    dialog.cancel();
  });

  it("cancels pending creation when the owning tree is destroyed before a boolean reply", async (t) => {
    let resolve;
    const gate = new Promise((done) => (resolve = done));
    treeView.fileOperationEvents = {
      will: t.mock.fn(
        ((value) => () => {
          return value;
        })(gate),
      ),
      did: t.mock.fn(),
    };
    treeView.add(true);
    const input = document.querySelector(".tree-view-dialog lumine-text-editor").getModel();
    input.setText("late.txt");
    lumine.commands.dispatch(input.element, "core:confirm");
    await conditionPromise(() => treeView.fileOperationEvents.will.mock.callCount() === 1);
    const events = treeView.fileOperationEvents;
    const signal = events.will.mock.calls.at(-1).arguments[1].signal;

    await treeView.destroy();
    treeView = null;
    resolve(true);
    await flushMicrotasks();

    assert.equal(signal.aborted, true);
    assert.equal(fs.existsSync(path.join(projectPath, "late.txt")), false);
    assert.equal(events.did.mock.callCount(), 0);
  });

  it("notifies a completed dialog rename when document reconciliation fails", async (t) => {
    const sourcePath = path.join(projectPath, "source.py");
    const movedPath = path.join(projectPath, "source.ipy");
    const files = [{ oldPath: sourcePath, newPath: movedPath, isDirectory: false }];
    fs.writeFileSync(sourcePath, "content");
    treeView.treeEntryForPath(sourcePath).reload();
    await treeView.revealPath(sourcePath);
    t.mock.method(treeView, "hasFocus", () => true);
    const mockFailure = new Error("reconciliation failed");
    const complete = t.mock.fn(() => Promise.reject(mockFailure));
    const beginFileMoveResult = {
      ready: Promise.resolve(),
      complete,
    };
    t.mock.method(lumine.workspace, "beginFileMove", () => beginFileMoveResult);
    treeView.fileOperationEvents = {
      will: t.mock.fn(async () => true),
      did: t.mock.fn(async () => {}),
    };
    const dialog = treeView.moveSelectedEntry();
    dialog.miniEditor.setText("source.ipy");

    await dialog.confirm();

    globalThis.assertCalledWith(complete, files);
    globalThis.assertCalledWith(treeView.fileOperationEvents.did, "didRename", { files });
    assert.equal(fs.existsSync(sourcePath), false);
    assert.equal(fs.readFileSync(movedPath, "utf8"), "content");
  });
});

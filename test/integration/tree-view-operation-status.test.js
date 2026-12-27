const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const useProjectTree = require("./helpers/project-tree");

describe("TreeView construction", () => {
  const createTree = useProjectTree();

  it("reports long-running cross-volume moves through the busy service", (t) => {
    const treeView = createTree();
    const provider = {
      add: t.mock.fn(),
      changeTitle: t.mock.fn(),
      dispose: t.mock.fn(),
    };
    treeView.setBusySignal({ create: () => provider });
    const sourcePath = path.join("root", "large.bin");

    treeView.fileOperationProcess.onDidStart({ id: 7, operation: "move", sourcePath });
    globalThis.assertCalledWith(provider.add, "tree-view: Moving large.bin");

    treeView.fileOperationProcess.onDidProgress({ id: 7, phase: "copying-to-move" });
    globalThis.assertCalledWith(
      provider.changeTitle,
      "tree-view: Copying to move large.bin",
      "tree-view: Moving large.bin",
    );

    treeView.fileOperationProcess.onDidFinish();
    assert.notEqual(provider.dispose.mock.callCount(), 0);
  });

  it("releases an indicator rejected during startup and accepts the next operation", (t) => {
    const tree = createTree();
    const failure = new Error("Cannot display file progress");
    const handle = {
      add() {
        throw failure;
      },
      dispose: t.mock.fn(),
    };
    tree.setBusySignal({ create: () => handle });
    const operation = { id: 8, operation: "copy", sourcePath: "file.txt" };
    assert.throws(
      () => tree.fileOperationProcess.onDidStart(operation),
      (error) => error === failure,
    );
    tree.fileOperationProcess.onDidFinish();
    assert.equal(handle.dispose.mock.callCount(), 1);
    const next = { add: t.mock.fn(), dispose: t.mock.fn() };
    tree.setBusySignal({ create: () => next });
    tree.fileOperationProcess.onDidStart({ ...operation, id: 9 });
    tree.fileOperationProcess.onDidFinish();
    assert.equal(next.add.mock.callCount(), 1);
    assert.equal(next.dispose.mock.callCount(), 1);
  });

  it("disposes a reporter withdrawn during creation and keeps the replacement", (t) => {
    const tree = createTree();
    const previous = { add: t.mock.fn(), dispose: t.mock.fn() };
    const next = { add: t.mock.fn(), dispose: t.mock.fn() };
    tree.setBusySignal({
      create() {
        tree.setBusySignal({ create: () => next });
        return previous;
      },
    });
    tree.fileOperationProcess.onDidStart({ id: 8, operation: "copy", sourcePath: "file.txt" });
    assert.equal(previous.add.mock.callCount(), 0);
    assert.equal(previous.dispose.mock.callCount(), 1);
    assert.equal(next.add.mock.callCount(), 1);
    tree.fileOperationProcess.onDidFinish();
    assert.equal(next.dispose.mock.callCount(), 1);
  });

  it("uses one visibility delay across every job in a queue", (t) => {
    const treeView = createTree();
    const first = {
      id: 1,
      operation: "copy",
      sourcePath: path.join("root", "first.bin"),
      destinationPath: path.join("target", "first.bin"),
      state: "running",
    };
    const second = {
      id: 2,
      operation: "copy",
      sourcePath: path.join("root", "second.bin"),
      destinationPath: path.join("target", "second.bin"),
      state: "queued",
    };
    let operations = [first, second];
    t.mock.method(treeView.fileOperationProcess, "getOperations", () => operations);

    t.mock.timers.enable({ apis: ["setTimeout"] });
    treeView.fileOperationProcess.onDidStart(first);
    treeView.fileOperationProcess.onDidChange(operations);
    t.mock.timers.tick(100);
    assert.equal(treeView.operationStatus.hidden, true);

    operations = [second];
    treeView.fileOperationProcess.onDidFinish();
    second.state = "running";
    treeView.fileOperationProcess.onDidStart(second);
    treeView.fileOperationProcess.onDidChange(operations);

    t.mock.timers.tick(149);
    assert.equal(treeView.operationStatus.hidden, true);
    t.mock.timers.tick(1);
    assert.equal(treeView.operationStatus.hidden, false);
    assert.ok(treeView.operationStatus.textContent.includes("second.bin"));
    assert.ok(!treeView.operationStatus.textContent.includes("Copying"));
  });

  it("never shows the panel when the whole queue finishes within its delay", (t) => {
    const treeView = createTree();
    const first = { id: 1, operation: "copy", sourcePath: path.join("root", "first.bin") };
    const second = { id: 2, operation: "copy", sourcePath: path.join("root", "second.bin") };
    let operations = [first, second];
    t.mock.method(treeView.fileOperationProcess, "getOperations", () => operations);

    t.mock.timers.enable({ apis: ["setTimeout"] });
    treeView.fileOperationProcess.onDidStart(first);
    treeView.fileOperationProcess.onDidChange(operations);
    t.mock.timers.tick(100);
    operations = [second];
    treeView.fileOperationProcess.onDidFinish();
    treeView.fileOperationProcess.onDidStart(second);
    t.mock.timers.tick(100);
    operations = [];
    treeView.fileOperationProcess.onDidFinish();
    t.mock.timers.tick(100);

    assert.equal(treeView.operationStatus.hidden, true);
    assert.equal(treeView.operationStatusView.list.childElementCount, 0);
  });

  it("renders the current operation and queue with cancel buttons", (t) => {
    const treeView = createTree();
    const sourcePath = path.join("root", "large.bin");
    const nextPath = path.join("root", "next.bin");
    treeView.operationStatusView.current = {
      id: 1,
      operation: "copy",
      sourcePath,
      phase: "copying",
      startedAt: Date.now(),
    };
    const getOperationsResult = [
      {
        id: 1,
        operation: "copy",
        sourcePath,
        destinationPath: sourcePath + ".copy",
        state: "running",
      },
      {
        id: 2,
        operation: "move",
        sourcePath: nextPath,
        destinationPath: nextPath + ".copy",
        state: "queued",
      },
    ];
    t.mock.method(treeView.fileOperationProcess, "getOperations", () => getOperationsResult);
    const getQueueProgressResult = {
      completed: 0,
      total: 2,
    };
    t.mock.method(treeView.fileOperationProcess, "getQueueProgress", () => getQueueProgressResult);
    t.mock.method(treeView.fileOperationProcess, "cancel", () => true);
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});

    treeView.operationStatusView.show();

    const rows = treeView.operationStatus.querySelectorAll(".tree-view-operation-row");
    assert.equal(rows.length, 2);
    assert.ok(rows[0].textContent.includes("large.bin"));
    assert.ok(!rows[0].textContent.includes("Copying"));
    assert.ok(
      rows[0]
        .querySelector(".tree-view-operation-indicator")
        .classList.contains("loading-spinner-tiny"),
    );
    assert.ok(rows[0].lastElementChild.classList.contains("tree-view-operation-indicator"));
    assert.ok(rows[0].querySelector(".tree-view-operation-kind").classList.contains("icon-clippy"));
    assert.equal(rows[1].textContent, "next.bin");
    assert.equal(rows[1].querySelector(".tree-view-operation-indicator"), null);
    assert.ok(
      rows[1].querySelector(".tree-view-operation-kind").classList.contains("icon-diff-renamed"),
    );
    assert.equal(treeView.operationStatusView.progressLabel.textContent, "0 / 2");
    assert.equal(treeView.operationStatusView.progress.max, 2);
    assert.equal(treeView.operationStatusView.progress.value, 0);

    const pauseButton = treeView.operationStatusView.pauseButton;
    const clearButton = treeView.operationStatusView.clearButton;
    assert.ok(pauseButton.classList.contains("icon-playback-pause"));
    assert.ok(clearButton.classList.contains("icon-trashcan"));
    pauseButton.click();
    clearButton.click();
    globalThis.assertCalledWith(dispatch, lumine.workspace.getElement(), "tree-view:pause-queue");
    globalThis.assertCalledWith(dispatch, lumine.workspace.getElement(), "tree-view:clear-queue");

    assert.equal(treeView.operationStatus.querySelector(".tree-view-operation-cancel"), null);
    assert.ok(rows[0].classList.contains("is-cancellable"));
    assert.equal(rows[0].getAttribute("role"), "button");
    rows[0].click();
    rows[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    globalThis.assertCalledWith(treeView.fileOperationProcess.cancel, 1);
    globalThis.assertCalledWith(treeView.fileOperationProcess.cancel, 2);

    treeView.fileOperationProcess.queuePaused = true;
    treeView.operationStatusView.render();
    const resumeButton = treeView.operationStatusView.pauseButton;
    assert.equal(resumeButton, pauseButton);
    assert.ok(resumeButton.classList.contains("icon-playback-play"));
    resumeButton.click();
    globalThis.assertCalledWith(dispatch, lumine.workspace.getElement(), "tree-view:resume-queue");
  });

  it("keeps document retargeting isolated between queued moves", async (t) => {
    const treeView = createTree();
    const first = { path: path.resolve("root", "first.txt") };
    const second = { path: path.resolve("root", "second.txt") };
    const firstRename = {
      oldPath: first.path,
      newPath: path.resolve("root", "moved-first.txt"),
      isDirectory: false,
    };
    const secondRename = {
      oldPath: second.path,
      newPath: path.resolve("root", "moved-second.txt"),
      isDirectory: false,
    };
    const registrations = [first, second].map((owner) =>
      lumine.workspace.registerFileDocument({
        owner,
        getPath: () => owner.path,
        setPath: (nextPath) => {
          owner.path = nextPath;
        },
      }),
    );
    const completions = new Map();
    t.mock.method(
      treeView.fileOperationProcess,
      "run",
      (_kind, source) =>
        new Promise((resolve) => {
          completions.set(source, resolve);
        }),
    );
    try {
      const firstMove = treeView.runFileMove(first.path, firstRename.newPath);
      const secondMove = treeView.runFileMove(second.path, secondRename.newPath);
      await conditionPromise(() => completions.has(firstRename.oldPath));
      completions.get(firstRename.oldPath)({ renames: [firstRename] });
      await firstMove;
      assert.equal(first.path, firstRename.newPath);
      assert.equal(second.path, secondRename.oldPath);
      await conditionPromise(() => completions.has(secondRename.oldPath));
      completions.get(secondRename.oldPath)({ renames: [secondRename] });
      await secondMove;
      assert.equal(second.path, secondRename.newPath);
    } finally {
      registrations.forEach((registration) => registration.dispose());
    }
  });
});

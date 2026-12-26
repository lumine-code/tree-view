const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const RootDragAndDropHandler = require("../../lib/root-drag-and-drop");

class TestDataTransfer {
  constructor() {
    this.data = new Map();
    this.effectAllowed = "uninitialized";
  }

  get types() {
    return Array.from(this.data.keys());
  }

  get items() {
    return this.types.map((type) => ({ kind: "string", type }));
  }

  setData(type, value) {
    this.data.set(type, `${value}`);
  }

  getData(type) {
    return this.data.get(type) ?? "";
  }

  clearData(type) {
    if (type == null) this.data.clear();
    else this.data.delete(type);
  }
}

describe("project-root drag and drop", () => {
  let handler;

  function buildTree(rootPaths, selectedPaths = rootPaths) {
    const element = document.createElement("div");
    const list = document.createElement("ol");
    element.appendChild(list);
    const entriesByElement = new Map();
    const rowsByPath = new Map();
    const roots = rootPaths.map((rootPath, index) => {
      const row = document.createElement("li");
      row.className = "project-root-header";
      list.appendChild(row);
      const root = {
        projectRoot: true,
        directory: { path: rootPath },
        parent: null,
        subtreeEndIndex: index,
        top: index * 20,
      };
      entriesByElement.set(row, root);
      rowsByPath.set(rootPath, row);
      return root;
    });
    const selected = roots.filter((root) => selectedPaths.includes(root.directory.path));
    return {
      element,
      list,
      roots,
      rowTops: roots.map((_, index) => (index + 1) * 20),
      getSelectedEntries: () => selected,
      treeEntryForElement: (target) => entriesByElement.get(target) ?? null,
      elementForTreeEntry: (entry) => rowsByPath.get(entry.directory.path),
    };
  }

  function dropEvent(t, target, dataTransfer) {
    return {
      target,
      dataTransfer,
      preventDefault: t.mock.fn(),
      stopPropagation: t.mock.fn(),
    };
  }

  afterEach(() => {
    handler?.dispose();
    // Core resets the real project after this fixture has finished.
    lumine.project.getPaths.mock?.restore();
    lumine.project.setPaths.mock?.restore();
  });

  it("publishes every selected root in one canonical transfer session", (t) => {
    const firstPath = path.resolve("first-project");
    const secondPath = path.resolve("second-project");
    const untouchedPath = path.resolve("untouched-project");
    const treeView = buildTree([firstPath, untouchedPath, secondPath], [firstPath, secondPath]);
    let sessionValue;
    let sessionCallbacks;
    t.mock.method(lumine.workspaceDrops, "createSession", (value, callbacks) => {
      sessionValue = value;
      sessionCallbacks = callbacks;
      return { token: "root-transfer-token" };
    });
    const write = t.mock.method(lumine.workspaceDrops, "write");
    const getPathsResult = [secondPath, untouchedPath, firstPath];
    t.mock.method(lumine.project, "getPaths", () => getPathsResult);
    const setPaths = t.mock.method(lumine.project, "setPaths", () => {});
    const dataTransfer = new TestDataTransfer();
    handler = new RootDragAndDropHandler(treeView);

    handler.onDragStart(
      dropEvent(t, treeView.elementForTreeEntry(treeView.roots[0]), dataTransfer),
    );

    assert.deepEqual(sessionValue, { paths: [firstPath, secondPath] });
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        write.mock.calls,
        [
          dataTransfer,
          {
            kind: "project-roots",
            token: "root-transfer-token",
            effect: "move",
            allowedLocations: ["center"],
            source: { windowId: lumine.window.getId() },
            items: [
              { type: "directory", path: firstPath },
              { type: "directory", path: secondPath },
            ],
          },
        ],
      ),
    );
    assert.equal(lumine.workspaceDrops.inspect(dataTransfer)?.kind, "project-roots");
    assert.deepEqual(lumine.workspaceDrops.read(dataTransfer)?.items, [
      { type: "directory", path: firstPath },
      { type: "directory", path: secondPath },
    ]);
    assert.equal(dataTransfer.effectAllowed, "move");
    assert.equal(dataTransfer.getData("text/plain"), [firstPath, secondPath].join("\n"));
    assert.ok(dataTransfer.getData("text/uri-list").includes("file:///"));
    assert.equal(dataTransfer.types.length, 3);
    assert.match(dataTransfer.types[0], /^application\/x-lumine-drag;/);
    assert.deepEqual(dataTransfer.types.slice(1), ["text/plain", "text/uri-list"]);

    sessionCallbacks.commit({}, sessionValue);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        setPaths.mock.calls,
        [[untouchedPath]],
      ),
    );
  });

  it("reorders every dragged root locally and settles without committing the move session", async (t) => {
    const paths = ["a", "b", "c", "d"];
    const treeView = buildTree(paths);
    handler = new RootDragAndDropHandler(treeView);
    handler.windowId = 7;
    const descriptor = {
      kind: "project-roots",
      token: "local-token",
      source: { windowId: 7 },
      items: [
        { type: "directory", path: "b" },
        { type: "directory", path: "d" },
      ],
    };
    const dataTransfer = new TestDataTransfer();
    const inspectResult = { kind: "project-roots" };
    t.mock.method(lumine.workspaceDrops, "inspect", () => inspectResult);
    const readResult = descriptor;
    t.mock.method(lumine.workspaceDrops, "read", () => readResult);
    const rollback = t.mock.method(lumine.workspaceDrops, "rollback", async () => true);
    const commit = t.mock.method(lumine.workspaceDrops, "commit", async () => true);
    const getPathsResult2 = paths;
    t.mock.method(lumine.project, "getPaths", () => getPathsResult2);
    const setPaths = t.mock.method(lumine.project, "setPaths", () => {});
    t.mock.method(handler, "getDropTargetIndex", () => 4);

    await handler.onDrop(
      dropEvent(t, treeView.elementForTreeEntry(treeView.roots[3]), dataTransfer),
    );

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        setPaths.mock.calls,
        [["a", "c", "b", "d"]],
      ),
    );
    assert.ok(
      rollback.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "local-token",
          "project roots reordered within their source window",
        ]),
      ),
    );
    assert.equal(commit.mock.callCount(), 0);
  });

  it("inserts every remote root before committing its source session", async (t) => {
    const treeView = buildTree(["target"]);
    handler = new RootDragAndDropHandler(treeView);
    handler.windowId = 20;
    const descriptor = {
      kind: "project-roots",
      token: "remote-token",
      source: { windowId: 10 },
      items: [
        { type: "directory", path: "first" },
        { type: "directory", path: "second" },
      ],
    };
    const dataTransfer = new TestDataTransfer();
    const inspectResult2 = { kind: "project-roots" };
    t.mock.method(lumine.workspaceDrops, "inspect", () => inspectResult2);
    const readResult2 = descriptor;
    t.mock.method(lumine.workspaceDrops, "read", () => readResult2);
    t.mock.method(lumine.workspaceDrops, "rollback", async () => true);
    let projectPaths = ["target"];
    t.mock.method(lumine.project, "getPaths", () => projectPaths.slice());
    const setPaths = t.mock.method(lumine.project, "setPaths", (paths) => {
      projectPaths = paths.slice();
    });
    const commit = t.mock.method(lumine.workspaceDrops, "commit", () => {
      assert.deepEqual(setPaths.mock.calls.at(-1).arguments, [["target", "first", "second"]]);
      return Promise.resolve(true);
    });
    t.mock.method(handler, "getDropTargetIndex", () => 1);

    await handler.onDrop(
      dropEvent(t, treeView.elementForTreeEntry(treeView.roots[0]), dataTransfer),
    );

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        commit.mock.calls,
        ["remote-token", { sourceWindowId: 10 }],
      ),
    );
    assert.deepEqual(lumine.project.getPaths(), ["target", "first", "second"]);
  });

  it("does not commit a remote session unless the target retained every root", async (t) => {
    const treeView = buildTree(["target"]);
    handler = new RootDragAndDropHandler(treeView);
    handler.windowId = 20;
    const descriptor = {
      kind: "project-roots",
      token: "remote-token",
      source: { windowId: 10 },
      items: [{ type: "directory", path: "incoming" }],
    };
    const dataTransfer = new TestDataTransfer();
    const inspectResult3 = { kind: "project-roots" };
    t.mock.method(lumine.workspaceDrops, "inspect", () => inspectResult3);
    const readResult3 = descriptor;
    t.mock.method(lumine.workspaceDrops, "read", () => readResult3);
    const rollback = t.mock.method(lumine.workspaceDrops, "rollback", async () => true);
    const commit = t.mock.method(lumine.workspaceDrops, "commit", async () => true);
    const getPathsResult3 = ["target"];
    t.mock.method(lumine.project, "getPaths", () => getPathsResult3);
    t.mock.method(lumine.project, "setPaths", () => {});
    t.mock.method(handler, "getDropTargetIndex", () => 1);

    let failure;
    try {
      await handler.onDrop(
        dropEvent(t, treeView.elementForTreeEntry(treeView.roots[0]), dataTransfer),
      );
    } catch (error) {
      failure = error;
    }

    assert.equal(failure?.message, "The target window could not add every dragged project root");
    assert.equal(commit.mock.callCount(), 0);
    assert.ok(
      rollback.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "remote-token",
          "The target window could not add every dragged project root",
        ]),
      ),
    );
  });

  it("restores the target roots when the source rejects a remote move", async (t) => {
    const treeView = buildTree(["target"]);
    handler = new RootDragAndDropHandler(treeView);
    handler.windowId = 20;
    const descriptor = {
      kind: "project-roots",
      token: "remote-token",
      source: { windowId: 10 },
      items: [{ type: "directory", path: "incoming" }],
    };
    const dataTransfer = new TestDataTransfer();
    const inspectResult4 = { kind: "project-roots" };
    t.mock.method(lumine.workspaceDrops, "inspect", () => inspectResult4);
    const readResult4 = descriptor;
    t.mock.method(lumine.workspaceDrops, "read", () => readResult4);
    t.mock.method(lumine.workspaceDrops, "rollback", async () => false);
    t.mock.method(lumine.workspaceDrops, "commit", async () => false);
    let projectPaths = ["target"];
    t.mock.method(lumine.project, "getPaths", () => projectPaths.slice());
    const setPaths = t.mock.method(lumine.project, "setPaths", (paths) => {
      projectPaths = paths.slice();
    });
    t.mock.method(handler, "getDropTargetIndex", () => 1);

    await assert.rejects(
      handler.onDrop(dropEvent(t, treeView.elementForTreeEntry(treeView.roots[0]), dataTransfer)),
      (error) =>
        error instanceof Error &&
        error.message === "The source window rejected the project-root transfer",
    );

    assert.deepEqual(
      setPaths.mock.calls.map((call) => call.arguments),
      [[["target", "incoming"]], [["target"]]],
    );
    assert.deepEqual(lumine.project.getPaths(), ["target"]);
  });

  it("ignores a cancelled leave and restores a marker at the same position after a real leave", (t) => {
    const treeView = buildTree(["target"]);
    handler = new RootDragAndDropHandler(treeView);
    const event = dropEvent(
      t,
      treeView.elementForTreeEntry(treeView.roots[0]),
      new TestDataTransfer(),
    );
    event.relatedTarget = document.body;
    const inspectResult5 = { kind: "project-roots" };
    t.mock.method(lumine.workspaceDrops, "inspect", () => inspectResult5);
    const frames = [];
    t.mock.method(window, "requestAnimationFrame", (callback) => frames.push(callback));
    t.mock.method(window, "cancelAnimationFrame", () => {});

    handler.onDragOver(event);
    const marker = handler.placeholderEl;
    assert.equal(treeView.list.contains(marker), true);
    handler.onDragLeave(event);
    handler.onDragLeave(event);
    assert.equal(frames.length, 1);
    handler.onDragEnter(event);
    assert.ok(
      window.cancelAnimationFrame.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [1])),
    );
    frames[0]();
    assert.equal(handler.placeholderEl, marker);

    handler.onDragLeave(event);
    frames[1]();
    assert.equal(handler.placeholderEl, null);
    handler.onDragOver(event);
    assert.equal(treeView.list.contains(handler.placeholderEl), true);
    handler.onDragLeave(event);
    handler.dispose();
    assert.equal(handler.leaveFrame.pending, false);
    assert.equal(handler.placeholderEl, null);
  });

  it("clears its insertion marker after a remote drag leaves the tree", async (t) => {
    const treeView = buildTree(["target"]);
    const emptyScrollerArea = document.createElement("div");
    treeView.element.appendChild(emptyScrollerArea);
    handler = new RootDragAndDropHandler(treeView);
    const dataTransfer = new TestDataTransfer();
    const inspectResult6 = { kind: "project-roots" };
    t.mock.method(lumine.workspaceDrops, "inspect", () => inspectResult6);
    const clearDropTarget = t.mock.method(handler, "clearDropTarget");
    handler.getPlaceholder();

    handler.onDragLeave({
      target: treeView.elementForTreeEntry(treeView.roots[0]),
      currentTarget: treeView.element,
      relatedTarget: emptyScrollerArea,
      dataTransfer,
      stopPropagation: t.mock.fn(),
    });
    assert.equal(clearDropTarget.mock.callCount(), 0);

    handler.onDragLeave({
      target: emptyScrollerArea,
      currentTarget: treeView.element,
      relatedTarget: document.body,
      dataTransfer,
      stopPropagation: t.mock.fn(),
    });
    await conditionPromise(() => clearDropTarget.mock.callCount() === 1);

    assert.equal(handler.placeholderEl, null);
  });
});

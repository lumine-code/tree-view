const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TreeView = require("../../lib/tree-view");

describe("TreeView asynchronous expansion generations", () => {
  let gates;
  let operations;

  beforeEach(() => {
    gates = [];
    operations = [];
  });

  afterEach(async () => {
    for (const gate of gates) gate.resolve();
    await Promise.allSettled(operations);
  });

  function gate() {
    let resolve;
    const promise = new Promise((callback) => {
      resolve = callback;
    });
    const result = { promise, resolve };
    gates.push(result);
    return result;
  }

  function track(promise) {
    operations.push(promise);
    return promise;
  }

  function fixture(t) {
    const directory = {
      destroyed: false,
      expansionGeneration: 0,
      expand: t.mock.fn(),
      collapse: t.mock.fn(() => {
        directory.expansionGeneration++;
      }),
    };
    const root = {
      kind: "directory",
      directory,
      isExpanded: false,
      children: [],
      syncViews: t.mock.fn(),
    };
    // Exercise the real entry lifecycle with a controlled model and no DOM,
    // filesystem, watchers, or package activation involved in its timing.
    const treeView = Object.assign(Object.create(TreeView.prototype), {
      treeEntries: new Set([root]),
      selectedEntries: new Set([root]),
      rebuildVisibleRows: t.mock.fn(),
      unregisterTreeEntry: t.mock.fn((entry) => {
        treeView.treeEntries.delete(entry);
      }),
      expandTreeEntry: TreeView.prototype.expandTreeEntry,
      collapseTreeEntry: TreeView.prototype.collapseTreeEntry,
    });
    return { treeView, root, directory };
  }

  it("makes concurrent expansion callers wait for the same pending load and watcher", async (t) => {
    const { treeView, root, directory } = fixture(t);
    const childrenLoaded = gate();
    const watcherReady = gate();
    const child = { kind: "file" };
    directory.expand.mock.mockImplementation(() => {
      directory.entriesLoadedPromise = childrenLoaded.promise.then(() => {
        root.children.push(child);
      });
      return Promise.all([directory.entriesLoadedPromise, watcherReady.promise]);
    });
    const firstSettled = t.mock.fn();
    const secondSettled = t.mock.fn();
    const first = track(treeView.expandTreeEntry(root));
    const pendingExpansion = root.expansionPromise;
    const second = track(treeView.expandTreeEntry(root));
    first.then(firstSettled);
    second.then(secondSettled);

    assert.equal(root.isExpanded, true);
    assert.deepEqual(root.children, []);
    assert.equal(directory.expand.mock.callCount(), 1);
    assert.equal(root.expansionPromise, pendingExpansion);
    await flushMicrotasks();
    assert.equal(firstSettled.mock.callCount(), 0);
    assert.equal(secondSettled.mock.callCount(), 0);

    childrenLoaded.resolve();
    await directory.entriesLoadedPromise;
    await flushMicrotasks();
    assert.deepEqual(root.children, [child]);
    assert.equal(firstSettled.mock.callCount(), 0);
    assert.equal(secondSettled.mock.callCount(), 0);
    assert.equal(root.expansionPromise, pendingExpansion);

    watcherReady.resolve();
    await Promise.all([first, second]);
    assert.equal(firstSettled.mock.callCount(), 1);
    assert.equal(secondSettled.mock.callCount(), 1);
    assert.equal(directory.expand.mock.callCount(), 1);
    assert.equal(root.expansionPromise, null);
  });

  it("does not let an old recursive expansion act on children from a re-expansion", async (t) => {
    const { treeView, root, directory } = fixture(t);
    const oldReady = gate();
    const newReady = gate();
    directory.expand.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([oldReady.promise, newReady.promise]),
    );
    const oldExpansion = track(treeView.expandTreeEntry(root, true));

    treeView.collapseTreeEntry(root);
    assert.equal(root.isExpanded, false);
    assert.equal(directory.expansionGeneration, 1);

    const newExpansion = track(treeView.expandTreeEntry(root, false));
    const freshChild = {
      kind: "directory",
      expand: t.mock.fn(
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      ),
    };
    root.children.push(freshChild);
    treeView.treeEntries.add(freshChild);
    const rebuildsBeforeOldCompletion = treeView.rebuildVisibleRows.mock.callCount();

    oldReady.resolve();
    await oldExpansion;

    assert.equal(root.isExpanded, true);
    assert.equal(root.expansionPromise, newReady.promise);
    assert.equal(freshChild.expand.mock.callCount(), 0);
    assert.equal(treeView.rebuildVisibleRows.mock.callCount(), rebuildsBeforeOldCompletion);

    newReady.resolve();
    await newExpansion;
    assert.equal(freshChild.expand.mock.callCount(), 0);
    assert.equal(root.expansionPromise, null);
  });

  it("stops walking the old child snapshot when collapse interrupts a recursive child", async (t) => {
    const { treeView, root, directory } = fixture(t);
    const firstChildReady = gate();
    const newReady = gate();
    const firstChild = {
      kind: "directory",
      expand: t.mock.fn(
        ((value) => () => {
          return value;
        })(firstChildReady.promise),
      ),
    };
    const laterChild = {
      kind: "directory",
      expand: t.mock.fn(
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      ),
    };
    root.isExpanded = true;
    root.children = [firstChild, laterChild];
    treeView.treeEntries.add(firstChild);
    treeView.treeEntries.add(laterChild);
    const oldExpansion = track(treeView.expandTreeEntry(root, true));
    assert.deepEqual(
      firstChild.expand.mock.calls.map((call) => call.arguments),
      [[true]],
    );

    treeView.collapseTreeEntry(root);
    const mockResult = newReady.promise;
    directory.expand.mock.mockImplementation(() => mockResult);
    const newExpansion = track(treeView.expandTreeEntry(root, false));
    const rebuildsBeforeOldCompletion = treeView.rebuildVisibleRows.mock.callCount();

    firstChildReady.resolve();
    await oldExpansion;

    assert.equal(laterChild.expand.mock.callCount(), 0);
    assert.equal(root.expansionPromise, newReady.promise);
    assert.equal(treeView.rebuildVisibleRows.mock.callCount(), rebuildsBeforeOldCompletion);

    newReady.resolve();
    await newExpansion;
    assert.equal(laterChild.expand.mock.callCount(), 0);
  });
});

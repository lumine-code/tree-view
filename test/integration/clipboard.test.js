const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const os = require("os");
const TreeView = require("../../lib/tree-view");

describe("TreeView clipboard data", () => {
  it("writes versioned copy metadata for the selected paths", (t) => {
    const paths = [path.resolve("one.txt"), path.resolve("two.txt")];
    const treeView = { selectedPaths: () => paths };
    const writeNativeDataResult = Promise.resolve(true);
    t.mock.method(lumine.clipboard, "writeNativeData", () => writeNativeDataResult);

    const handled = TreeView.prototype.performCopyOperation.call(treeView, "cut");

    assert.equal(handled, true);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        lumine.clipboard.writeNativeData.mock.calls,
        [
          paths.join(os.EOL),
          "application/lumine-tree-view",
          { version: 1, operation: "cut", paths },
        ],
      ),
    );
  });

  it("does not touch the clipboard when nothing is selected", (t) => {
    const treeView = { selectedPaths: () => [] };
    t.mock.method(lumine.clipboard, "writeNativeData", () => {});

    assert.equal(TreeView.prototype.performCopyOperation.call(treeView, "copy"), false);
    assert.equal(lumine.clipboard.writeNativeData.mock.callCount(), 0);
  });

  it("reads tree metadata written by another renderer", async (t) => {
    const paths = [path.resolve("one.txt")];
    const readNativeDataResult = Promise.resolve({ version: 1, operation: "copy", paths });
    t.mock.method(lumine.clipboard, "readNativeData", () => readNativeDataResult);

    const entry = await TreeView.prototype.readTreeClipboardData.call({});

    assert.ok(
      lumine.clipboard.readNativeData.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["application/lumine-tree-view"]),
      ),
    );
    assert.deepEqual(entry, { version: 1, operation: "copy", paths });
  });

  it("rejects unknown versions, operations, and malformed path lists", async (t) => {
    const readNativeData = t.mock.method(lumine.clipboard, "readNativeData", () => {});
    const rejected = [
      { version: 2, operation: "copy", paths: ["a"] },
      { version: 1, operation: "duplicate", paths: ["a"] },
      { version: 1, operation: "copy", paths: [] },
      { version: 1, operation: "copy", paths: ["a", 7] },
      { version: 1, operation: "copy", paths: ["a", ""] },
      null,
    ];
    for (const data of rejected) {
      const mockResult = Promise.resolve(data);
      readNativeData.mock.mockImplementation(() => mockResult);
      assert.equal(await TreeView.prototype.readTreeClipboardData.call({}), null);
    }
  });

  it("pastes tree entries before offering the clipboard to other providers", async (t) => {
    const paths = [path.resolve("one.txt")];
    const targetPath = path.resolve("target");
    const treeView = {
      getPasteTargetPath: () => targetPath,
      readTreeClipboardData: TreeView.prototype.readTreeClipboardData,
      pastePaths: t.mock.fn(() => true),
    };
    const readNativeDataResult2 = Promise.resolve({ version: 1, operation: "cut", paths });
    t.mock.method(lumine.clipboard, "readNativeData", () => readNativeDataResult2);
    t.mock.method(lumine.pasteProviders, "handlePaste", () => true);

    const handled = await TreeView.prototype.pasteEntries.call(treeView);

    assert.equal(handled, true);
    assert.ok(
      treeView.pastePaths.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [paths, "cut", targetPath]),
      ),
    );
    assert.equal(lumine.pasteProviders.handlePaste.mock.callCount(), 0);
  });

  it("falls back to paste providers when the clipboard has no tree entry", async (t) => {
    const targetPath = path.resolve("target");
    const treeView = {
      getPasteTargetPath: () => targetPath,
      readTreeClipboardData: TreeView.prototype.readTreeClipboardData,
      pastePaths: t.mock.fn(),
    };
    const readNativeDataResult3 = Promise.resolve(null);
    t.mock.method(lumine.clipboard, "readNativeData", () => readNativeDataResult3);
    t.mock.method(lumine.pasteProviders, "handlePaste", () => true);

    const handled = await TreeView.prototype.pasteEntries.call(treeView);

    assert.equal(handled, true);
    assert.equal(treeView.pastePaths.mock.callCount(), 0);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        lumine.pasteProviders.handlePaste.mock.calls,
        [
          {
            target: { type: "directory", path: targetPath },
          },
        ],
      ),
    );
  });

  it("plans every copied path before waiting for the batch", async (t) => {
    const sourcePaths = [__filename, path.join(__dirname, "tree-view.test.js")];
    const targetPath = path.resolve("target");
    let resolveBatch;
    const treeView = {
      planCopyEntry: t.mock.fn((initialPath, newPath) => ({
        initialPath,
        newPath,
      })),
      copyPlans: t.mock.fn(
        ((value) => () => {
          return value;
        })(
          new Promise((resolve) => {
            resolveBatch = resolve;
          }),
        ),
      ),
    };

    const pastePromise = TreeView.prototype.pastePaths.call(
      treeView,
      sourcePaths,
      "copy",
      targetPath,
    );

    assert.equal(treeView.planCopyEntry.mock.callCount(), 2);
    assert.equal(
      treeView.planCopyEntry.mock.calls[0].arguments[2].reservedPaths,
      treeView.planCopyEntry.mock.calls[1].arguments[2].reservedPaths,
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        treeView.copyPlans.mock.calls,
        [
          [
            { initialPath: sourcePaths[0], newPath: targetPath },
            { initialPath: sourcePaths[1], newPath: targetPath },
          ],
        ],
      ),
    );
    resolveBatch([{ success: true }]);
    assert.equal(await pastePromise, true);
  });
});

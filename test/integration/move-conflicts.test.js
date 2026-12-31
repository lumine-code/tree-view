const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const TreeView = require("../../lib/tree-view");
const { isCaseInsensitive } = require("../../lib/operations/fs-compat");

describe("TreeView move name conflicts", () => {
  let tree, root, target, confirm, warning, will, did, worker;

  beforeEach((t) => {
    root = fs.realpathSync(globalThis.createTempDirectory("tree-move-"));
    target = path.join(root, "assets");
    fs.mkdirSync(target);
    tree = new TreeView({});
    confirm = t.mock.method(lumine.window, "confirm", async () => 0);
    warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    worker = t.mock.method(tree.fileOperationProcess, "run");
    will = t.mock.fn(async () => true);
    did = t.mock.fn(async () => {});
    tree.fileOperationEvents = { will, did };
  });

  afterEach(async () => {
    await tree.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  function file(name, text = name) {
    const source = path.join(root, name);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, text);
    return source;
  }

  const read = (name) => fs.readFileSync(path.join(target, name), "utf8");

  function expectRenames(pairs) {
    const files = pairs.map(([oldPath, name, isDirectory = false]) => ({
      oldPath,
      newPath: path.join(target, name),
      isDirectory,
    }));
    assert.deepEqual(
      warning.mock.calls.map(({ arguments: [message, options] }) => [message, options?.detail]),
      [],
    );
    assert.equal(will.mock.callCount(), 1);
    assert.equal(did.mock.callCount(), 1);
    assert.equal(will.mock.calls[0].arguments[0], "willRename");
    assert.deepEqual(will.mock.calls[0].arguments[1].files, files);
    globalThis.assertCalledWith(did, "didRename", { files });
    for (const { oldPath } of files) assert.equal(fs.existsSync(oldPath), false);
  }

  it("keeps all through cut and paste, reserving explicit names and preserving modified editors", async (t) => {
    const a = file("a/model.txt"),
      b = file("b/model.txt"),
      c = file("c/model (2).txt");
    file("assets/model (3).txt");
    t.mock.method(tree, "getPasteTargetPath", () => target);
    t.mock.method(tree, "readTreeClipboardData", async () => ({
      paths: [a, b, a, c],
      operation: "cut",
    }));
    const editors = [];
    try {
      for (const source of [a, b]) {
        const editor = await lumine.workspace.open(source);
        editors.push(editor);
        await editor.getBuffer().getFileWatchStartPromise();
        editor.setText("unsaved " + editors.length);
      }
      await tree.pasteEntries();
      assert.equal(confirm.mock.callCount(), 1);
      const dialog = confirm.mock.calls[0].arguments[0];
      assert.deepEqual(dialog.buttons, ["Keep all", "Skip conflicts", "Cancel"]);
      assert.equal(dialog.cancelId, 2);
      assert.ok(dialog.detail.includes(path.join(target, "model.txt")));
      expectRenames([
        [a, "model.txt"],
        [b, "model (4).txt"],
        [c, "model (2).txt"],
      ]);
      assert.deepEqual(
        editors.map((e) => e.getPath()),
        ["model.txt", "model (4).txt"].map((name) => path.join(target, name)),
      );
      assert.deepEqual(
        editors.map((e) => e.getText()),
        ["unsaved 1", "unsaved 2"],
      );
      assert.deepEqual(["model.txt", "model (2).txt", "model (3).txt", "model (4).txt"].map(read), [
        "a/model.txt",
        "c/model (2).txt",
        "assets/model (3).txt",
        "b/model.txt",
      ]);
    } finally {
      for (const editor of editors) editor.destroy();
    }
  });

  it("resolves multiple groups once without moving an already selected destination or replacing a file", async () => {
    const resident = file("assets/lib.tar.gz");
    const a = file("a/lib.tar.gz"),
      b = file("b/lib.tar.gz");
    const c = file("c/.env"),
      d = file("d/.env");
    const e = file("e/plain");
    file("assets/plain");
    await tree.pastePaths([a, resident, b, c, d, e], "cut", target);
    assert.equal(confirm.mock.callCount(), 1);
    expectRenames([
      [a, "lib (2).tar.gz"],
      [b, "lib (3).tar.gz"],
      [c, ".env"],
      [d, ".env (2)"],
      [e, "plain (2)"],
    ]);
    assert.equal(read("lib.tar.gz"), "assets/lib.tar.gz");
    assert.equal(read("plain"), "assets/plain");
    assert.equal(read("plain (2)"), "e/plain");
  });

  it("keeps same-named folders separate and preserves dots in folder names", async () => {
    const a = path.dirname(file("a/v1.0/one")),
      b = path.dirname(file("b/v1.0/two"));
    file("assets/v1.0/old");
    await tree.pastePaths([a, b], "cut", target);
    expectRenames([
      [a, "v1.0 (2)", true],
      [b, "v1.0 (3)", true],
    ]);
    assert.equal(read("v1.0/old"), "assets/v1.0/old");
    assert.equal(read("v1.0 (2)/one"), "a/v1.0/one");
    assert.equal(read("v1.0 (3)/two"), "b/v1.0/two");
  });

  it("applies the filesystem case policy to both duplicates and reserved suffixes", async () => {
    const a = file("a/Model.png"),
      b = file("b/model.png"),
      c = file("c/MODEL (2).PNG");
    await tree.pastePaths([a, b, c], "cut", target);
    assert.equal(confirm.mock.callCount(), isCaseInsensitive() ? 1 : 0);
    expectRenames([
      [a, "Model.png"],
      [b, isCaseInsensitive() ? "model (3).png" : "model.png"],
      [c, "MODEL (2).PNG"],
    ]);
  });

  it("skips every conflicting source and only runs the unambiguous moves", async () => {
    const a = file("a/x"),
      b = file("b/x"),
      c = file("c/y"),
      d = file("d/z");
    file("assets/y");
    confirm.mock.mockImplementation(async () => 1);
    await tree.pastePaths([a, b, c, d], "cut", target);
    expectRenames([[d, "z"]]);
    assert.equal(worker.mock.callCount(), 1);
    assert.ok([a, b, c].every((p) => fs.existsSync(p)));
    assert.deepEqual(fs.readdirSync(target).sort(), ["y", "z"]);
    assert.equal(read("y"), "assets/y");
  });

  for (const choice of [0, 1]) {
    it(
      (choice ? "skips" : "numbers") + " collisions between a merge child and a direct move",
      async () => {
        const child = file("a/group/x.txt"),
          sibling = file("a/group/y.txt"),
          direct = file("b/x.txt");
        const source = path.dirname(child);
        const folder = path.dirname(file("assets/group/old.txt"));
        confirm.mock.mockImplementation(async () => choice);
        await tree.movePlans([
          tree.planMoveEntry(source, target),
          tree.planMoveEntry(direct, folder),
        ]);
        assert.equal(confirm.mock.callCount(), 1);
        expectRenames(
          choice
            ? [[sibling, "group/y.txt"]]
            : [
                [child, "group/x.txt"],
                [sibling, "group/y.txt"],
                [direct, "group/x (2).txt"],
              ],
        );
        assert.equal(fs.existsSync(child), Boolean(choice));
        assert.equal(fs.existsSync(direct), Boolean(choice));
        assert.equal(fs.existsSync(source), Boolean(choice));
      },
    );
  }

  for (const choice of [0, 1]) {
    it(
      (choice ? "protects skipped" : "separates") +
        " selected children when their parent is moved too",
      async () => {
        const a = file("group/x.txt"),
          b = file("other/x.txt"),
          sibling = file("group/y.txt");
        const parent = path.dirname(a);
        confirm.mock.mockImplementation(async () => choice);
        await tree.pastePaths([parent, b, a], "cut", target);
        if (choice) {
          assert.equal(worker.mock.callCount(), 0);
          assert.equal(will.mock.callCount(), 0);
          assert.ok([a, b, sibling].every((p) => fs.existsSync(p)));
        } else {
          expectRenames([
            [a, "x.txt"],
            [parent, "group", true],
            [b, "x (2).txt"],
          ]);
          assert.equal(read("group/y.txt"), "group/y.txt");
        }
      },
    );
  }

  it("checks a merge destination after a preceding move added the shared name", async () => {
    const child = file("a/group/x.txt"),
      direct = file("b/x.txt");
    const folder = path.dirname(file("assets/group/old.txt"));
    await tree.movePlans([
      tree.planMoveEntry(direct, folder),
      tree.planMoveEntry(path.dirname(child), target),
    ]);
    expectRenames([
      [direct, "group/x.txt"],
      [child, "group/x (2).txt"],
    ]);
    assert.equal(read("group/old.txt"), "assets/group/old.txt");
  });

  it("refuses to move a parent with unexpected new contents after moving its selected child", async () => {
    const a = file("group/x.txt"),
      b = file("other/x.txt"),
      parent = path.dirname(a);
    tree.onEntryMoved(({ initialPath }) => {
      if (initialPath === a) file("group/late.txt");
    });
    await tree.pastePaths([parent, a, b], "cut", target);
    assert.equal(warning.mock.callCount(), 1);
    assert.equal(warning.mock.calls[0].arguments[0], "Failed to move");
    assert.equal(fs.existsSync(path.join(target, "group")), false);
    assert.equal(fs.readFileSync(path.join(parent, "late.txt"), "utf8"), "group/late.txt");
    assert.deepEqual(
      did.mock.calls[0].arguments[1].files.map((f) => f.oldPath),
      [a, b],
    );
  });

  for (const action of [
    "cancel",
    "dismiss",
    "skip all",
    "deactivate",
    "replace source",
    "veto",
    "claim name",
  ]) {
    it("does not start any move on " + action, async () => {
      const a = file("a/x.txt"),
        b = file("b/x.txt"),
        other = file("c/z.txt");
      confirm.mock.mockImplementation(async () => {
        if (action === "cancel") return 2;
        if (action === "dismiss") return undefined;
        if (action === "skip all") return 1;
        if (action === "deactivate") tree.fileOperationPreparationController.abort();
        if (action === "replace source") fs.writeFileSync(b, "new content");
        return 0;
      });
      will.mock.mockImplementation(async () => {
        if (action === "claim name") file("assets/x (2).txt", "late");
        return action !== "veto";
      });
      await tree.pastePaths(action === "skip all" ? [a, b] : [other, a, b], "cut", target);
      assert.equal(will.mock.callCount(), ["veto", "claim name"].includes(action) ? 1 : 0);
      assert.equal(worker.mock.callCount(), 0);
      assert.equal(did.mock.callCount(), 0);
      assert.ok([a, b, other].every((p) => fs.existsSync(p)));
      assert.deepEqual(fs.readdirSync(target), action === "claim name" ? ["x (2).txt"] : []);
      if (action === "claim name") assert.equal(read("x (2).txt"), "late");
    });
  }

  for (const change of ["metadata", "contents"]) {
    it(`rechecks ${change} on the second source after the first rename`, async () => {
      const a = file("a/model.txt");
      const b = file("b/model.txt");
      const before = fs.statSync(b);
      tree.onEntryMoved(({ initialPath }) => {
        if (initialPath !== a) return;
        if (change === "metadata") {
          // Change ctime only, restoring the original permissions and leaving mtime intact.
          fs.chmodSync(b, 0o444);
          fs.chmodSync(b, before.mode & 0o777);
        } else {
          fs.writeFileSync(b, "c/model.txt");
          fs.utimesSync(b, before.atime, new Date(1000000000000));
        }
      });
      await tree.pastePaths([a, b], "cut", target);
      if (change === "metadata" && process.platform === "win32") {
        expectRenames([
          [a, "model.txt"],
          [b, "model (2).txt"],
        ]);
        assert.equal(read("model (2).txt"), "b/model.txt");
      } else {
        assert.equal(warning.mock.callCount(), 1);
        assert.match(warning.mock.calls[0].arguments[1].detail, /changed while/);
        assert.equal(
          fs.readFileSync(b, "utf8"),
          change === "contents" ? "c/model.txt" : "b/model.txt",
        );
        assert.equal(fs.existsSync(path.join(target, "model (2).txt")), false);
        assert.deepEqual(
          did.mock.calls[0].arguments[1].files.map((f) => f.oldPath),
          [a],
        );
      }
    });
  }

  it("retains the ordinary replace prompt for one existing destination and a repeated source", async () => {
    const a = file("a/x.txt");
    file("assets/x.txt");
    await tree.pastePaths([a, a], "cut", target);
    assert.equal(confirm.mock.callCount(), 1);
    assert.deepEqual(confirm.mock.calls[0].arguments[0].buttons, [
      "Replace file",
      "Skip",
      "Cancel",
    ]);
    expectRenames([[a, "x.txt"]]);
    assert.equal(read("x.txt"), "a/x.txt");
  });
});

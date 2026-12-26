const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const fsCompat = require("../../lib/fs-compat");
const AddDialog = require("../../lib/add-dialog");
const MoveDialog = require("../../lib/move-dialog");
const CopyDialog = require("../../lib/copy-dialog");
const FileOperationEvents = require("../../lib/file-operation-events");

describe("TreeView dialogs", () => {
  let originalProjectPaths;
  let projectPath;
  let dialogs;

  beforeEach(() => {
    originalProjectPaths = lumine.project.getPaths();
    projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-dialog-")));
    lumine.project.setPaths([projectPath]);
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    dialogs = [];
  });

  afterEach(async () => {
    for (const dialog of dialogs) {
      try {
        await dialog.inputDialogHost.destroy();
      } catch {
        // already destroyed by a confirm/cancel
      }
    }
    lumine.project.setPaths(originalProjectPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  function track(dialog) {
    dialogs.push(dialog);
    return dialog;
  }

  function fixture(name, contents = "") {
    const full = path.join(projectPath, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
    return full;
  }

  function deferred() {
    let resolve;
    const promise = new Promise((done) => (resolve = done));
    return { promise, resolve };
  }

  describe("staged file operation preparations", () => {
    async function referenceStage(t) {
      const editor = await lumine.workspace.open();
      editor.setText("original reference");
      return {
        editor,
        commit: t.mock.fn(({ isCurrent }) => {
          if (!isCurrent()) return false;
          editor.setText("updated reference");
          return true;
        }),
        dispose: t.mock.fn(),
      };
    }

    for (const changedQuery of [false, true]) {
      it(`discards a late reference preparation after ${changedQuery ? "the query changes" : "cancellation"}`, async (t) => {
        const source = fixture("source.py", "content");
        const gate = deferred();
        const events = new FileOperationEvents();
        const preparation = await referenceStage(t);
        const mockResult = gate.promise;
        const will = t.mock.fn(() => mockResult);
        events.on("willRename", will);
        const dialog = track(
          new MoveDialog(source, {
            willMove: (payload) => events.will("willRename", payload),
          }),
        );
        dialog.attach();
        dialog.miniEditor.setText("source.ipy");
        const confirmation = dialog.confirm({ updateReferences: true });
        const signal = will.mock.calls.at(-1).arguments[0].signal;

        if (changedQuery) dialog.miniEditor.setText("different.ipy");
        else dialog.cancel();
        await confirmation;
        gate.resolve(preparation);
        await conditionPromise(() => preparation.dispose.mock.callCount() === 1);

        assert.equal(signal.aborted, true);
        assert.equal(preparation.commit.mock.callCount(), 0);
        assert.equal(preparation.editor.getText(), "original reference");
        assert.equal(fs.readFileSync(source, "utf8"), "content");
        assert.equal(fs.existsSync(path.join(projectPath, "source.ipy")), false);
        assert.equal(dialog.closed, !changedQuery);
      });
    }

    it("leaves reference buffers unchanged when a later guard vetoes", async (t) => {
      const source = fixture("source.py", "content");
      const preparation = await referenceStage(t);
      const events = new FileOperationEvents();
      events.on("willRename", () => preparation);
      events.on("willRename", () => false);
      const dialog = track(
        new MoveDialog(source, {
          willMove: (payload) => events.will("willRename", payload),
        }),
      );
      dialog.attach();
      dialog.miniEditor.setText("source.ipy");

      await dialog.confirm({ updateReferences: true });

      assert.equal(preparation.commit.mock.callCount(), 0);
      assert.equal(preparation.dispose.mock.callCount(), 1);
      assert.equal(preparation.editor.getText(), "original reference");
      assert.equal(fs.existsSync(source), true);
      assert.equal(fs.existsSync(path.join(projectPath, "source.ipy")), false);
    });

    it("disposes reference preparation if the destination changes before operation start", async (t) => {
      const source = fixture("source.py", "content");
      const destination = path.join(projectPath, "source.ipy");
      const preparation = await referenceStage(t);
      const dialog = track(
        new MoveDialog(source, {
          willMove: () => {
            fs.writeFileSync(destination, "claimed");
            return preparation;
          },
        }),
      );
      dialog.attach();
      dialog.miniEditor.setText("source.ipy");

      await dialog.confirm({ updateReferences: true });

      assert.equal(preparation.commit.mock.callCount(), 0);
      assert.equal(preparation.dispose.mock.callCount(), 1);
      assert.equal(preparation.editor.getText(), "original reference");
      assert.equal(fs.readFileSync(source, "utf8"), "content");
      assert.equal(fs.readFileSync(destination, "utf8"), "claimed");
    });

    for (const kind of ["create", "copy", "move"]) {
      it(`closes and locks the ${kind} dialog before committing accepted preparation`, async (t) => {
        const source = fixture("source.txt", "content");
        const destination = path.join(projectPath, "target.txt");
        const preparation = await referenceStage(t);
        let signal;
        const will = (payload) => {
          signal = payload.signal;
          return preparation;
        };
        const dialog = track(
          kind === "create"
            ? new AddDialog(projectPath, true, { willCreate: will })
            : kind === "copy"
              ? new CopyDialog(source, { willCopy: will })
              : new MoveDialog(source, { willMove: will }),
        );
        preparation.commit.mock.mockImplementation(({ isCurrent }) => {
          assert.equal(dialog.closed, true);
          assert.equal(signal.aborted, false);
          dialog.cancel();
          assert.equal(signal.aborted, false);
          assert.equal(isCurrent(), true);
          assert.equal(fs.existsSync(destination), false);
          preparation.editor.setText("updated reference");
          return true;
        });
        dialog.attach();
        dialog.miniEditor.setText("target.txt");

        await dialog.confirm();

        assert.equal(preparation.commit.mock.callCount(), 1);
        assert.equal(preparation.dispose.mock.callCount(), 1);
        assert.equal(preparation.editor.getText(), "updated reference");
        assert.equal(fs.existsSync(destination), true);
        assert.equal(fs.existsSync(source), kind !== "move");
      });
    }

    it("cancels a move when the destination parent is replaced before references commit", async (t) => {
      const source = fixture("source.txt", "original");
      const parent = path.join(projectPath, "destination");
      fs.mkdirSync(parent);
      const preparation = await referenceStage(t);
      const dialog = track(
        new MoveDialog(source, {
          willMove: async () => {
            fs.renameSync(parent, path.join(projectPath, "retired"));
            fs.mkdirSync(parent);
            return preparation;
          },
        }),
      );
      dialog.attach();
      dialog.miniEditor.setText(path.join("destination", "moved.txt"));

      await dialog.confirm({ updateReferences: true });

      assert.equal(preparation.commit.mock.callCount(), 0);
      assert.equal(preparation.dispose.mock.callCount(), 1);
      assert.equal(fs.readFileSync(source, "utf8"), "original");
      assert.deepEqual(fs.readdirSync(parent), []);
    });

    it("invalidates an awaiting commit after the project changes away and back", async (t) => {
      const source = fixture("source.txt", "original");
      const preparation = await referenceStage(t);
      const gate = deferred();
      preparation.commit.mock.mockImplementation(async ({ isCurrent }) => {
        await gate.promise;
        if (!isCurrent()) return false;
        preparation.editor.setText("stale");
        return true;
      });
      const dialog = track(new CopyDialog(source, { willCopy: () => preparation }));
      dialog.attach();
      dialog.miniEditor.setText("copy.txt");
      const done = dialog.confirm();
      await conditionPromise(() => preparation.commit.mock.callCount() === 1);
      lumine.project.setPaths([]);
      lumine.project.setPaths([projectPath]);
      gate.resolve();
      await done;
      assert.equal(preparation.editor.getText(), "original reference");
      assert.equal(preparation.dispose.mock.callCount(), 1);
      assert.equal(fs.existsSync(path.join(projectPath, "copy.txt")), false);
    });

    it("keeps the path guard live during an asynchronous commit", async (t) => {
      const source = fixture("source.py", "content");
      const destination = path.join(projectPath, "source.ipy");
      const preparation = await referenceStage(t);
      const gate = deferred();
      preparation.commit.mock.mockImplementation(async ({ isCurrent }) => {
        await gate.promise;
        if (!isCurrent()) return false;
        preparation.editor.setText("updated reference");
        return true;
      });
      const dialog = track(new MoveDialog(source, { willMove: () => preparation }));
      dialog.attach();
      dialog.miniEditor.setText("source.ipy");
      const confirmation = dialog.confirm({ updateReferences: true });
      await conditionPromise(() => preparation.commit.mock.callCount() === 1);
      fs.writeFileSync(destination, "claimed");
      gate.resolve();

      await confirmation;

      assert.equal(preparation.editor.getText(), "original reference");
      assert.equal(preparation.dispose.mock.callCount(), 1);
      assert.equal(fs.readFileSync(source, "utf8"), "content");
      assert.equal(fs.readFileSync(destination, "utf8"), "claimed");
    });
  });

  describe("AddDialog", () => {
    it("does not create a path when a will listener refuses it", async (t) => {
      const target = path.join(projectPath, "refused.txt");
      const willCreate = t.mock.fn(async () => false);
      const dialog = track(new AddDialog(projectPath, true, { willCreate }));
      dialog.attach();
      dialog.miniEditor.setText("refused.txt");

      await dialog.confirm();

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          willCreate.mock.calls,
          [
            {
              paths: [target],
              entries: [{ path: target, isDirectory: false }],
              signal: willCreate.mock.calls.at(-1).arguments[0].signal,
            },
          ],
        ),
      );
      assert.equal(fs.existsSync(target), false);
    });

    it("does not create a file after the dialog is cancelled while its will listener runs", async () => {
      const gate = deferred();
      const target = path.join(projectPath, "cancelled.txt");
      const dialog = track(new AddDialog(projectPath, true, { willCreate: () => gate.promise }));
      dialog.attach();
      dialog.miniEditor.setText("cancelled.txt");

      const confirmation = dialog.confirm();
      dialog.inputDialogHost.cancel();
      gate.resolve(true);
      await confirmation;

      assert.equal(fs.existsSync(target), false);
    });

    it("does not truncate a file created while its will listener runs", async (t) => {
      const target = path.join(projectPath, "claimed.txt");
      const didCreate = t.mock.fn();
      const dialog = track(
        new AddDialog(projectPath, true, {
          willCreate: () => {
            fs.writeFileSync(target, "claimed");
            return true;
          },
          didCreate,
        }),
      );
      dialog.attach();
      dialog.miniEditor.setText("claimed.txt");

      await dialog.confirm();

      assert.equal(fs.readFileSync(target, "utf8"), "claimed");
      assert.equal(didCreate.mock.callCount(), 0);
      assert.ok(dialog.inputDialog.getStatus().message.includes("already exists"));
    });

    it("does not claim a directory created while its will listener runs", async (t) => {
      const target = path.join(projectPath, "claimed");
      const didCreate = t.mock.fn();
      const dialog = track(
        new AddDialog(projectPath, false, {
          willCreate: () => {
            fs.mkdirSync(target);
            return true;
          },
          didCreate,
        }),
      );
      dialog.attach();
      dialog.miniEditor.setText("claimed");

      await dialog.confirm();

      assert.equal(fs.statSync(target).isDirectory(), true);
      assert.equal(didCreate.mock.callCount(), 0);
      assert.ok(dialog.inputDialog.getStatus().message.includes("already exists"));
    });

    it("renders the prompt in the header and creates a file", () => {
      const dialog = track(new AddDialog(projectPath, true));
      dialog.attach();

      const header = dialog.inputDialog.getElement().querySelector("label.icon");
      assert.ok(header.textContent.includes("file"));
      assert.ok(dialog.inputDialog.getInfoMessage().includes("relative to the project root"));

      let created = null;
      dialog.onDidCreateFile((event) => (created = event));
      dialog.miniEditor.setText("newfile.txt");
      dialog.confirm();

      assert.equal(created.path, path.join(projectPath, "newfile.txt"));
      assert.equal(fs.existsSync(created.path), true);
    });

    it("creates the file without asking for it to be opened", () => {
      const dialog = track(new AddDialog(projectPath, true));
      dialog.attach();

      let created = null;
      dialog.onDidCreateFile((event) => (created = event));
      dialog.miniEditor.setText("closed.txt");
      dialog.confirm();

      assert.equal(created.open, false);
      assert.equal(fs.existsSync(path.join(projectPath, "closed.txt")), true);
    });

    it("asks for the file to be opened when the confirm is the open variant", async () => {
      const dialog = track(new AddDialog(projectPath, true));
      dialog.attach();

      let created = null;
      dialog.onDidCreateFile((event) => (created = event));
      dialog.miniEditor.setText("opened.txt");
      await lumine.commands.dispatch(dialog.miniEditor.element, "tree-view:confirm-and-open");

      assert.equal(created.open, true);
      assert.equal(fs.existsSync(path.join(projectPath, "opened.txt")), true);
    });

    it("creates the file and requests Launcher through the focused input's Alt+Enter binding", async () => {
      const keymapPath = path.join(__dirname, "../..", "keymaps", "main.json");
      lumine.keymaps.loadKeymap(keymapPath);
      try {
        const dialog = track(new AddDialog(projectPath, true));
        dialog.attach();
        const created = deferred();
        dialog.onDidCreateFile(created.resolve);
        dialog.miniEditor.setText("choose.txt");
        dialog.miniEditor.element.focus();
        const event = new KeyboardEvent("keydown", {
          key: "Enter",
          altKey: true,
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(event, "target", { get: () => dialog.miniEditor.element });
        Object.defineProperty(event, "path", { get: () => [dialog.miniEditor.element] });

        lumine.keymaps.handleKeyboardEvent(event);

        assert.deepEqual(await created.promise, {
          path: path.join(projectPath, "choose.txt"),
          open: true,
          openViaLauncher: true,
        });
        assert.equal(fs.readFileSync(path.join(projectPath, "choose.txt"), "utf8"), "");
      } finally {
        lumine.keymaps.removeBindingsFromSource(keymapPath);
      }
    });

    it("places the caret after the default path for new files and folders", () => {
      const directory = path.join(projectPath, "nested");
      fs.mkdirSync(directory);
      const initialText = `nested${path.sep}`;

      for (const isCreatingFile of [true, false]) {
        const dialog = track(new AddDialog(directory, isCreatingFile));
        dialog.attach();

        assert.equal(dialog.miniEditor.getText(), initialText);
        assert.equal(dialog.miniEditor.getSelectedText(), "");
        assert.deepEqual(dialog.miniEditor.getCursorBufferPosition().serialize(), [
          0,
          initialText.length,
        ]);
        dialog.inputDialogHost.destroy();
      }
    });

    it("shows an error when the target already exists", async () => {
      fixture("exists.txt");
      const dialog = track(new AddDialog(projectPath, true));
      dialog.attach();
      dialog.miniEditor.setText("exists.txt");
      dialog.confirm();

      await lumine.views.getNextUpdatePromise();
      const status = dialog.inputDialog.getStatus();
      assert.equal(status.type, "error");
      assert.ok(status.message.includes("already exists"));
    });

    it("clears the error once the name changes", async () => {
      fixture("exists.txt");
      const dialog = track(new AddDialog(projectPath, true));
      dialog.attach();
      dialog.miniEditor.setText("exists.txt");
      dialog.confirm();
      await lumine.views.getNextUpdatePromise();
      assert.notEqual(dialog.inputDialog.getStatus(), null);

      dialog.miniEditor.setText("fresh.txt");
      await lumine.views.getNextUpdatePromise();
      assert.equal(dialog.inputDialog.getStatus(), null);
    });
  });

  describe("MoveDialog", () => {
    function selectionOf(source) {
      const dialog = track(new MoveDialog(source, {}));
      dialog.attach();
      return dialog.miniEditor.getSelectedText();
    }

    it("selects the base name and leaves the last extension alone", () => {
      assert.equal(selectionOf(fixture("old.txt")), "old");
      assert.equal(selectionOf(fixture("dialog.spec.js")), "dialog.spec");
      assert.equal(selectionOf(fixture("archive.tar.gz")), "archive.tar");
    });

    it("selects the whole name when there is no extension to preserve", () => {
      assert.equal(selectionOf(fixture("Makefile")), "Makefile");
      assert.equal(selectionOf(fixture(".gitignore")), ".gitignore");

      const directory = path.join(projectPath, "v1.2");
      fs.mkdirSync(directory);
      assert.equal(selectionOf(directory), "v1.2");
    });

    it("selects the base name only, not the directory prefix", () => {
      const source = fixture(`nested${path.sep}old.txt`);
      const dialog = track(new MoveDialog(source, {}));
      dialog.attach();

      assert.equal(dialog.miniEditor.getText(), `nested${path.sep}old.txt`);
      assert.deepEqual(dialog.miniEditor.getSelectedBufferRange().serialize(), [
        [0, `nested${path.sep}`.length],
        [0, `nested${path.sep}old`.length],
      ]);
    });

    it("moves the entry and reports the move", async () => {
      const source = fixture("old.txt", "content");
      let moved = null;
      const dialog = track(
        new MoveDialog(source, {
          onMove: (event) => (moved = event),
        }),
      );
      dialog.attach();
      dialog.miniEditor.setText("renamed.txt");
      await dialog.confirm();

      const destination = path.join(projectPath, "renamed.txt");
      assert.equal(fs.existsSync(source), false);
      assert.equal(fs.existsSync(destination), true);
      assert.deepEqual(moved, { initialPath: source, newPath: destination, open: false });
    });

    for (const [command, updateReferences, open] of [
      ["core:confirm", false, false],
      ["tree-view:confirm-and-open", false, true],
      ["tree-view:confirm-and-update-references", true, false],
    ]) {
      it(`requests reference updates only through its separate action (${command})`, async (t) => {
        const source = fixture("old.py", "content");
        const destination = path.join(projectPath, "renamed.ipy");
        const willMove = t.mock.fn(async () => true);
        const onMove = t.mock.fn();
        const dialog = track(new MoveDialog(source, { willMove, onMove }));
        dialog.attach();
        dialog.miniEditor.setText("renamed.ipy");

        await lumine.commands.dispatch(dialog.miniEditor.element, command);
        await dialog.confirmPromise;

        assert.ok(
          ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
            willMove.mock.calls,
            [
              {
                initialPath: source,
                newPath: destination,
                updateReferences,
                signal: willMove.mock.calls.at(-1).arguments[0].signal,
              },
            ],
          ),
        );
        assert.equal(fs.existsSync(source), false);
        assert.equal(fs.readFileSync(destination, "utf8"), "content");
        assert.ok(
          ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
            onMove.mock.calls,
            [{ initialPath: source, newPath: destination, open }],
          ),
        );
      });
    }

    it("keeps ordinary confirmation primary and exposes reference updates for directories too", () => {
      const directory = path.join(projectPath, "folder");
      fs.mkdirSync(directory);
      const dialog = track(new MoveDialog(directory, {}));
      dialog.attach();
      const actions = dialog.inputDialog.getActions();

      assert.equal(actions.find((action) => action.primary).command, "tree-view:confirm");
      assert.equal(
        actions.some((action) => action.command === "tree-view:confirm-and-update-references"),
        true,
      );
    });

    it("does not move an entry when a will listener refuses it", async (t) => {
      const source = fixture("old.txt", "content");
      const willMove = t.mock.fn(async () => false);
      const dialog = track(new MoveDialog(source, { willMove }));
      dialog.attach();
      dialog.miniEditor.setText("renamed.txt");

      await dialog.confirm();

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          willMove.mock.calls,
          [
            {
              initialPath: source,
              newPath: path.join(projectPath, "renamed.txt"),
              updateReferences: false,
              signal: willMove.mock.calls.at(-1).arguments[0].signal,
            },
          ],
        ),
      );
      assert.equal(fs.existsSync(source), true);
      assert.equal(fs.existsSync(path.join(projectPath, "renamed.txt")), false);
    });

    it("does not move an entry after the dialog is cancelled while its will listener runs", async (t) => {
      const gate = deferred();
      const source = fixture("old.txt", "content");
      const move = t.mock.fn();
      const dialog = track(new MoveDialog(source, { move, willMove: () => gate.promise }));
      dialog.attach();
      dialog.miniEditor.setText("renamed.txt");

      const confirmation = dialog.confirm();
      dialog.inputDialogHost.cancel();
      gate.resolve(true);
      await confirmation;

      assert.equal(move.mock.callCount(), 0);
      assert.equal(fs.existsSync(source), true);
    });

    it("revalidates the destination after its will listener runs", async (t) => {
      const source = fixture("old.txt", "content");
      const destination = path.join(projectPath, "renamed.txt");
      const move = t.mock.fn();
      const dialog = track(
        new MoveDialog(source, {
          move,
          willMove: () => {
            fs.writeFileSync(destination, "claimed");
            return true;
          },
        }),
      );
      dialog.attach();
      dialog.miniEditor.setText("renamed.txt");

      await dialog.confirm();

      assert.equal(move.mock.callCount(), 0);
      assert.equal(fs.readFileSync(destination, "utf8"), "claimed");
      assert.equal(fs.existsSync(source), true);
    });

    it("asks for the moved file to be opened when the confirm is the open variant", async () => {
      const source = fixture("old.txt", "content");
      let moved = null;
      const dialog = track(new MoveDialog(source, { onMove: (event) => (moved = event) }));
      dialog.attach();
      dialog.miniEditor.setText("renamed.txt");
      await dialog.confirm({ open: true });

      assert.deepEqual(moved, {
        initialPath: source,
        newPath: path.join(projectPath, "renamed.txt"),
        open: true,
      });
    });
  });

  it("does not offer reference updates while adding or duplicating entries", () => {
    const source = fixture("source.txt");
    for (const dialog of [
      track(new AddDialog(projectPath, true)),
      track(new AddDialog(projectPath, false)),
      track(new CopyDialog(source, {})),
    ]) {
      dialog.attach();
      assert.equal(
        dialog.inputDialog
          .getActions()
          .some((action) => action.command === "tree-view:confirm-and-update-references"),
        false,
      );
      dialog.close();
    }
  });

  describe("CopyDialog", () => {
    function makeCopyDialog(source, onCopy) {
      return track(new CopyDialog(source, { onCopy: onCopy || (() => {}) }));
    }

    it("keeps failed directory copy paths and the nested file error below a short heading", async (t) => {
      const source = path.join(projectPath, "[20260616] project", "[f] source");
      const destination = path.join(projectPath, "[20260616] project", "[f] destination");
      fs.mkdirSync(source, { recursive: true });
      const childName = "[c] main.cdb";
      const error = new Error(
        `ENOSPC: no space left on device, copyfile '${path.join(source, childName)}' -> '${path.join(destination, childName)}'`,
      );
      const mockFailure = error;
      const copy = t.mock.fn(() => Promise.reject(mockFailure));
      const onCopy = t.mock.fn();
      const onCopyFailed = t.mock.fn();
      t.mock.method(lumine.notifications, "addWarning", () => {});
      const dialog = track(new CopyDialog(source, { copy, onCopy, onCopyFailed }));
      dialog.attach();
      dialog.miniEditor.setText(destination);

      await dialog.confirm();

      assert.deepEqual(
        copy.mock.calls.map((call) => call.arguments),
        [[source, destination]],
      );
      assert.equal(onCopy.mock.callCount(), 0);
      assert.deepEqual(
        onCopyFailed.mock.calls.map((call) => call.arguments),
        [[{ initialPath: source, newPath: destination }]],
      );
      assert.deepEqual(
        lumine.notifications.addWarning.mock.calls.map((call) => call.arguments),
        [
          [
            "Failed to copy",
            {
              detail: `Source: ${source}\nDestination: ${destination}\n\n${error.message}`,
              dismissable: true,
            },
          ],
        ],
      );
      assert.equal(dialog.closed, true);
    });

    it("renders no checkboxes", () => {
      const dialog = makeCopyDialog(fixture("a.txt", "hi"));
      dialog.attach();

      assert.equal(dialog.inputDialog.getElement().querySelector(".input-dialog-checkboxes"), null);
    });

    it("duplicates the entry and reports the copy without opening it", async (t) => {
      // Run the copy callback synchronously so the decision not to open is
      // testable without depending on real async filesystem timing.
      t.mock.method(fsCompat, "copy", (source, destination, callback) => callback());
      const openResult = Promise.resolve();
      t.mock.method(lumine.workspace, "open", () => openResult);

      let copied = null;
      const dialog = makeCopyDialog(fixture("a.txt", "hi"), (event) => (copied = event));
      dialog.attach();
      dialog.miniEditor.setText("b.txt");
      await dialog.onConfirm(dialog.miniEditor.getText());

      assert.ok(fsCompat.copy.mock.callCount() > 0);
      assert.equal(copied.newPath, path.join(projectPath, "b.txt"));
      assert.equal(copied.open, false);
      assert.equal(lumine.workspace.open.mock.callCount(), 0);
    });

    it("does not copy an entry when a will listener refuses it", async (t) => {
      const source = fixture("a.txt", "hi");
      const copy = t.mock.fn();
      const dialog = track(
        new CopyDialog(source, {
          copy,
          willCopy: t.mock.fn(async () => false),
        }),
      );
      dialog.attach();
      dialog.miniEditor.setText("b.txt");

      await dialog.confirm();

      assert.equal(copy.mock.callCount(), 0);
      assert.equal(fs.existsSync(path.join(projectPath, "b.txt")), false);
    });

    it("does not copy an entry after the dialog is cancelled while its will listener runs", async (t) => {
      const gate = deferred();
      const source = fixture("a.txt", "hi");
      const copy = t.mock.fn();
      const dialog = track(new CopyDialog(source, { copy, willCopy: () => gate.promise }));
      dialog.attach();
      dialog.miniEditor.setText("b.txt");

      const confirmation = dialog.confirm();
      dialog.inputDialogHost.cancel();
      gate.resolve(true);
      await confirmation;

      assert.equal(copy.mock.callCount(), 0);
    });

    it("runs only the first confirm variant while its will listener is pending", async (t) => {
      const gate = deferred();
      const source = fixture("a.txt", "hi");
      const copy = t.mock.fn(async () => {});
      const onCopy = t.mock.fn();
      const dialog = track(new CopyDialog(source, { copy, onCopy, willCopy: () => gate.promise }));
      dialog.attach();
      dialog.miniEditor.setText("b.txt");

      const confirmation = dialog.confirm();
      assert.equal(dialog.confirm({ open: true }), confirmation);
      gate.resolve(true);
      await confirmation;

      assert.equal(copy.mock.callCount(), 1);
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          onCopy.mock.calls,
          [
            {
              initialPath: source,
              newPath: path.join(projectPath, "b.txt"),
              open: false,
            },
          ],
        ),
      );
    });

    it("revalidates the destination after its will listener runs", async (t) => {
      const source = fixture("a.txt", "hi");
      const destination = path.join(projectPath, "b.txt");
      const copy = t.mock.fn();
      const dialog = track(
        new CopyDialog(source, {
          copy,
          willCopy: () => {
            fs.writeFileSync(destination, "claimed");
            return true;
          },
        }),
      );
      dialog.attach();
      dialog.miniEditor.setText("b.txt");

      await dialog.confirm();

      assert.equal(copy.mock.callCount(), 0);
      assert.equal(fs.readFileSync(destination, "utf8"), "claimed");
    });

    it("asks for the duplicate to be opened when the confirm is the open variant", async (t) => {
      t.mock.method(fsCompat, "copy", (source, destination, callback) => callback());

      let copied = null;
      const dialog = makeCopyDialog(fixture("a.txt", "hi"), (event) => (copied = event));
      dialog.attach();
      dialog.miniEditor.setText("b.txt");
      await dialog.confirm({ open: true });

      assert.equal(copied.open, true);
    });
  });

  describe("tree-view:select-name", () => {
    async function selectName(dialog) {
      await lumine.commands.dispatch(dialog.miniEditor.element, "tree-view:select-name");
      return dialog.miniEditor.getSelectedText();
    }

    it("cycles between the whole name and the base name", async () => {
      const dialog = track(new MoveDialog(fixture("dialog.spec.js"), {}));
      dialog.attach();
      assert.equal(dialog.miniEditor.getSelectedText(), "dialog.spec");

      assert.equal(await selectName(dialog), "dialog.spec.js");
      assert.equal(await selectName(dialog), "dialog.spec");
      assert.equal(await selectName(dialog), "dialog.spec.js");
    });

    it("never reaches past the last separator into the directory prefix", async () => {
      const dialog = track(new MoveDialog(fixture(`nested${path.sep}old.txt`), {}));
      dialog.attach();

      assert.equal(await selectName(dialog), "old.txt");
      assert.equal(await selectName(dialog), "old");
    });

    it("stays on the whole name when there is no extension to leave out", async () => {
      const directory = path.join(projectPath, "v1.2");
      fs.mkdirSync(directory);
      const dialog = track(new CopyDialog(directory, { onCopy: () => {} }));
      dialog.attach();

      assert.equal(await selectName(dialog), "v1.2");
      assert.equal(await selectName(dialog), "v1.2");
    });

    it("selects the name typed into an add dialog", async () => {
      const file = track(new AddDialog(projectPath, true));
      file.attach();
      file.miniEditor.insertText("new.txt");
      assert.equal(await selectName(file), "new.txt");
      assert.equal(await selectName(file), "new");

      const folder = track(new AddDialog(projectPath, false));
      folder.attach();
      folder.miniEditor.insertText("v1.2");
      assert.equal(await selectName(folder), "v1.2");
      assert.equal(await selectName(folder), "v1.2");
    });

    it("resolves its keystroke at the mini editor the dialog focuses", () => {
      const keymapPath = path.join(__dirname, "../..", "keymaps", "main.json");
      lumine.keymaps.loadKeymap(keymapPath);
      try {
        const dialog = track(new MoveDialog(fixture("old.txt"), {}));
        dialog.attach();

        const bindings = lumine.keymaps.findKeyBindings({
          target: dialog.miniEditor.element,
          command: "tree-view:select-name",
        });
        assert.deepEqual(
          bindings.map((binding) => binding.keystrokes),
          ["f2"],
        );
      } finally {
        lumine.keymaps.removeBindingsFromSource(keymapPath);
      }
    });

    it("is an item action the dialog offers", () => {
      const dialog = track(new MoveDialog(fixture("old.txt"), {}));
      dialog.attach();

      const action = dialog.inputDialog
        .getAvailableActions()
        .find((candidate) => candidate.command === "tree-view:select-name");
      assert.equal(action.name, "Select Name");
      assert.ok(action.description.includes("base name"));
    });
  });

  describe("confirming with and without opening", () => {
    function actionCommands(dialog) {
      return dialog.inputDialog.getAvailableActions().map((action) => action.command);
    }

    it("offers Launcher confirmation only when creating a new file", () => {
      const keymapPath = path.join(__dirname, "../..", "keymaps", "main.json");
      lumine.keymaps.loadKeymap(keymapPath);
      const command = "tree-view:confirm-and-open-via-launcher";
      try {
        const file = track(new AddDialog(projectPath, true));
        file.attach();
        assert.ok(actionCommands(file).includes(command));
        assert.deepEqual(
          lumine.keymaps
            .findKeyBindings({ target: file.miniEditor.element, command })
            .map((binding) => binding.keystrokes),
          ["alt-enter"],
        );
        for (const dialog of [
          track(new AddDialog(projectPath, false)),
          track(new CopyDialog(fixture("copy.txt"), {})),
          track(new MoveDialog(fixture("move.txt"), {})),
        ]) {
          dialog.attach();
          assert.ok(!actionCommands(dialog).includes(command));
          assert.deepEqual(
            lumine.keymaps.findKeyBindings({ target: dialog.miniEditor.element, command }),
            [],
          );
        }
      } finally {
        lumine.keymaps.removeBindingsFromSource(keymapPath);
      }
    });

    it("lists ordinary confirmation, opening and reference updates as separate actions", () => {
      const dialog = track(new MoveDialog(fixture("old.txt"), {}));
      dialog.attach();

      assert.deepEqual(actionCommands(dialog), [
        "tree-view:confirm",
        "tree-view:confirm-and-open",
        "tree-view:confirm-and-update-references",
        "tree-view:select-name",
      ]);

      const actions = dialog.inputDialog.getAvailableActions();
      const open = actions.find((action) => action.command === "tree-view:confirm-and-open");
      assert.equal(open.name, "Confirm And Open");
      assert.ok(open.description.includes("open the file"));
      const plain = actions.find((action) => action.command === "tree-view:confirm");
      assert.equal(plain.name, "Confirm");
      assert.ok(plain.description.includes("closed"));
    });

    it("keeps primary confirmation where the dialog names a directory", () => {
      const folder = track(new AddDialog(projectPath, false));
      folder.attach();
      assert.deepEqual(actionCommands(folder), ["tree-view:confirm", "tree-view:select-name"]);
      assert.equal(folder.inputDialog.getAvailableActions()[0].primary, true);

      const directory = path.join(projectPath, "nested");
      fs.mkdirSync(directory);
      const rename = track(new MoveDialog(directory, {}));
      rename.attach();
      assert.deepEqual(actionCommands(rename), [
        "tree-view:confirm",
        "tree-view:confirm-and-update-references",
        "tree-view:select-name",
      ]);
    });

    it("resolves its keystroke at the mini editor the dialog focuses", () => {
      const keymapPath = path.join(__dirname, "../..", "keymaps", "main.json");
      lumine.keymaps.loadKeymap(keymapPath);
      try {
        const dialog = track(new MoveDialog(fixture("old.txt"), {}));
        dialog.attach();

        const bindings = lumine.keymaps.findKeyBindings({
          target: dialog.miniEditor.element,
          command: "tree-view:confirm-and-open",
        });
        assert.deepEqual(
          bindings.map((binding) => binding.keystrokes),
          ["shift-enter"],
        );
        const updateBindings = lumine.keymaps.findKeyBindings({
          target: dialog.miniEditor.element,
          command: "tree-view:confirm-and-update-references",
        });
        assert.deepEqual(
          updateBindings.map((binding) => binding.keystrokes),
          ["alt-enter"],
        );
      } finally {
        lumine.keymaps.removeBindingsFromSource(keymapPath);
      }
    });

    for (const altKey of [false, true]) {
      it(`confirms the focused rename input ${altKey ? "with" : "without"} reference updates through its keymap`, async (t) => {
        const keymapPath = path.join(__dirname, "../..", "keymaps", "main.json");
        lumine.keymaps.loadKeymap(keymapPath);
        try {
          const source = fixture("source.py", "content");
          const destination = path.join(projectPath, "source.ipy");
          const willMove = t.mock.fn(async () => true);
          const completed = deferred();
          const dialog = track(
            new MoveDialog(source, {
              willMove,
              onMove: () => completed.resolve(),
            }),
          );
          dialog.attach();
          dialog.miniEditor.setText("source.ipy");
          dialog.miniEditor.element.focus();
          assert.equal(dialog.miniEditor.element.contains(document.activeElement), true);
          const event = new KeyboardEvent("keydown", {
            key: "Enter",
            altKey,
            bubbles: true,
            cancelable: true,
          });
          Object.defineProperty(event, "target", { get: () => dialog.miniEditor.element });
          Object.defineProperty(event, "path", { get: () => [dialog.miniEditor.element] });

          lumine.keymaps.handleKeyboardEvent(event);
          await completed.promise;

          assert.ok(
            ((calls, expected) =>
              calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
              willMove.mock.calls,
              [
                {
                  initialPath: source,
                  newPath: destination,
                  updateReferences: altKey,
                  signal: willMove.mock.calls.at(-1).arguments[0].signal,
                },
              ],
            ),
          );
          assert.equal(fs.existsSync(source), false);
          assert.equal(fs.readFileSync(destination, "utf8"), "content");
        } finally {
          lumine.keymaps.removeBindingsFromSource(keymapPath);
        }
      });
    }

    it("does not bind reference confirmation in add or duplicate dialogs", () => {
      const keymapPath = path.join(__dirname, "../..", "keymaps", "main.json");
      lumine.keymaps.loadKeymap(keymapPath);
      try {
        const source = fixture("source.py");
        for (const dialog of [
          track(new AddDialog(projectPath, true)),
          track(new AddDialog(projectPath, false)),
          track(new CopyDialog(source, {})),
        ]) {
          dialog.attach();
          assert.deepEqual(
            lumine.keymaps.findKeyBindings({
              target: dialog.miniEditor.element,
              command: "tree-view:confirm-and-update-references",
            }),
            [],
          );
          dialog.close();
        }
      } finally {
        lumine.keymaps.removeBindingsFromSource(keymapPath);
      }
    });
  });
});

const fs = require("fs");
const os = require("os");
const path = require("path");
const fsCompat = require("../lib/fs-compat");
const AddDialog = require("../lib/add-dialog");
const MoveDialog = require("../lib/move-dialog");
const CopyDialog = require("../lib/copy-dialog");
const FileOperationEvents = require("../lib/file-operation-events");

describe("TreeView dialogs", () => {
  let originalProjectPaths;
  let projectPath;
  let dialogs;

  beforeEach(() => {
    originalProjectPaths = lumine.project.getPaths();
    projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-view-dialog-")));
    lumine.project.setPaths([projectPath]);
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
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
    async function referenceStage() {
      const editor = await lumine.workspace.open();
      editor.setText("original reference");
      return {
        editor,
        commit: jasmine.createSpy("commit").and.callFake(({ isCurrent }) => {
          if (!isCurrent()) return false;
          editor.setText("updated reference");
          return true;
        }),
        dispose: jasmine.createSpy("dispose"),
      };
    }

    for (const changedQuery of [false, true]) {
      it(`discards a late reference preparation after ${changedQuery ? "the query changes" : "cancellation"}`, async () => {
        const source = fixture("source.py", "content");
        const gate = deferred();
        const events = new FileOperationEvents();
        const preparation = await referenceStage();
        const will = jasmine.createSpy("will").and.returnValue(gate.promise);
        events.on("willRename", will);
        const dialog = track(
          new MoveDialog(source, {
            willMove: (payload) => events.will("willRename", payload),
          }),
        );
        dialog.attach();
        dialog.miniEditor.setText("source.ipy");
        const confirmation = dialog.confirm({ updateReferences: true });
        const signal = will.calls.mostRecent().args[0].signal;

        if (changedQuery) dialog.miniEditor.setText("different.ipy");
        else dialog.cancel();
        await confirmation;
        gate.resolve(preparation);
        await conditionPromise(() => preparation.dispose.calls.count() === 1);

        expect(signal.aborted).toBe(true);
        expect(preparation.commit).not.toHaveBeenCalled();
        expect(preparation.editor.getText()).toBe("original reference");
        expect(fs.readFileSync(source, "utf8")).toBe("content");
        expect(fs.existsSync(path.join(projectPath, "source.ipy"))).toBe(false);
        expect(dialog.closed).toBe(!changedQuery);
      });
    }

    it("leaves reference buffers unchanged when a later guard vetoes", async () => {
      const source = fixture("source.py", "content");
      const preparation = await referenceStage();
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

      expect(preparation.commit).not.toHaveBeenCalled();
      expect(preparation.dispose).toHaveBeenCalledTimes(1);
      expect(preparation.editor.getText()).toBe("original reference");
      expect(fs.existsSync(source)).toBe(true);
      expect(fs.existsSync(path.join(projectPath, "source.ipy"))).toBe(false);
    });

    it("disposes reference preparation if the destination changes before operation start", async () => {
      const source = fixture("source.py", "content");
      const destination = path.join(projectPath, "source.ipy");
      const preparation = await referenceStage();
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

      expect(preparation.commit).not.toHaveBeenCalled();
      expect(preparation.dispose).toHaveBeenCalledTimes(1);
      expect(preparation.editor.getText()).toBe("original reference");
      expect(fs.readFileSync(source, "utf8")).toBe("content");
      expect(fs.readFileSync(destination, "utf8")).toBe("claimed");
    });

    for (const kind of ["create", "copy", "move"]) {
      it(`closes and locks the ${kind} dialog before committing accepted preparation`, async () => {
        const source = fixture("source.txt", "content");
        const destination = path.join(projectPath, "target.txt");
        const preparation = await referenceStage();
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
        preparation.commit.and.callFake(({ isCurrent }) => {
          expect(dialog.closed).toBe(true);
          expect(signal.aborted).toBe(false);
          dialog.cancel();
          expect(signal.aborted).toBe(false);
          expect(isCurrent()).toBe(true);
          expect(fs.existsSync(destination)).toBe(false);
          preparation.editor.setText("updated reference");
          return true;
        });
        dialog.attach();
        dialog.miniEditor.setText("target.txt");

        await dialog.confirm();

        expect(preparation.commit).toHaveBeenCalledTimes(1);
        expect(preparation.dispose).toHaveBeenCalledTimes(1);
        expect(preparation.editor.getText()).toBe("updated reference");
        expect(fs.existsSync(destination)).toBe(true);
        expect(fs.existsSync(source)).toBe(kind !== "move");
      });
    }

    it("cancels a move when the destination parent is replaced before references commit", async () => {
      const source = fixture("source.txt", "original");
      const parent = path.join(projectPath, "destination");
      fs.mkdirSync(parent);
      const preparation = await referenceStage();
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

      expect(preparation.commit).not.toHaveBeenCalled();
      expect(preparation.dispose).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(source, "utf8")).toBe("original");
      expect(fs.readdirSync(parent)).toEqual([]);
    });

    it("invalidates an awaiting commit after the project changes away and back", async () => {
      const source = fixture("source.txt", "original");
      const preparation = await referenceStage();
      const gate = deferred();
      preparation.commit.and.callFake(async ({ isCurrent }) => {
        await gate.promise;
        if (!isCurrent()) return false;
        preparation.editor.setText("stale");
        return true;
      });
      const dialog = track(new CopyDialog(source, { willCopy: () => preparation }));
      dialog.attach();
      dialog.miniEditor.setText("copy.txt");
      const done = dialog.confirm();
      await conditionPromise(() => preparation.commit.calls.count() === 1);
      lumine.project.setPaths([]);
      lumine.project.setPaths([projectPath]);
      gate.resolve();
      await done;
      expect(preparation.editor.getText()).toBe("original reference");
      expect(preparation.dispose).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.join(projectPath, "copy.txt"))).toBe(false);
    });

    it("keeps the path guard live during an asynchronous commit", async () => {
      const source = fixture("source.py", "content");
      const destination = path.join(projectPath, "source.ipy");
      const preparation = await referenceStage();
      const gate = deferred();
      preparation.commit.and.callFake(async ({ isCurrent }) => {
        await gate.promise;
        if (!isCurrent()) return false;
        preparation.editor.setText("updated reference");
        return true;
      });
      const dialog = track(new MoveDialog(source, { willMove: () => preparation }));
      dialog.attach();
      dialog.miniEditor.setText("source.ipy");
      const confirmation = dialog.confirm({ updateReferences: true });
      await conditionPromise(() => preparation.commit.calls.count() === 1);
      fs.writeFileSync(destination, "claimed");
      gate.resolve();

      await confirmation;

      expect(preparation.editor.getText()).toBe("original reference");
      expect(preparation.dispose).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(source, "utf8")).toBe("content");
      expect(fs.readFileSync(destination, "utf8")).toBe("claimed");
    });
  });

  describe("AddDialog", () => {
    it("does not create a path when a will listener refuses it", async () => {
      const target = path.join(projectPath, "refused.txt");
      const willCreate = jasmine.createSpy("willCreate").and.resolveTo(false);
      const dialog = track(new AddDialog(projectPath, true, { willCreate }));
      dialog.attach();
      dialog.miniEditor.setText("refused.txt");

      await dialog.confirm();

      expect(willCreate).toHaveBeenCalledWith({
        paths: [target],
        entries: [{ path: target, isDirectory: false }],
        signal: willCreate.calls.mostRecent().args[0].signal,
      });
      expect(fs.existsSync(target)).toBe(false);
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

      expect(fs.existsSync(target)).toBe(false);
    });

    it("does not truncate a file created while its will listener runs", async () => {
      const target = path.join(projectPath, "claimed.txt");
      const didCreate = jasmine.createSpy("didCreate");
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

      expect(fs.readFileSync(target, "utf8")).toBe("claimed");
      expect(didCreate).not.toHaveBeenCalled();
      expect(dialog.inputDialog.getStatus().message).toContain("already exists");
    });

    it("does not claim a directory created while its will listener runs", async () => {
      const target = path.join(projectPath, "claimed");
      const didCreate = jasmine.createSpy("didCreate");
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

      expect(fs.statSync(target).isDirectory()).toBe(true);
      expect(didCreate).not.toHaveBeenCalled();
      expect(dialog.inputDialog.getStatus().message).toContain("already exists");
    });

    it("renders the prompt in the header and creates a file", () => {
      const dialog = track(new AddDialog(projectPath, true));
      dialog.attach();

      const header = dialog.inputDialog.getElement().querySelector("label.icon");
      expect(header.textContent).toContain("file");
      expect(dialog.inputDialog.getInfoMessage()).toContain("relative to the project root");

      let created = null;
      dialog.onDidCreateFile((event) => (created = event));
      dialog.miniEditor.setText("newfile.txt");
      dialog.confirm();

      expect(created.path).toBe(path.join(projectPath, "newfile.txt"));
      expect(fs.existsSync(created.path)).toBe(true);
    });

    it("creates the file without asking for it to be opened", () => {
      const dialog = track(new AddDialog(projectPath, true));
      dialog.attach();

      let created = null;
      dialog.onDidCreateFile((event) => (created = event));
      dialog.miniEditor.setText("closed.txt");
      dialog.confirm();

      expect(created.open).toBe(false);
      expect(fs.existsSync(path.join(projectPath, "closed.txt"))).toBe(true);
    });

    it("asks for the file to be opened when the confirm is the open variant", async () => {
      const dialog = track(new AddDialog(projectPath, true));
      dialog.attach();

      let created = null;
      dialog.onDidCreateFile((event) => (created = event));
      dialog.miniEditor.setText("opened.txt");
      await lumine.commands.dispatch(dialog.miniEditor.element, "tree-view:confirm-and-open");

      expect(created.open).toBe(true);
      expect(fs.existsSync(path.join(projectPath, "opened.txt"))).toBe(true);
    });

    it("creates the file and requests Launcher through the focused input's Alt+Enter binding", async () => {
      const keymapPath = path.join(__dirname, "..", "keymaps", "main.json");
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

        expect(await created.promise).toEqual({
          path: path.join(projectPath, "choose.txt"),
          open: true,
          openViaLauncher: true,
        });
        expect(fs.readFileSync(path.join(projectPath, "choose.txt"), "utf8")).toBe("");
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

        expect(dialog.miniEditor.getText()).toBe(initialText);
        expect(dialog.miniEditor.getSelectedText()).toBe("");
        expect(dialog.miniEditor.getCursorBufferPosition()).toEqual([0, initialText.length]);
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
      expect(status.type).toBe("error");
      expect(status.message).toContain("already exists");
    });

    it("clears the error once the name changes", async () => {
      fixture("exists.txt");
      const dialog = track(new AddDialog(projectPath, true));
      dialog.attach();
      dialog.miniEditor.setText("exists.txt");
      dialog.confirm();
      await lumine.views.getNextUpdatePromise();
      expect(dialog.inputDialog.getStatus()).not.toBeNull();

      dialog.miniEditor.setText("fresh.txt");
      await lumine.views.getNextUpdatePromise();
      expect(dialog.inputDialog.getStatus()).toBeNull();
    });
  });

  describe("MoveDialog", () => {
    function selectionOf(source) {
      const dialog = track(new MoveDialog(source, {}));
      dialog.attach();
      return dialog.miniEditor.getSelectedText();
    }

    it("selects the base name and leaves the last extension alone", () => {
      expect(selectionOf(fixture("old.txt"))).toBe("old");
      expect(selectionOf(fixture("dialog.spec.js"))).toBe("dialog.spec");
      expect(selectionOf(fixture("archive.tar.gz"))).toBe("archive.tar");
    });

    it("selects the whole name when there is no extension to preserve", () => {
      expect(selectionOf(fixture("Makefile"))).toBe("Makefile");
      expect(selectionOf(fixture(".gitignore"))).toBe(".gitignore");

      const directory = path.join(projectPath, "v1.2");
      fs.mkdirSync(directory);
      expect(selectionOf(directory)).toBe("v1.2");
    });

    it("selects the base name only, not the directory prefix", () => {
      const source = fixture(`nested${path.sep}old.txt`);
      const dialog = track(new MoveDialog(source, {}));
      dialog.attach();

      expect(dialog.miniEditor.getText()).toBe(`nested${path.sep}old.txt`);
      expect(dialog.miniEditor.getSelectedBufferRange()).toEqual([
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
      expect(fs.existsSync(source)).toBe(false);
      expect(fs.existsSync(destination)).toBe(true);
      expect(moved).toEqual({ initialPath: source, newPath: destination, open: false });
    });

    for (const [command, updateReferences, open] of [
      ["core:confirm", false, false],
      ["tree-view:confirm-and-open", false, true],
      ["tree-view:confirm-and-update-references", true, false],
    ]) {
      it(`requests reference updates only through its separate action (${command})`, async () => {
        const source = fixture("old.py", "content");
        const destination = path.join(projectPath, "renamed.ipy");
        const willMove = jasmine.createSpy("willMove").and.resolveTo(true);
        const onMove = jasmine.createSpy("onMove");
        const dialog = track(new MoveDialog(source, { willMove, onMove }));
        dialog.attach();
        dialog.miniEditor.setText("renamed.ipy");

        await lumine.commands.dispatch(dialog.miniEditor.element, command);
        await dialog.confirmPromise;

        expect(willMove).toHaveBeenCalledWith({
          initialPath: source,
          newPath: destination,
          updateReferences,
          signal: willMove.calls.mostRecent().args[0].signal,
        });
        expect(fs.existsSync(source)).toBe(false);
        expect(fs.readFileSync(destination, "utf8")).toBe("content");
        expect(onMove).toHaveBeenCalledWith({ initialPath: source, newPath: destination, open });
      });
    }

    it("keeps ordinary confirmation primary and exposes reference updates for directories too", () => {
      const directory = path.join(projectPath, "folder");
      fs.mkdirSync(directory);
      const dialog = track(new MoveDialog(directory, {}));
      dialog.attach();
      const actions = dialog.inputDialog.getActions();

      expect(actions.find((action) => action.primary).command).toBe("tree-view:confirm");
      expect(
        actions.some((action) => action.command === "tree-view:confirm-and-update-references"),
      ).toBe(true);
    });

    it("does not move an entry when a will listener refuses it", async () => {
      const source = fixture("old.txt", "content");
      const willMove = jasmine.createSpy("willMove").and.resolveTo(false);
      const dialog = track(new MoveDialog(source, { willMove }));
      dialog.attach();
      dialog.miniEditor.setText("renamed.txt");

      await dialog.confirm();

      expect(willMove).toHaveBeenCalledWith({
        initialPath: source,
        newPath: path.join(projectPath, "renamed.txt"),
        updateReferences: false,
        signal: willMove.calls.mostRecent().args[0].signal,
      });
      expect(fs.existsSync(source)).toBe(true);
      expect(fs.existsSync(path.join(projectPath, "renamed.txt"))).toBe(false);
    });

    it("does not move an entry after the dialog is cancelled while its will listener runs", async () => {
      const gate = deferred();
      const source = fixture("old.txt", "content");
      const move = jasmine.createSpy("move");
      const dialog = track(new MoveDialog(source, { move, willMove: () => gate.promise }));
      dialog.attach();
      dialog.miniEditor.setText("renamed.txt");

      const confirmation = dialog.confirm();
      dialog.inputDialogHost.cancel();
      gate.resolve(true);
      await confirmation;

      expect(move).not.toHaveBeenCalled();
      expect(fs.existsSync(source)).toBe(true);
    });

    it("revalidates the destination after its will listener runs", async () => {
      const source = fixture("old.txt", "content");
      const destination = path.join(projectPath, "renamed.txt");
      const move = jasmine.createSpy("move");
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

      expect(move).not.toHaveBeenCalled();
      expect(fs.readFileSync(destination, "utf8")).toBe("claimed");
      expect(fs.existsSync(source)).toBe(true);
    });

    it("asks for the moved file to be opened when the confirm is the open variant", async () => {
      const source = fixture("old.txt", "content");
      let moved = null;
      const dialog = track(new MoveDialog(source, { onMove: (event) => (moved = event) }));
      dialog.attach();
      dialog.miniEditor.setText("renamed.txt");
      await dialog.confirm({ open: true });

      expect(moved).toEqual({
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
      expect(
        dialog.inputDialog
          .getActions()
          .some((action) => action.command === "tree-view:confirm-and-update-references"),
      ).toBe(false);
      dialog.close();
    }
  });

  describe("CopyDialog", () => {
    function makeCopyDialog(source, onCopy) {
      return track(new CopyDialog(source, { onCopy: onCopy || (() => {}) }));
    }

    it("keeps failed directory copy paths and the nested file error below a short heading", async () => {
      const source = path.join(projectPath, "[20260616] project", "[f] source");
      const destination = path.join(projectPath, "[20260616] project", "[f] destination");
      fs.mkdirSync(source, { recursive: true });
      const childName = "[c] main.cdb";
      const error = new Error(
        `ENOSPC: no space left on device, copyfile '${path.join(source, childName)}' -> '${path.join(destination, childName)}'`,
      );
      const copy = jasmine.createSpy("copy").and.rejectWith(error);
      const onCopy = jasmine.createSpy("onCopy");
      const onCopyFailed = jasmine.createSpy("onCopyFailed");
      spyOn(lumine.notifications, "addWarning");
      const dialog = track(new CopyDialog(source, { copy, onCopy, onCopyFailed }));
      dialog.attach();
      dialog.miniEditor.setText(destination);

      await dialog.confirm();

      expect(copy).toHaveBeenCalledOnceWith(source, destination);
      expect(onCopy).not.toHaveBeenCalled();
      expect(onCopyFailed).toHaveBeenCalledOnceWith({ initialPath: source, newPath: destination });
      expect(lumine.notifications.addWarning).toHaveBeenCalledOnceWith("Failed to copy", {
        detail: `Source: ${source}\nDestination: ${destination}\n\n${error.message}`,
        dismissable: true,
      });
      expect(dialog.closed).toBe(true);
    });

    it("renders no checkboxes", () => {
      const dialog = makeCopyDialog(fixture("a.txt", "hi"));
      dialog.attach();

      expect(dialog.inputDialog.getElement().querySelector(".input-dialog-checkboxes")).toBeNull();
    });

    it("duplicates the entry and reports the copy without opening it", async () => {
      // Run the copy callback synchronously so the decision not to open is
      // testable without depending on real async filesystem timing.
      spyOn(fsCompat, "copy").and.callFake((source, destination, callback) => callback());
      spyOn(lumine.workspace, "open").and.returnValue(Promise.resolve());

      let copied = null;
      const dialog = makeCopyDialog(fixture("a.txt", "hi"), (event) => (copied = event));
      dialog.attach();
      dialog.miniEditor.setText("b.txt");
      await dialog.onConfirm(dialog.miniEditor.getText());

      expect(fsCompat.copy).toHaveBeenCalled();
      expect(copied.newPath).toBe(path.join(projectPath, "b.txt"));
      expect(copied.open).toBe(false);
      expect(lumine.workspace.open).not.toHaveBeenCalled();
    });

    it("does not copy an entry when a will listener refuses it", async () => {
      const source = fixture("a.txt", "hi");
      const copy = jasmine.createSpy("copy");
      const dialog = track(
        new CopyDialog(source, {
          copy,
          willCopy: jasmine.createSpy("willCopy").and.resolveTo(false),
        }),
      );
      dialog.attach();
      dialog.miniEditor.setText("b.txt");

      await dialog.confirm();

      expect(copy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(projectPath, "b.txt"))).toBe(false);
    });

    it("does not copy an entry after the dialog is cancelled while its will listener runs", async () => {
      const gate = deferred();
      const source = fixture("a.txt", "hi");
      const copy = jasmine.createSpy("copy");
      const dialog = track(new CopyDialog(source, { copy, willCopy: () => gate.promise }));
      dialog.attach();
      dialog.miniEditor.setText("b.txt");

      const confirmation = dialog.confirm();
      dialog.inputDialogHost.cancel();
      gate.resolve(true);
      await confirmation;

      expect(copy).not.toHaveBeenCalled();
    });

    it("runs only the first confirm variant while its will listener is pending", async () => {
      const gate = deferred();
      const source = fixture("a.txt", "hi");
      const copy = jasmine.createSpy("copy").and.resolveTo();
      const onCopy = jasmine.createSpy("onCopy");
      const dialog = track(new CopyDialog(source, { copy, onCopy, willCopy: () => gate.promise }));
      dialog.attach();
      dialog.miniEditor.setText("b.txt");

      const confirmation = dialog.confirm();
      expect(dialog.confirm({ open: true })).toBe(confirmation);
      gate.resolve(true);
      await confirmation;

      expect(copy).toHaveBeenCalledTimes(1);
      expect(onCopy).toHaveBeenCalledWith({
        initialPath: source,
        newPath: path.join(projectPath, "b.txt"),
        open: false,
      });
    });

    it("revalidates the destination after its will listener runs", async () => {
      const source = fixture("a.txt", "hi");
      const destination = path.join(projectPath, "b.txt");
      const copy = jasmine.createSpy("copy");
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

      expect(copy).not.toHaveBeenCalled();
      expect(fs.readFileSync(destination, "utf8")).toBe("claimed");
    });

    it("asks for the duplicate to be opened when the confirm is the open variant", async () => {
      spyOn(fsCompat, "copy").and.callFake((source, destination, callback) => callback());

      let copied = null;
      const dialog = makeCopyDialog(fixture("a.txt", "hi"), (event) => (copied = event));
      dialog.attach();
      dialog.miniEditor.setText("b.txt");
      await dialog.confirm({ open: true });

      expect(copied.open).toBe(true);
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
      expect(dialog.miniEditor.getSelectedText()).toBe("dialog.spec");

      expect(await selectName(dialog)).toBe("dialog.spec.js");
      expect(await selectName(dialog)).toBe("dialog.spec");
      expect(await selectName(dialog)).toBe("dialog.spec.js");
    });

    it("never reaches past the last separator into the directory prefix", async () => {
      const dialog = track(new MoveDialog(fixture(`nested${path.sep}old.txt`), {}));
      dialog.attach();

      expect(await selectName(dialog)).toBe("old.txt");
      expect(await selectName(dialog)).toBe("old");
    });

    it("stays on the whole name when there is no extension to leave out", async () => {
      const directory = path.join(projectPath, "v1.2");
      fs.mkdirSync(directory);
      const dialog = track(new CopyDialog(directory, { onCopy: () => {} }));
      dialog.attach();

      expect(await selectName(dialog)).toBe("v1.2");
      expect(await selectName(dialog)).toBe("v1.2");
    });

    it("selects the name typed into an add dialog", async () => {
      const file = track(new AddDialog(projectPath, true));
      file.attach();
      file.miniEditor.insertText("new.txt");
      expect(await selectName(file)).toBe("new.txt");
      expect(await selectName(file)).toBe("new");

      const folder = track(new AddDialog(projectPath, false));
      folder.attach();
      folder.miniEditor.insertText("v1.2");
      expect(await selectName(folder)).toBe("v1.2");
      expect(await selectName(folder)).toBe("v1.2");
    });

    it("resolves its keystroke at the mini editor the dialog focuses", () => {
      const keymapPath = path.join(__dirname, "..", "keymaps", "main.json");
      lumine.keymaps.loadKeymap(keymapPath);
      try {
        const dialog = track(new MoveDialog(fixture("old.txt"), {}));
        dialog.attach();

        const bindings = lumine.keymaps.findKeyBindings({
          target: dialog.miniEditor.element,
          command: "tree-view:select-name",
        });
        expect(bindings.map((binding) => binding.keystrokes)).toEqual(["f2"]);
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
      expect(action.name).toBe("Select Name");
      expect(action.description).toContain("base name");
    });
  });

  describe("confirming with and without opening", () => {
    function actionCommands(dialog) {
      return dialog.inputDialog.getAvailableActions().map((action) => action.command);
    }

    it("offers Launcher confirmation only when creating a new file", () => {
      const keymapPath = path.join(__dirname, "..", "keymaps", "main.json");
      lumine.keymaps.loadKeymap(keymapPath);
      const command = "tree-view:confirm-and-open-via-launcher";
      try {
        const file = track(new AddDialog(projectPath, true));
        file.attach();
        expect(actionCommands(file)).toContain(command);
        expect(
          lumine.keymaps
            .findKeyBindings({ target: file.miniEditor.element, command })
            .map((binding) => binding.keystrokes),
        ).toEqual(["alt-enter"]);
        for (const dialog of [
          track(new AddDialog(projectPath, false)),
          track(new CopyDialog(fixture("copy.txt"), {})),
          track(new MoveDialog(fixture("move.txt"), {})),
        ]) {
          dialog.attach();
          expect(actionCommands(dialog)).not.toContain(command);
          expect(
            lumine.keymaps.findKeyBindings({ target: dialog.miniEditor.element, command }),
          ).toEqual([]);
        }
      } finally {
        lumine.keymaps.removeBindingsFromSource(keymapPath);
      }
    });

    it("lists ordinary confirmation, opening and reference updates as separate actions", () => {
      const dialog = track(new MoveDialog(fixture("old.txt"), {}));
      dialog.attach();

      expect(actionCommands(dialog)).toEqual([
        "tree-view:confirm",
        "tree-view:confirm-and-open",
        "tree-view:confirm-and-update-references",
        "tree-view:select-name",
      ]);

      const actions = dialog.inputDialog.getAvailableActions();
      const open = actions.find((action) => action.command === "tree-view:confirm-and-open");
      expect(open.name).toBe("Confirm And Open");
      expect(open.description).toContain("open the file");
      const plain = actions.find((action) => action.command === "tree-view:confirm");
      expect(plain.name).toBe("Confirm");
      expect(plain.description).toContain("closed");
    });

    it("keeps primary confirmation where the dialog names a directory", () => {
      const folder = track(new AddDialog(projectPath, false));
      folder.attach();
      expect(actionCommands(folder)).toEqual(["tree-view:confirm", "tree-view:select-name"]);
      expect(folder.inputDialog.getAvailableActions()[0].primary).toBe(true);

      const directory = path.join(projectPath, "nested");
      fs.mkdirSync(directory);
      const rename = track(new MoveDialog(directory, {}));
      rename.attach();
      expect(actionCommands(rename)).toEqual([
        "tree-view:confirm",
        "tree-view:confirm-and-update-references",
        "tree-view:select-name",
      ]);
    });

    it("resolves its keystroke at the mini editor the dialog focuses", () => {
      const keymapPath = path.join(__dirname, "..", "keymaps", "main.json");
      lumine.keymaps.loadKeymap(keymapPath);
      try {
        const dialog = track(new MoveDialog(fixture("old.txt"), {}));
        dialog.attach();

        const bindings = lumine.keymaps.findKeyBindings({
          target: dialog.miniEditor.element,
          command: "tree-view:confirm-and-open",
        });
        expect(bindings.map((binding) => binding.keystrokes)).toEqual(["shift-enter"]);
        const updateBindings = lumine.keymaps.findKeyBindings({
          target: dialog.miniEditor.element,
          command: "tree-view:confirm-and-update-references",
        });
        expect(updateBindings.map((binding) => binding.keystrokes)).toEqual(["alt-enter"]);
      } finally {
        lumine.keymaps.removeBindingsFromSource(keymapPath);
      }
    });

    for (const altKey of [false, true]) {
      it(`confirms the focused rename input ${altKey ? "with" : "without"} reference updates through its keymap`, async () => {
        const keymapPath = path.join(__dirname, "..", "keymaps", "main.json");
        lumine.keymaps.loadKeymap(keymapPath);
        try {
          const source = fixture("source.py", "content");
          const destination = path.join(projectPath, "source.ipy");
          const willMove = jasmine.createSpy("willMove").and.resolveTo(true);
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
          expect(dialog.miniEditor.element.contains(document.activeElement)).toBe(true);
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

          expect(willMove).toHaveBeenCalledWith({
            initialPath: source,
            newPath: destination,
            updateReferences: altKey,
            signal: willMove.calls.mostRecent().args[0].signal,
          });
          expect(fs.existsSync(source)).toBe(false);
          expect(fs.readFileSync(destination, "utf8")).toBe("content");
        } finally {
          lumine.keymaps.removeBindingsFromSource(keymapPath);
        }
      });
    }

    it("does not bind reference confirmation in add or duplicate dialogs", () => {
      const keymapPath = path.join(__dirname, "..", "keymaps", "main.json");
      lumine.keymaps.loadKeymap(keymapPath);
      try {
        const source = fixture("source.py");
        for (const dialog of [
          track(new AddDialog(projectPath, true)),
          track(new AddDialog(projectPath, false)),
          track(new CopyDialog(source, {})),
        ]) {
          dialog.attach();
          expect(
            lumine.keymaps.findKeyBindings({
              target: dialog.miniEditor.element,
              command: "tree-view:confirm-and-update-references",
            }),
          ).toEqual([]);
          dialog.close();
        }
      } finally {
        lumine.keymaps.removeBindingsFromSource(keymapPath);
      }
    });
  });
});

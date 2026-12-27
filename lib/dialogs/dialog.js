const { CompositeDisposable, Emitter, Range, Point } = require("lumine");
const path = require("path");
const fs = require("../operations/fs-compat");

module.exports = class Dialog {
  constructor(param) {
    if (param == null) {
      param = {};
    }
    const {
      initialPath,
      select,
      isDirectory,
      iconClass,
      prompt,
      info,
      allowReferenceUpdates,
      allowLauncherOpening,
    } = param;
    this.emitter = new Emitter();
    this.disposables = new CompositeDisposable();
    this.isDirectory = isDirectory;
    this.initialQuery = initialPath;
    this.closed = false;
    this.confirmPromise = null;
    this.confirmController = null;
    this.operationStarted = false;

    // The prompt renders above the input as an icon label.
    this.promptText = document.createElement("label");
    this.promptText.classList.add("icon");
    if (iconClass) {
      this.promptText.classList.add(iconClass);
    }
    this.promptText.textContent = prompt;

    const commands = {
      "tree-view:confirm": {
        description: isDirectory
          ? "Confirm the dialog with the resulting folder path."
          : "Confirm the dialog and leave the file at the resulting path closed.",
        didDispatch: () => this.confirm(),
      },
      "tree-view:select-name": {
        description: "Select the whole name, or the base name when it is already selected.",
        didDispatch: () => this.selectName(),
      },
    };
    const actions = [
      {
        command: "tree-view:confirm",
        context: "dialog",
        primary: true,
        // Path validation may leave the prompt open. The concrete dialog
        // closes itself only once its filesystem operation can proceed.
        disposition: "stay",
        dispatch: "local",
      },
    ];
    if (!isDirectory) {
      commands["tree-view:confirm-and-open"] = {
        description: "Confirm the dialog and open the file at the resulting path.",
        didDispatch: () => this.confirm({ open: true }),
      };
      actions.push({
        command: "tree-view:confirm-and-open",
        context: "dialog",
        disposition: "stay",
        dispatch: "local",
      });
    }
    if (allowLauncherOpening) {
      commands["tree-view:confirm-and-open-via-launcher"] = {
        description: "Create the file and choose how to open it with Launcher.",
        didDispatch: () => this.confirm({ openViaLauncher: true }),
      };
      actions.push({
        command: "tree-view:confirm-and-open-via-launcher",
        context: "dialog",
        disposition: "stay",
        dispatch: "local",
      });
    }
    if (allowReferenceUpdates) {
      commands["tree-view:confirm-and-update-references"] = {
        description: "Rename the entry and ask language servers to update its references.",
        didDispatch: () => this.confirm({ updateReferences: true }),
      };
      actions.push({
        command: "tree-view:confirm-and-update-references",
        context: "dialog",
        disposition: "stay",
        dispatch: "local",
      });
    }
    actions.push({
      command: "tree-view:select-name",
      context: "dialog",
      disposition: "stay",
      dispatch: "local",
    });

    this.inputDialogHost = lumine.workspace.addInputDialog(
      {
        maxQueryLength: 32768,
        headerElement: this.promptText,
        infoMessage: info,
        commands,
        actions,
      },
      {
        className: [
          "tree-view-dialog",
          allowReferenceUpdates && "reference-updates",
          allowLauncherOpening && "launcher-opening",
        ]
          .filter(Boolean)
          .join(" "),
      },
    );
    this.inputDialog = this.inputDialogHost.getModel();
    this.miniEditor = this.inputDialog.getQueryEditor();
    this.disposables.add(
      this.inputDialogHost.onDidCancel(() => this.cancel()),
      this.miniEditor.onDidChange(() => {
        if (!this.operationStarted) this.confirmController?.abort();
      }),
    );

    if (select) {
      // Open on the base name, so a rename types over the name and leaves the
      // directory prefix and the extension alone.
      this.selectionRange = this.nameRanges(initialPath)?.baseName ?? Range(Point.ZERO, Point.ZERO);
    } else {
      // InputDialog selects the full query when it opens. Add dialogs keep
      // their seeded directory prefix and append the new name at its end.
      const cursor = Point(0, initialPath.length);
      this.selectionRange = Range(cursor, cursor);
    }
  }

  /**
   * The two ranges the name in the input spans: `name` is everything after the
   * last separator, `baseName` is that without its extension. The extension is
   * the last one — `dialog.spec.js` renames as `dialog.spec`, not as `dialog` —
   * and a leading dot belongs to the name, so `.gitignore` has none. Neither
   * does a directory, which makes the two ranges equal for one.
   * @returns {Object} `{name, baseName}` buffer ranges on the single line
   */
  nameRanges(text) {
    if (text === undefined) {
      if (!this.inputDialog.getQueryStatus().available) return null;
      text = this.miniEditor.getText();
    }
    if (text.length > 32768) return null;
    // `path.sep` alone would miss a Windows path typed with forward slashes,
    // and on POSIX both lookups are the same one.
    const start = Math.max(text.lastIndexOf(path.sep), text.lastIndexOf("/")) + 1;
    const extension = this.isDirectory ? "" : path.extname(text.slice(start));
    return {
      name: Range(Point(0, start), Point(0, text.length)),
      baseName: Range(Point(0, start), Point(0, text.length - extension.length)),
    };
  }

  /**
   * Selects the whole name, extension included, and selects the base name
   * instead when the whole name is already selected — so the key that opens
   * the dialog also cycles what the next keystroke replaces. A name with no
   * extension has one state and stays on it.
   */
  selectName() {
    const ranges = this.nameRanges();
    if (!ranges) return;
    const { name, baseName } = ranges;
    const selected = this.miniEditor.getSelectedBufferRange();
    this.miniEditor.setSelectedBufferRange(selected.isEqual(name) ? baseName : name);
  }

  /**
   * Confirms with whatever the editor holds, saying whether whoever acts on
   * the new path should open it. `InputDialog#confirm` is that same text
   * handed to `onConfirm`, so this is the plain confirm with the flag added.
   * @param {Object} options - `{open, openViaLauncher, updateReferences}`, all false by default
   */
  confirm({ open = false, openViaLauncher = false, updateReferences = false } = {}) {
    if (this.closed) return Promise.resolve();
    if (this.confirmPromise) return this.confirmPromise;
    if (!this.inputDialog.getQueryStatus().available) return Promise.resolve(false);

    let resolveConfirm;
    let rejectConfirm;
    const pending = new Promise((resolve, reject) => {
      resolveConfirm = resolve;
      rejectConfirm = reject;
    });
    this.confirmPromise = pending;
    const controller = new AbortController();
    this.confirmController = controller;
    // Keep this lease through the reference commit. startOperation() closes
    // the UI before that promise settles and disposes its own subscriptions.
    const projectLease = lumine.project.onDidChangePaths(() => controller.abort());
    this.confirmQuery = this.miniEditor.getText();
    this.confirmRevision = this.miniEditor.getBuffer().getTextRevision();
    const clearPending = () => {
      projectLease.dispose();
      if (this.confirmPromise === pending) {
        this.confirmPromise = null;
        this.confirmController = null;
      }
    };
    pending.then(clearPending, clearPending);

    try {
      Promise.resolve(
        this.onConfirm(this.confirmQuery, {
          open: open || openViaLauncher,
          openViaLauncher,
          updateReferences,
          signal: controller.signal,
        }),
      ).then(resolveConfirm, rejectConfirm);
    } catch (error) {
      rejectConfirm(error);
    }
    return pending;
  }

  pathSnapshot(filePath) {
    // A missing destination can still be redirected by replacing its
    // parent while a will listener prepares reference edits.
    let anchor = filePath;
    let stat = fs.lstatSyncNoException(anchor);
    while (!stat) {
      const parent = path.dirname(anchor);
      if (parent === anchor) return null;
      anchor = parent;
      stat = fs.statSyncNoException(anchor);
    }
    return { anchor, dev: stat.dev, ino: stat.ino, isDirectory: stat.isDirectory() };
  }

  preparationIsCurrent(signal) {
    return (
      !signal?.aborted &&
      (this.operationStarted ||
        (!this.closed &&
          (!this.confirmController ||
            this.miniEditor.getBuffer().getTextRevision() === this.confirmRevision)))
    );
  }

  startOperation() {
    this.operationStarted = true;
    this.close();
  }

  finishOperation() {
    if (this.closed) this.emitter.dispose();
  }

  pathIsCurrent(filePath, snapshot) {
    const current = this.pathSnapshot(filePath);
    if (!current || !snapshot) return false;
    return (
      current.anchor === snapshot.anchor &&
      current.dev === snapshot.dev &&
      current.ino === snapshot.ino &&
      current.isDirectory === snapshot.isDirectory
    );
  }

  attach() {
    this.inputDialogHost.show({ query: this.initialQuery, selectQuery: false });
    this.miniEditor.setSelectedBufferRange(this.selectionRange);
    this.miniEditor.scrollToCursorPosition();
  }

  close() {
    if (this.closed) return;
    if (!this.operationStarted) this.confirmController?.abort();
    this.closed = true;
    if (!this.operationStarted) this.emitter.dispose();
    this.disposables.dispose();
    this.inputDialogHost.destroy();
    const activePane = lumine.workspace.getCenter().getActivePane();
    if (!activePane.isDestroyed()) {
      return activePane.activate();
    }
  }

  cancel() {
    this.close();
    document.querySelector(".tree-view")?.focus();
  }

  // The dialog clears the status itself on the next keystroke, so this only
  // ever has to raise one. It used to also flash an `error` class on the root
  // for 300ms, which nothing in this package or any theme ever styled.
  showError(message) {
    this.inputDialog.setStatus(message ? { type: "error", message } : null);
  }
};

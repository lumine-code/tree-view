const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");

describe("Tree View new file Launcher integration", () => {
  let main, launcher, tree, AddDialog, fsCompat, observeDialog, openLauncher, openWorkspace;
  let directory, temporary, previousPaths, pane, otherPane, first, second;
  let dialogs, leases, gates, passiveBeforeActivation;

  beforeEach(async (t) => {
    previousPaths = lumine.project.getPaths();
    for (const name of ["tree-view", "launcher"])
      if (lumine.packages.isPackageLoaded(name)) await lumine.packages.unloadPackage(name);
    temporary = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(temporary, "tree-new-file-launcher-")),
    );
    dialogs = [];
    leases = [];
    gates = [];
    lumine.project.setPaths([directory]);
    globalThis.attachToDOM(lumine.workspace.getElement());
    first = await lumine.workspace.open();
    pane = lumine.workspace.paneForItem(first);
    otherPane = pane.splitRight();
    second = await lumine.workspace.open(undefined, { pane: otherPane, pending: false });
    pane.activate();

    const pack = await lumine.packages.activatePackage("tree-view");
    main = pack.mainModule;
    const currentRequire = createRequire(path.join(pack.path, "package.json"));
    AddDialog = currentRequire("./lib/add-dialog");
    fsCompat = currentRequire("./lib/fs-compat");
    tree = main.getTreeViewInstance();
    await tree.show();
    passiveBeforeActivation =
      !lumine.packages.isPackageActive("launcher") && !main.launcher && !tree.launcher;
    launcher = (await lumine.packages.activatePackage("launcher")).mainModule;
    pane.activate();
    observeDialog = t.mock.method(tree, "observeOperationDialog");
    openLauncher = t.mock.method(main.launcher, "open");
    openWorkspace = t.mock.method(lumine.workspace, "open");
    t.mock.method(
      lumine.workspace.getMainWindow(),
      "showOpenDialog",
      ((value) => () => {
        return Promise.resolve(value);
      })({
        canceled: true,
        filePaths: [],
      }),
    );
  });

  afterEach(async () => {
    for (const dialog of dialogs) dialog.cancel();
    for (const gate of gates) gate.resolve(true);
    await Promise.allSettled(dialogs.map((dialog) => dialog.confirmPromise));
    for (const dialog of dialogs) await dialog.inputDialogHost.destroy();
    for (const lease of leases) lease.dispose();
    await lumine.packages.unloadPackage("launcher");
    await lumine.packages.unloadPackage("tree-view");
    for (const editor of lumine.workspace.getTextEditors())
      if (
        editor === first ||
        editor === second ||
        editor.getPath()?.startsWith(directory + path.sep)
      )
        editor.destroy();
    if (otherPane && !otherPane.isDestroyed()) await otherPane.destroy();
    lumine.project.setPaths(previousPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    if (path.dirname(fs.realpathSync.native(directory)) !== temporary)
      throw new Error("New file Launcher cleanup escaped the private temporary root");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function deferred() {
    let resolve;
    const promise = new Promise((done) => (resolve = done));
    const gate = { promise, resolve };
    gates.push(gate);
    return gate;
  }

  async function addFile(t, name) {
    await lumine.commands.dispatch(first.getElement(), "tree-view:add-file");
    const dialog = observeDialog.mock.calls.at(-1).arguments[0];
    dialogs.push(dialog);
    assert.equal(dialog instanceof AddDialog, true);
    await conditionPromise(() => dialog.inputDialogHost.isVisible());
    dialog.miniEditor.setText(name);
    t.mock.method(dialog, "confirm");
    return dialog;
  }

  function sendAltEnter(dialog) {
    const input = dialog.miniEditor.getElement();
    assert.equal(
      lumine.keymaps.findKeyBindings({ target: input, keystrokes: "alt-enter" })[0]?.command,
      "tree-view:confirm-and-open-via-launcher",
    );
    input.focus();
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "target", { get: () => input });
    Object.defineProperty(event, "path", { get: () => [input] });
    lumine.keymaps.handleKeyboardEvent(event);
  }

  async function altEnter(dialog) {
    const previousCalls = dialog.confirm.mock.callCount();
    sendAltEnter(dialog);
    await conditionPromise(() => dialog.confirm.mock.callCount() > previousCalls);
    return { confirmation: dialog.confirm.mock.calls.at(-1).result };
  }

  function expectNoOpening(filePath) {
    assert.equal(openLauncher.mock.callCount(), 0);
    assert.ok(launcher.pickers.size === 0);
    assert.equal(
      openWorkspace.mock.calls
        .map((call) => call.arguments)
        .some(([target]) => target === filePath),
      false,
    );
    assert.equal(lumine.workspace.getMainWindow().showOpenDialog.mock.callCount(), 0);
  }

  it("passively connects the real Launcher service to an already created tree", () => {
    assert.equal(passiveBeforeActivation, true);
    assert.notEqual(main.launcher, undefined);
    assert.equal(tree.launcher, main.launcher);
    assert.equal(typeof tree.launcher.open, "function");
  });

  it("creates once on repeated Alt+Enter and keeps the invocation pane through asynchronous preparation", async (t) => {
    const gate = deferred();
    const mockResult = gate.promise;
    const will = t.mock.fn(() => mockResult);
    const did = t.mock.fn();
    const operations = main.provideTreeViewFileOperations();
    leases.push(operations.onWillCreateFiles(will), operations.onDidCreateFiles(did));
    const filePath = path.join(directory, "chosen.txt");
    const write = t.mock.method(fsCompat, "writeFileSync");
    const dialog = await addFile(t, "chosen.txt");

    const { confirmation } = await altEnter(dialog);
    sendAltEnter(dialog);
    assert.equal(dialog.confirmPromise, confirmation);
    assert.equal(will.mock.callCount(), 1);
    otherPane.activate();
    assert.equal(lumine.workspace.getCenter().getActivePane(), otherPane);
    expectNoOpening(filePath);
    gate.resolve(true);
    await confirmation;
    await conditionPromise(() =>
      launcher.pickers.get(pane.getContainer().getWindow())?.host.isVisible(),
    );

    const picker = launcher.pickers.get(pane.getContainer().getWindow());
    assert.deepEqual(
      openLauncher.mock.calls.map((call) => call.arguments),
      [[{ path: filePath, pane }]],
    );
    assert.equal(picker.context.path, filePath);
    assert.equal(picker.context.pane, pane);
    assert.equal(
      picker.host
        .getModel()
        .getItems()
        .some((item) => item.id === "text-editor"),
      true,
    );
    assert.equal(
      write.mock.calls.map((call) => call.arguments).filter(([target]) => target === filePath)
        .length,
      1,
    );
    assert.equal(did.mock.callCount(), 1);
    assert.equal(fs.readFileSync(filePath, "utf8"), "");
    assert.equal(
      openWorkspace.mock.calls
        .map((call) => call.arguments)
        .some(([target]) => target === filePath),
      false,
    );
    assert.equal(lumine.workspace.getMainWindow().showOpenDialog.mock.callCount(), 0);

    await picker.host.getModel().confirmSelection();

    assert.equal(
      pane.getItems().some((item) => item.getPath?.() === filePath),
      true,
    );
    assert.equal(
      otherPane.getItems().some((item) => item.getPath?.() === filePath),
      false,
    );
    assert.equal(
      openWorkspace.mock.calls
        .map((call) => call.arguments)
        .find(([target]) => target === filePath)[1].opener,
      "text-editor",
    );
  });

  for (const changedQuery of [false, true])
    it(`discards a late preparation after ${changedQuery ? "the filename changes" : "cancellation"}`, async (t) => {
      const gate = deferred();
      const mockResult2 = gate.promise;
      const will = t.mock.fn(() => mockResult2);
      leases.push(main.provideTreeViewFileOperations().onWillCreateFiles(will));
      const filePath = path.join(directory, "cancelled.txt");
      const dialog = await addFile(t, "cancelled.txt");
      const { confirmation } = await altEnter(dialog);
      const signal = will.mock.calls.at(-1).arguments[0].signal;

      if (changedQuery) dialog.miniEditor.setText("replacement.txt");
      else dialog.inputDialogHost.cancel();
      gate.resolve(true);
      await confirmation;

      assert.equal(signal.aborted, true);
      assert.equal(fs.existsSync(filePath), false);
      assert.equal(fs.existsSync(path.join(directory, "replacement.txt")), false);
      expectNoOpening(filePath);
    });

  it("keeps an existing file intact and leaves validation in the creation dialog", async (t) => {
    const filePath = path.join(directory, "existing.txt");
    fs.writeFileSync(filePath, "preserve me");
    const dialog = await addFile(t, "existing.txt");

    const { confirmation } = await altEnter(dialog);
    await confirmation;

    assert.equal(dialog.inputDialogHost.isVisible(), true);
    assert.ok(dialog.inputDialog.getStatus().message.includes("already exists"));
    assert.equal(fs.readFileSync(filePath, "utf8"), "preserve me");
    expectNoOpening(filePath);
  });

  it("does not create a file or show Launcher when preparation vetoes creation", async (t) => {
    leases.push(main.provideTreeViewFileOperations().onWillCreateFiles(() => false));
    const filePath = path.join(directory, "vetoed.txt");
    const dialog = await addFile(t, "vetoed.txt");

    const { confirmation } = await altEnter(dialog);
    await confirmation;

    assert.equal(dialog.inputDialogHost.isVisible(), true);
    assert.equal(fs.existsSync(filePath), false);
    expectNoOpening(filePath);
  });
});

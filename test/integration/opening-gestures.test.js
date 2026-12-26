const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { CompositeDisposable } = require("lumine");

describe("Tree View opening gestures", () => {
  let tree, scratch, first, second, folder, previousPaths, disposables, actions, opening, openFile;

  beforeEach(async (t) => {
    previousPaths = lumine.project.getPaths();
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tree-open-gesture-")));
    fs.writeFileSync(path.join(scratch, "first.txt"), "first\n");
    fs.writeFileSync(path.join(scratch, "second.txt"), "second\n");
    fs.mkdirSync(path.join(scratch, "folder"));
    lumine.project.setPaths([scratch]);
    lumine.config.set("tree-view.fileDoubleClick", false);
    lumine.config.set("core.reuseOpenFilesAcrossPanes", false);
    lumine.config.set("core.allowPendingPaneItems", true);
    await lumine.packages.deactivatePackage("launcher");
    await lumine.packages.deactivatePackage("open-external");
    const pack =
      lumine.packages.getLoadedPackage("tree-view") ??
      lumine.packages.loadPackage(path.resolve(__dirname, "../.."));
    const TreeView = createRequire(path.join(pack.path, "package.json"))("./lib/tree-view");
    tree = new TreeView();
    lumine.workspace.getLeftDock().getActivePane().getElement().appendChild(tree.element);
    globalThis.attachToDOM(lumine.workspace.getElement());
    await tree.revealPath(path.join(scratch, "first.txt"));
    first = tree.treeEntryForPath(path.join(scratch, "first.txt"));
    second = tree.treeEntryForPath(path.join(scratch, "second.txt"));
    folder = tree.treeEntryForPath(path.join(scratch, "folder"));
    actions = [];
    tree.launcher = {
      async open({ path, pane }) {
        actions.push({ action: "launcher", path, pane });
      },
    };
    tree.openExternal = {
      async openExternal(path) {
        actions.push({ action: "openExternal", path });
      },
      async showInFolder(path) {
        actions.push({ action: "showInFolder", path });
      },
    };
    disposables = new CompositeDisposable();
    for (const [keymapPath, keymap] of pack.keymaps)
      disposables.add(lumine.keymaps.add(keymapPath, keymap));
    openFile = lumine.workspace.open.bind(lumine.workspace);
    opening = t.mock.method(lumine.workspace, "open");
  });

  afterEach(async () => {
    disposables.dispose();
    await tree.destroy();
    tree.element.remove();
    lumine.project.setPaths(previousPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), scratch);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw new Error("Opening gesture scratch directory escaped the temporary root");
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function click(target, modifiers = {}) {
    const options = { bubbles: true, cancelable: true, detail: 1, button: 0, ...modifiers };
    for (const type of ["mousedown", "mouseup"])
      target.dispatchEvent(new MouseEvent(type, options));
    const event = new MouseEvent(
      options.button === 0 ? "click" : options.button === 1 ? "auxclick" : "contextmenu",
      options,
    );
    target.dispatchEvent(event);
    return event;
  }

  const nameFor = (entry) => tree.elementForTreeEntry(entry).querySelector(".name");
  const expectOpening = (action, entries, pane = lumine.workspace.getCenter().getActivePane()) => {
    const paths = entries.map((entry) => entry.getPath());
    assert.deepEqual(
      actions,
      paths.map((path) => (action === "launcher" ? { action, path, pane } : { action, path })),
    );
    assert.equal(opening.mock.callCount(), 0);
    assert.deepEqual(tree.selectedPaths(), paths);
    assert.equal(tree.selectOnMouseUp, null);
    assert.equal(tree.multiSelectEnabled(), entries.length > 1);
  };

  function registerDefaultViewer(t, ready, location = "center") {
    const viewer = {
      element: document.createElement("div"),
      getURI: () => second.getPath(),
      getPath: () => second.getPath(),
      getTitle: () => "Default Viewer",
      getDefaultLocation: () => location,
      destroy() {
        this.element.remove();
      },
    };
    const open = t.mock.fn(() => (ready ? ready.then(() => viewer) : viewer));
    const registration = lumine.workspace.addPathOpener({
      id: "tree-opening-gesture-viewer",
      label: "Default Viewer",
      canOpen: (uri) => uri === second.getPath(),
      open,
      handlesItem: (item) => item === viewer,
    });
    disposables.add(registration);
    return { viewer, open, registration };
  }

  it("opens Launcher for the clicked path and captures the active document pane", async (t) => {
    tree.selectEntry(first);
    tree.selectMultipleEntries(second);
    tree.showMultiSelectMenuIfNecessary();
    const pane = lumine.workspace.getCenter().getActivePane();
    const otherPane = pane.splitRight();
    pane.activate();
    const open = tree.launcher.open;
    t.mock.method(tree.launcher, "open", async (options) => {
      await open(options);
      otherPane.activate();
    });
    const event = click(nameFor(second), { altKey: true });

    assert.equal(event.defaultPrevented, true);
    expectOpening("launcher", [second], pane);
    await flushMicrotasks();
    assert.equal(lumine.workspace.getCenter().getActivePane(), otherPane);
  });

  for (const [keys, modifiers, action] of [
    ["Ctrl+Alt", { ctrlKey: true, altKey: true }, "openExternal"],
    ["Shift+Alt", { shiftKey: true, altKey: true }, "showInFolder"],
  ]) {
    it(`retains and acts on the whole selection when ${keys} targets a selected row`, () => {
      tree.selectEntry(first);
      tree.selectMultipleEntries(second);
      tree.showMultiSelectMenuIfNecessary();
      tree.selectOnMouseUp = { cmdKey: true, shiftKey: false };
      click(nameFor(second), modifiers);

      expectOpening(action, [first, second]);
    });

    it(`selects and acts on only the clicked row when ${keys} targets an unselected entry`, () => {
      tree.selectEntry(folder);
      tree.selectMultipleEntries(first);
      tree.showMultiSelectMenuIfNecessary();
      click(nameFor(second), modifiers);

      expectOpening(action, [second]);
    });
  }

  it("adds a range on Ctrl/Cmd+Shift-click through both mouse-down and deferred mouse-up selection", (t) => {
    tree.selectEntry(folder);
    tree.selectMultipleEntries(first);
    tree.showMultiSelectMenuIfNecessary();
    const range = t.mock.method(tree, "selectContinuousEntries");
    const modifiers =
      process.platform === "darwin"
        ? { metaKey: true, shiftKey: true }
        : { ctrlKey: true, shiftKey: true };
    click(nameFor(second), modifiers);

    assert.deepEqual(
      range.mock.calls.map((call) => call.arguments),
      [[second, false]],
    );
    assert.deepEqual(tree.selectedPaths(), [folder.getPath(), first.getPath(), second.getPath()]);

    // Clicking an already selected row must also retain entries outside the range.
    click(nameFor(first), modifiers);
    assert.equal(range.mock.callCount(), 2);
    assert.deepEqual(range.mock.calls.at(-1).arguments, [first, false]);
    assert.deepEqual(tree.selectedPaths(), [folder.getPath(), first.getPath(), second.getPath()]);
    assert.equal(tree.selectOnMouseUp, null);
    assert.equal(tree.multiSelectEnabled(), true);
    assert.equal(opening.mock.callCount(), 0);
    assert.deepEqual(actions, []);
  });

  for (const [modifiers, action] of [
    [{ altKey: true }, "launcher"],
    [{ altKey: true, ctrlKey: true }, "openExternal"],
    [{ altKey: true, shiftKey: true }, "showInFolder"],
  ]) {
    it(`routes a directory disclosure to ${action} without expanding it`, (t) => {
      const toggle = t.mock.method(folder, "toggleExpansion");
      const disclosure = tree.elementForTreeEntry(folder).querySelector(".tree-view-disclosure");
      click(disclosure, modifiers);

      expectOpening(action, [folder]);
      assert.equal(toggle.mock.callCount(), 0);
      assert.equal(folder.isExpanded, false);
    });
  }

  it("uses the logical directory represented by a sticky row", async (t) => {
    await folder.expand();
    tree.renderStickyHeaderEntries([folder]);
    const sticky = tree.stickyHeaderList.querySelector(".tree-view-sticky-header");
    const toggle = t.mock.method(folder, "toggleExpansion");
    click(sticky.querySelector(".name"), { altKey: true, ctrlKey: true });

    expectOpening("openExternal", [folder]);
    assert.equal(toggle.mock.callCount(), 0);
  });

  it("opens a real path from a special section while keeping its virtual header out of opener gestures", () => {
    const section = tree.addSpecialRoot({
      name: "Recent",
      className: "recent-gesture",
      entryClassName: "recent-gesture-entry",
      getEntries: () => [first.getPath()],
    });
    const pinned = section.entries[0];
    click(nameFor(pinned), { altKey: true });
    expectOpening("launcher", [pinned]);
    actions.length = 0;
    click(nameFor(section.root), { altKey: true, ctrlKey: true });

    assert.deepEqual(actions, []);
    assert.equal(opening.mock.callCount(), 0);
  });

  it("opens a path once when its pinned and ordinary rows are both selected", () => {
    const filePath = first.getPath();
    const section = tree.addSpecialRoot({
      name: "Recent",
      className: "recent-gesture",
      entryClassName: "recent-gesture-entry",
      getEntries: () => [filePath],
    });
    const pinned = section.entries[0];
    tree.selectEntry(first);
    tree.selectMultipleEntries(pinned);
    tree.showMultiSelectMenuIfNecessary();
    click(nameFor(pinned), { ctrlKey: true, altKey: true });

    assert.deepEqual(actions, [{ action: "openExternal", path: filePath }]);
    assert.deepEqual(tree.selectedPaths(), [filePath, filePath]);
    assert.equal(tree.multiSelectEnabled(), true);
    assert.equal(opening.mock.callCount(), 0);
  });

  it("reports a rejected opening from a substituted provider", async (t) => {
    const showInFolderFailure = new Error("Rejected");
    const reveal = t.mock.method(tree.openExternal, "showInFolder", () =>
      Promise.reject(showInFolderFailure),
    );
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    click(nameFor(second), { shiftKey: true, altKey: true });
    await flushMicrotasks();

    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[second.getPath()]],
    );
    assert.deepEqual(
      warning.mock.calls.map((call) => call.arguments),
      [
        [
          "Unable to run the selected opening action.",
          {
            detail: "Rejected",
            dismissable: true,
          },
        ],
      ],
    );
    assert.equal(opening.mock.callCount(), 0);
  });

  it("keeps opening gestures passive when their providers are unavailable", (t) => {
    tree.launcher = null;
    tree.openExternal = null;
    const toggle = t.mock.method(folder, "toggleExpansion");
    const dispatch = t.mock.method(lumine.commands, "dispatch");
    assert.equal(click(nameFor(second), { altKey: true }).defaultPrevented, true);
    assert.equal(click(nameFor(folder), { ctrlKey: true, altKey: true }).defaultPrevented, true);
    assert.equal(click(nameFor(second), { shiftKey: true, altKey: true }).defaultPrevented, true);

    assert.equal(dispatch.mock.callCount(), 0);
    assert.equal(opening.mock.callCount(), 0);
    assert.equal(toggle.mock.callCount(), 0);
    assert.deepEqual(actions, []);
  });

  it("keeps middle and right clicks out of the opening modifier gestures", () => {
    click(nameFor(second), { button: 1, altKey: true });
    click(nameFor(second), { button: 2, ctrlKey: true, altKey: true });

    assert.deepEqual(actions, []);
    assert.equal(opening.mock.callCount(), 0);
  });

  for (const allowPending of [true, false]) {
    it(`opens the default viewer on an ordinary click with pending ${allowPending}`, async (t) => {
      const { viewer, open } = registerDefaultViewer(t);
      lumine.config.set("core.allowPendingPaneItems", allowPending);
      click(nameFor(second));
      const opened = await opening.mock.calls.at(-1).result;

      assert.equal(opened, viewer);
      assert.equal(open.mock.callCount(), 1);
      const pane = lumine.workspace.paneForItem(viewer);
      assert.equal(pane.getPendingItem(), allowPending ? viewer : null);
      assert.deepEqual(actions, []);
    });

    it(`selects a file range on Shift-click without opening files when automatic pending is ${allowPending}`, (t) => {
      const { open } = registerDefaultViewer(t);
      lumine.config.set("core.allowPendingPaneItems", allowPending);
      tree.selectEntry(first);
      const range = t.mock.method(tree, "selectContinuousEntries");
      click(nameFor(second), { shiftKey: true });

      assert.deepEqual(
        range.mock.calls.map((call) => call.arguments),
        [[second]],
      );
      assert.deepEqual(tree.selectedPaths(), [first.getPath(), second.getPath()]);
      assert.equal(tree.multiSelectEnabled(), true);

      // A selected row takes the deferred mouse-up selection path.
      click(nameFor(first), { shiftKey: true });
      assert.equal(range.mock.callCount(), 2);
      assert.deepEqual(range.mock.calls.at(-1).arguments, [first]);
      assert.deepEqual(tree.selectedPaths(), [first.getPath()]);
      assert.equal(tree.selectOnMouseUp, null);
      assert.equal(opening.mock.callCount(), 0);
      assert.equal(open.mock.callCount(), 0);
      assert.deepEqual(actions, []);
    });
  }

  for (const allowPending of [true, false]) {
    it(`opens the default for Enter with pending ${allowPending}`, async (t) => {
      const { viewer, open } = registerDefaultViewer(t);
      lumine.config.set("core.allowPendingPaneItems", allowPending);
      tree.selectEntry(second);
      lumine.commands.dispatch(tree.element, "tree-view:open-selected-entry");
      assert.equal(await opening.mock.calls.at(-1).result, viewer);
      assert.equal(
        lumine.workspace.paneForItem(viewer).getPendingItem(),
        allowPending ? viewer : null,
      );
      assert.equal(open.mock.callCount(), 1);
    });
  }

  it("retains ordinary file double-click mode while the opener gesture acts immediately", async (t) => {
    const { viewer, open } = registerDefaultViewer(t);
    lumine.config.set("tree-view.fileDoubleClick", true);
    click(nameFor(second));
    assert.equal(opening.mock.callCount(), 0);
    click(nameFor(second), { altKey: true });
    expectOpening("launcher", [second]);
    click(nameFor(second), { detail: 2 });

    assert.equal(await opening.mock.calls.at(-1).result, viewer);
    assert.equal(lumine.workspace.paneForItem(viewer).getPendingItem(), null);
    assert.equal(open.mock.callCount(), 1);
  });

  it("cancels a direct double-click after focus moves and preserves dock placement on a new click", async (t) => {
    const workspace = lumine.workspace;
    const pane = workspace.getCenter().getActivePane();
    const other = pane.splitRight();
    const otherItem = workspace.buildTextEditor();
    other.activateItem(otherItem);
    const dock = workspace.getRightDock().getActivePane();
    const selectedDockItem = {
      element: document.createElement("div"),
      getTitle: () => "Existing dock item",
      getDefaultLocation: () => "right",
    };
    dock.activateItem(selectedDockItem);
    pane.activate();
    tree.focus();

    lumine.config.set("tree-view.fileDoubleClick", true);
    const gate = Promise.withResolvers();
    const { viewer, open, registration } = registerDefaultViewer(t, gate.promise, "right");
    const discard = t.mock.method(viewer, "destroy");
    try {
      click(nameFor(second), { detail: 2 });
      const request = opening.mock.calls.at(-1).result;
      await conditionPromise(() => open.mock.callCount() === 1, "the direct double-click opener");
      other.activate();
      const focus = tree.element.ownerDocument.activeElement;
      assert.equal(await request, undefined);
      assert.equal(discard.mock.callCount(), 0);

      gate.resolve();
      await conditionPromise(
        () => discard.mock.callCount() > 0,
        "the late dock viewer to be discarded",
      );
      assert.equal(workspace.paneForItem(viewer), undefined);
      assert.equal(discard.mock.callCount(), 1);
      assert.equal(dock.getActiveItem(), selectedDockItem);
      assert.equal(workspace.getActivePane(), other);
      assert.equal(tree.element.ownerDocument.activeElement, focus);
      assert.equal(other.getActiveItem(), otherItem);

      registration.dispose();
      const { viewer: replacement } = registerDefaultViewer(t, undefined, "right");
      click(nameFor(second), { detail: 2 });
      assert.equal(await opening.mock.calls.at(-1).result, replacement);
      assert.equal(workspace.paneForItem(replacement), dock);
      assert.equal(dock.getActiveItem(), replacement);
    } finally {
      gate.resolve();
      otherItem.destroy();
    }
  });

  for (const gesture of ["single click", "Enter"]) {
    it(`cancels a delayed ${gesture} preview when a different tab was selected`, async (t) => {
      const workspace = lumine.workspace;
      const pane = workspace.getCenter().getActivePane();
      const newerSelection = workspace.buildTextEditor();
      pane.addItem(newerSelection);
      const preview = await workspace.open(first.getPath(), { pane, pending: true });
      assert.equal(pane.getPendingItem(), preview);
      tree.selectEntry(second);
      tree.focus();

      const gate = Promise.withResolvers();
      const { viewer, open } = registerDefaultViewer(t, gate.promise);
      const discard = t.mock.method(viewer, "destroy");
      try {
        if (gesture === "Enter")
          lumine.commands.dispatch(tree.element, "tree-view:open-selected-entry");
        else click(nameFor(second));
        const request = opening.mock.calls.at(-1).result;
        await conditionPromise(() => open.mock.callCount() === 1, "the delayed preview opener");
        pane.activateItem(newerSelection, { activatePane: true });
        assert.equal(await request, undefined);
        assert.equal(discard.mock.callCount(), 0);

        gate.resolve();
        await conditionPromise(
          () => discard.mock.callCount() > 0,
          "the late preview to be discarded",
        );
        assert.equal(pane.getPendingItem(), preview);
        assert.equal(pane.hasItem(preview), true);
        assert.equal(pane.getActiveItem(), newerSelection);
        assert.equal(workspace.paneForItem(viewer), undefined);
        assert.equal(discard.mock.callCount(), 1);
      } finally {
        gate.resolve();
        newerSelection.destroy();
      }
    });
  }

  it("retries a canceled same-path preview before its first opener resolves", async (t) => {
    const workspace = lumine.workspace;
    const pane = workspace.getCenter().getActivePane();
    const newerSelection = workspace.buildTextEditor();
    pane.addItem(newerSelection);
    tree.focus();

    const gate = Promise.withResolvers();
    const { viewer, open } = registerDefaultViewer(t);
    const replacement = { ...viewer, element: document.createElement("div") };
    const discard = t.mock.method(viewer, "destroy");
    open.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([gate.promise.then(() => viewer), replacement]),
    );
    const promote = t.mock.method(tree, "openAfterPromise");
    let preview, retry;
    try {
      click(nameFor(second));
      preview = opening.mock.calls.at(-1).result;
      const { activation } = opening.mock.calls.at(-1).arguments[1];
      await conditionPromise(() => open.mock.callCount() === 1, "the first preview opener");

      pane.activateItem(newerSelection, { activatePane: true });
      assert.equal(activation.signal.aborted, true);
      tree.focus();
      click(nameFor(second), { detail: 2 });
      retry = promote.mock.calls.at(-1).result;

      assert.equal(opening.mock.callCount(), 2);
      if (opening.mock.callCount() !== 2) return;
      await conditionPromise(() => open.mock.callCount() === 2, "the fresh Workspace opener", 1500);
      assert.equal(await retry, replacement);
      assert.equal(pane.getActiveItem(), replacement);
      assert.equal(pane.getPendingItem(), null);
      assert.equal(discard.mock.callCount(), 0);

      gate.resolve();
      assert.equal(await preview, undefined);
      await conditionPromise(
        () => discard.mock.callCount() > 0,
        "the canceled preview to be disposed",
      );
      assert.equal(discard.mock.callCount(), 1);
      assert.equal(pane.getActiveItem(), replacement);
    } finally {
      gate.resolve();
      await Promise.allSettled([preview, retry]);
      newerSelection.destroy();
    }
  });

  async function beginDelayedDoubleClick(t) {
    const gate = Promise.withResolvers();
    const { viewer, open } = registerDefaultViewer(t, gate.promise);
    const promote = t.mock.method(tree, "openAfterPromise");
    try {
      click(nameFor(second));
      const preview = opening.mock.calls.at(-1).result;
      await conditionPromise(() => open.mock.callCount() === 1, "the pending viewer opener");
      click(nameFor(second), { detail: 2 });
      return { gate, viewer, open, preview, promotion: promote.mock.calls.at(-1).result };
    } catch (error) {
      gate.resolve();
      throw error;
    }
  }

  it("pins a delayed preview in its own pane while staying in the tree", async (t) => {
    const pane = lumine.workspace.getCenter().getActivePane();
    tree.focus();
    const { gate, viewer, open, preview, promotion } = await beginDelayedDoubleClick(t);
    gate.resolve();
    assert.equal(await preview, viewer);
    assert.equal(await promotion, viewer);
    assert.equal(open.mock.callCount(), 1);
    assert.equal(lumine.workspace.paneForItem(viewer), pane);
    assert.equal(pane.getPendingItem(), null);
    assert.equal(lumine.workspace.getCenter().getActivePane(), pane);
  });

  it("pins an already presented preview without activating it after navigating away", async (t) => {
    const workspace = lumine.workspace;
    const center = workspace.getCenter();
    const pane = center.getActivePane();
    const other = pane.splitRight();
    const otherItem = workspace.buildTextEditor();
    other.activateItem(otherItem);
    pane.activate();
    tree.focus();

    const presented = Promise.withResolvers();
    const handoff = Promise.withResolvers();
    opening.mock.mockImplementation((uri, options) => {
      const operation = openFile(uri, options);
      if (uri !== second.getPath() || !options?.pending) return operation;
      return operation.then((item) => {
        presented.resolve(item);
        return handoff.promise.then(() => item);
      });
    });

    try {
      const { gate, viewer, open, preview, promotion } = await beginDelayedDoubleClick(t);
      gate.resolve();
      assert.equal(await presented.promise, viewer);
      assert.equal(pane.getPendingItem(), viewer);
      other.activate();
      const focus = tree.element.ownerDocument.activeElement;
      handoff.resolve();
      assert.equal(await preview, viewer);
      assert.equal(await promotion, viewer);

      assert.equal(open.mock.callCount(), 1);
      assert.equal(workspace.paneForItem(viewer), pane);
      assert.equal(pane.getPendingItem(), null);
      assert.equal(center.getActivePane(), other);
      assert.equal(other.getActiveItem(), otherItem);
      assert.equal(tree.element.ownerDocument.activeElement, focus);
      assert.equal(opening.mock.callCount(), 1);
    } finally {
      handoff.resolve();
      otherItem.destroy();
    }
  });

  it("does not repeat a delayed open after the original pane closes", async (t) => {
    const center = lumine.workspace.getCenter();
    const pane = center.getActivePane();
    const other = pane.splitRight();
    pane.activate();
    const { gate, viewer, open, preview, promotion } = await beginDelayedDoubleClick(t);
    try {
      await pane.destroy();
    } finally {
      gate.resolve();
    }
    await preview;
    assert.equal(await promotion, undefined);
    assert.equal(open.mock.callCount(), 1);
    assert.equal(opening.mock.callCount(), 1);
    assert.equal(lumine.workspace.paneForItem(viewer), undefined);
    assert.equal(center.getActivePane(), other);
  });

  for (const [gesture, openEntry] of [
    ["click", (entry) => click(nameFor(entry))],
    [
      "double-click mode",
      (entry) => {
        lumine.config.set("tree-view.fileDoubleClick", true);
        click(nameFor(entry), { detail: 2 });
      },
    ],
    [
      "Enter",
      (entry) => {
        tree.selectEntry(entry);
        lumine.commands.dispatch(tree.element, "tree-view:open-selected-entry");
      },
    ],
  ]) {
    for (const reuse of [false, true]) {
      it(`opens from ${gesture} with cross-pane reuse ${reuse}`, async () => {
        lumine.config.set("core.reuseOpenFilesAcrossPanes", reuse);
        const filePath = second.getPath();
        const originalPane = lumine.workspace.getCenter().getActivePane();
        const original = await lumine.workspace.open(filePath, { pane: originalPane });
        const otherPane = originalPane.splitRight();
        opening.mock.resetCalls();

        openEntry(second);
        const opened = await opening.mock.calls.at(-1).result;

        assert.equal(lumine.workspace.paneForItem(opened), reuse ? originalPane : otherPane);
        assert.equal(originalPane.itemForURI(filePath), original);
      });
    }
  }

  it("opens the selected file in a new split when cross-pane reuse is enabled", async () => {
    lumine.config.set("core.reuseOpenFilesAcrossPanes", true);
    const filePath = second.getPath();
    const center = lumine.workspace.getCenter();
    const originalPane = center.getActivePane();
    const original = await lumine.workspace.open(filePath, { pane: originalPane });
    tree.selectEntry(second);
    opening.mock.resetCalls();

    lumine.commands.dispatch(tree.element, "tree-view:open-selected-entry-right");
    const opened = await opening.mock.calls.at(-1).result;

    assert.equal(center.getPanes().length, 2);
    assert.equal(lumine.workspace.paneForItem(opened), center.getPanes()[1]);
    assert.notEqual(opened, original);
    assert.equal(originalPane.itemForURI(filePath), original);
  });

  it("keeps Shift-click range selection for folders without requesting a text editor", (t) => {
    tree.selectEntry(first);
    const range = t.mock.method(tree, "selectContinuousEntries");
    const toggle = t.mock.method(folder, "toggleExpansion");
    click(nameFor(folder), { shiftKey: true });

    assert.deepEqual(
      range.mock.calls.map((call) => call.arguments),
      [[folder]],
    );
    assert.equal(opening.mock.callCount(), 0);
    assert.equal(toggle.mock.callCount(), 0);
    assert.deepEqual(actions, []);
  });

  it("adds a clicked directory to the range without toggling it or dispatching a file action", (t) => {
    tree.selectEntry(second);
    tree.selectMultipleEntries(first);
    const range = t.mock.method(tree, "selectContinuousEntries");
    const toggle = t.mock.method(folder, "toggleExpansion");
    const modifiers =
      process.platform === "darwin"
        ? { metaKey: true, shiftKey: true }
        : { ctrlKey: true, shiftKey: true };
    click(tree.elementForTreeEntry(folder).querySelector(".tree-view-disclosure"), modifiers);

    assert.deepEqual(
      range.mock.calls.map((call) => call.arguments),
      [[folder, false]],
    );
    assert.deepEqual(tree.selectedPaths(), [folder.getPath(), first.getPath(), second.getPath()]);
    assert.equal(opening.mock.callCount(), 0);
    assert.equal(toggle.mock.callCount(), 0);
    assert.deepEqual(actions, []);
  });

  it("keeps Enter on the default opener without a separate Shift+Enter action", () => {
    const bindings = lumine.keymaps.findKeyBindings({ target: tree.element, keystrokes: "enter" });
    assert.equal(bindings[0]?.command, "tree-view:open-selected-entry");
    const shifted = lumine.keymaps.findKeyBindings({
      target: tree.element,
      keystrokes: "shift-enter",
    });
    assert.equal(
      shifted.some((binding) => binding.command.startsWith("tree-view:")),
      false,
    );
  });
});

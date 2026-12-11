const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { CompositeDisposable } = require("lumine");

describe("Tree View opening gestures", () => {
  let tree, scratch, first, second, folder, previousPaths, disposables, actions, opening, openFile;

  beforeEach(async () => {
    jasmine.useRealClock();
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
      lumine.packages.loadPackage(path.resolve(__dirname, ".."));
    const TreeView = createRequire(path.join(pack.path, "package.json"))("./lib/tree-view");
    tree = new TreeView();
    lumine.workspace.getLeftDock().getActivePane().getElement().appendChild(tree.element);
    jasmine.attachToDOM(lumine.workspace.getElement());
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
    opening = spyOn(lumine.workspace, "open").and.callThrough();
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
    expect(actions).toEqual(
      paths.map((path) => (action === "launcher" ? { action, path, pane } : { action, path })),
    );
    expect(opening).not.toHaveBeenCalled();
    expect(tree.selectedPaths()).toEqual(paths);
    expect(tree.selectOnMouseUp).toBeNull();
    expect(tree.multiSelectEnabled()).toBe(entries.length > 1);
  };

  function registerDefaultViewer(ready, location = "center") {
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
    const open = jasmine
      .createSpy("open default viewer")
      .and.callFake(() => (ready ? ready.then(() => viewer) : viewer));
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

  it("opens Launcher for the clicked path and captures the active document pane", async () => {
    tree.selectEntry(first);
    tree.selectMultipleEntries(second);
    tree.showMultiSelectMenuIfNecessary();
    const pane = lumine.workspace.getCenter().getActivePane();
    const otherPane = pane.splitRight();
    pane.activate();
    const open = tree.launcher.open;
    spyOn(tree.launcher, "open").and.callFake(async (options) => {
      await open(options);
      otherPane.activate();
    });
    const event = click(nameFor(second), { altKey: true });

    expect(event.defaultPrevented).toBe(true);
    expectOpening("launcher", [second], pane);
    await flushMicrotasks();
    expect(lumine.workspace.getCenter().getActivePane()).toBe(otherPane);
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

  it("adds a range on Ctrl/Cmd+Shift-click through both mouse-down and deferred mouse-up selection", () => {
    tree.selectEntry(folder);
    tree.selectMultipleEntries(first);
    tree.showMultiSelectMenuIfNecessary();
    const range = spyOn(tree, "selectContinuousEntries").and.callThrough();
    const modifiers =
      process.platform === "darwin"
        ? { metaKey: true, shiftKey: true }
        : { ctrlKey: true, shiftKey: true };
    click(nameFor(second), modifiers);

    expect(range).toHaveBeenCalledOnceWith(second, false);
    expect(tree.selectedPaths()).toEqual([folder.getPath(), first.getPath(), second.getPath()]);

    // Clicking an already selected row must also retain entries outside the range.
    click(nameFor(first), modifiers);
    expect(range.calls.count()).toBe(2);
    expect(range.calls.mostRecent().args).toEqual([first, false]);
    expect(tree.selectedPaths()).toEqual([folder.getPath(), first.getPath(), second.getPath()]);
    expect(tree.selectOnMouseUp).toBeNull();
    expect(tree.multiSelectEnabled()).toBe(true);
    expect(opening).not.toHaveBeenCalled();
    expect(actions).toEqual([]);
  });

  for (const [modifiers, action] of [
    [{ altKey: true }, "launcher"],
    [{ altKey: true, ctrlKey: true }, "openExternal"],
    [{ altKey: true, shiftKey: true }, "showInFolder"],
  ]) {
    it(`routes a directory disclosure to ${action} without expanding it`, () => {
      const toggle = spyOn(folder, "toggleExpansion").and.callThrough();
      const disclosure = tree.elementForTreeEntry(folder).querySelector(".tree-view-disclosure");
      click(disclosure, modifiers);

      expectOpening(action, [folder]);
      expect(toggle).not.toHaveBeenCalled();
      expect(folder.isExpanded).toBe(false);
    });
  }

  it("uses the logical directory represented by a sticky row", async () => {
    await folder.expand();
    tree.renderStickyHeaderEntries([folder]);
    const sticky = tree.stickyHeaderList.querySelector(".tree-view-sticky-header");
    const toggle = spyOn(folder, "toggleExpansion").and.callThrough();
    click(sticky.querySelector(".name"), { altKey: true, ctrlKey: true });

    expectOpening("openExternal", [folder]);
    expect(toggle).not.toHaveBeenCalled();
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

    expect(actions).toEqual([]);
    expect(opening).not.toHaveBeenCalled();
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

    expect(actions).toEqual([{ action: "openExternal", path: filePath }]);
    expect(tree.selectedPaths()).toEqual([filePath, filePath]);
    expect(tree.multiSelectEnabled()).toBe(true);
    expect(opening).not.toHaveBeenCalled();
  });

  it("reports a rejected opening from a substituted provider", async () => {
    const reveal = spyOn(tree.openExternal, "showInFolder").and.rejectWith(new Error("Rejected"));
    const warning = spyOn(lumine.notifications, "addWarning");
    click(nameFor(second), { shiftKey: true, altKey: true });
    await flushMicrotasks();

    expect(reveal).toHaveBeenCalledOnceWith(second.getPath());
    expect(warning).toHaveBeenCalledOnceWith("Unable to run the selected opening action.", {
      detail: "Rejected",
      dismissable: true,
    });
    expect(opening).not.toHaveBeenCalled();
  });

  it("keeps opening gestures passive when their providers are unavailable", () => {
    tree.launcher = null;
    tree.openExternal = null;
    const toggle = spyOn(folder, "toggleExpansion").and.callThrough();
    const dispatch = spyOn(lumine.commands, "dispatch").and.callThrough();
    expect(click(nameFor(second), { altKey: true }).defaultPrevented).toBe(true);
    expect(click(nameFor(folder), { ctrlKey: true, altKey: true }).defaultPrevented).toBe(true);
    expect(click(nameFor(second), { shiftKey: true, altKey: true }).defaultPrevented).toBe(true);

    expect(dispatch).not.toHaveBeenCalled();
    expect(opening).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
    expect(actions).toEqual([]);
  });

  it("keeps middle and right clicks out of the opening modifier gestures", () => {
    click(nameFor(second), { button: 1, altKey: true });
    click(nameFor(second), { button: 2, ctrlKey: true, altKey: true });

    expect(actions).toEqual([]);
    expect(opening).not.toHaveBeenCalled();
  });

  for (const allowPending of [true, false]) {
    it(`opens the default viewer on an ordinary click with pending ${allowPending}`, async () => {
      const { viewer, open } = registerDefaultViewer();
      lumine.config.set("core.allowPendingPaneItems", allowPending);
      click(nameFor(second));
      const opened = await opening.calls.mostRecent().returnValue;

      expect(opened).toBe(viewer);
      expect(open).toHaveBeenCalledTimes(1);
      const pane = lumine.workspace.paneForItem(viewer);
      expect(pane.getPendingItem()).toBe(allowPending ? viewer : null);
      expect(actions).toEqual([]);
    });

    it(`selects a file range on Shift-click without opening files when automatic pending is ${allowPending}`, () => {
      const { open } = registerDefaultViewer();
      lumine.config.set("core.allowPendingPaneItems", allowPending);
      tree.selectEntry(first);
      const range = spyOn(tree, "selectContinuousEntries").and.callThrough();
      click(nameFor(second), { shiftKey: true });

      expect(range).toHaveBeenCalledOnceWith(second);
      expect(tree.selectedPaths()).toEqual([first.getPath(), second.getPath()]);
      expect(tree.multiSelectEnabled()).toBe(true);

      // A selected row takes the deferred mouse-up selection path.
      click(nameFor(first), { shiftKey: true });
      expect(range.calls.count()).toBe(2);
      expect(range.calls.mostRecent().args).toEqual([first]);
      expect(tree.selectedPaths()).toEqual([first.getPath()]);
      expect(tree.selectOnMouseUp).toBeNull();
      expect(opening).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(actions).toEqual([]);
    });
  }

  for (const allowPending of [true, false]) {
    it(`opens the default for Enter with pending ${allowPending}`, async () => {
      const { viewer, open } = registerDefaultViewer();
      lumine.config.set("core.allowPendingPaneItems", allowPending);
      tree.selectEntry(second);
      lumine.commands.dispatch(tree.element, "tree-view:open-selected-entry");
      expect(await opening.calls.mostRecent().returnValue).toBe(viewer);
      expect(lumine.workspace.paneForItem(viewer).getPendingItem()).toBe(
        allowPending ? viewer : null,
      );
      expect(open).toHaveBeenCalledTimes(1);
    });
  }

  it("retains ordinary file double-click mode while the opener gesture acts immediately", async () => {
    const { viewer, open } = registerDefaultViewer();
    lumine.config.set("tree-view.fileDoubleClick", true);
    click(nameFor(second));
    expect(opening).not.toHaveBeenCalled();
    click(nameFor(second), { altKey: true });
    expectOpening("launcher", [second]);
    click(nameFor(second), { detail: 2 });

    expect(await opening.calls.mostRecent().returnValue).toBe(viewer);
    expect(lumine.workspace.paneForItem(viewer).getPendingItem()).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("cancels a direct double-click after focus moves and preserves dock placement on a new click", async () => {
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
    const { viewer, open, registration } = registerDefaultViewer(gate.promise, "right");
    const discard = spyOn(viewer, "destroy").and.callThrough();
    try {
      click(nameFor(second), { detail: 2 });
      const request = opening.calls.mostRecent().returnValue;
      await conditionPromise(() => open.calls.count() === 1, "the direct double-click opener");
      other.activate();
      const focus = tree.element.ownerDocument.activeElement;
      expect(await request).toBeUndefined();
      expect(discard).not.toHaveBeenCalled();

      gate.resolve();
      await conditionPromise(() => discard.calls.any(), "the late dock viewer to be discarded");
      expect(workspace.paneForItem(viewer)).toBeUndefined();
      expect(discard).toHaveBeenCalledTimes(1);
      expect(dock.getActiveItem()).toBe(selectedDockItem);
      expect(workspace.getActivePane()).toBe(other);
      expect(tree.element.ownerDocument.activeElement).toBe(focus);
      expect(other.getActiveItem()).toBe(otherItem);

      registration.dispose();
      const { viewer: replacement } = registerDefaultViewer(undefined, "right");
      click(nameFor(second), { detail: 2 });
      expect(await opening.calls.mostRecent().returnValue).toBe(replacement);
      expect(workspace.paneForItem(replacement)).toBe(dock);
      expect(dock.getActiveItem()).toBe(replacement);
    } finally {
      gate.resolve();
      otherItem.destroy();
    }
  });

  for (const gesture of ["single click", "Enter"]) {
    it(`cancels a delayed ${gesture} preview when a different tab was selected`, async () => {
      const workspace = lumine.workspace;
      const pane = workspace.getCenter().getActivePane();
      const newerSelection = workspace.buildTextEditor();
      pane.addItem(newerSelection);
      const preview = await workspace.open(first.getPath(), { pane, pending: true });
      expect(pane.getPendingItem()).toBe(preview);
      tree.selectEntry(second);
      tree.focus();

      const gate = Promise.withResolvers();
      const { viewer, open } = registerDefaultViewer(gate.promise);
      const discard = spyOn(viewer, "destroy").and.callThrough();
      try {
        if (gesture === "Enter")
          lumine.commands.dispatch(tree.element, "tree-view:open-selected-entry");
        else click(nameFor(second));
        const request = opening.calls.mostRecent().returnValue;
        await conditionPromise(() => open.calls.count() === 1, "the delayed preview opener");
        pane.activateItem(newerSelection, { activatePane: true });
        expect(await request).toBeUndefined();
        expect(discard).not.toHaveBeenCalled();

        gate.resolve();
        await conditionPromise(() => discard.calls.any(), "the late preview to be discarded");
        expect(pane.getPendingItem()).toBe(preview);
        expect(pane.hasItem(preview)).toBe(true);
        expect(pane.getActiveItem()).toBe(newerSelection);
        expect(workspace.paneForItem(viewer)).toBeUndefined();
        expect(discard).toHaveBeenCalledTimes(1);
      } finally {
        gate.resolve();
        newerSelection.destroy();
      }
    });
  }

  it("retries a canceled same-path preview before its first opener resolves", async () => {
    const workspace = lumine.workspace;
    const pane = workspace.getCenter().getActivePane();
    const newerSelection = workspace.buildTextEditor();
    pane.addItem(newerSelection);
    tree.focus();

    const gate = Promise.withResolvers();
    const { viewer, open } = registerDefaultViewer();
    const replacement = { ...viewer, element: document.createElement("div") };
    const discard = spyOn(viewer, "destroy").and.callThrough();
    open.and.returnValues(
      gate.promise.then(() => viewer),
      replacement,
    );
    const promote = spyOn(tree, "openAfterPromise").and.callThrough();
    let preview, retry;
    try {
      click(nameFor(second));
      preview = opening.calls.mostRecent().returnValue;
      const { activation } = opening.calls.mostRecent().args[1];
      await conditionPromise(() => open.calls.count() === 1, "the first preview opener");

      pane.activateItem(newerSelection, { activatePane: true });
      expect(activation.signal.aborted).toBe(true);
      tree.focus();
      click(nameFor(second), { detail: 2 });
      retry = promote.calls.mostRecent().returnValue;

      expect(opening).toHaveBeenCalledTimes(2);
      if (opening.calls.count() !== 2) return;
      await conditionPromise(() => open.calls.count() === 2, "the fresh Workspace opener", 1500);
      expect(await retry).toBe(replacement);
      expect(pane.getActiveItem()).toBe(replacement);
      expect(pane.getPendingItem()).toBeNull();
      expect(discard).not.toHaveBeenCalled();

      gate.resolve();
      expect(await preview).toBeUndefined();
      await conditionPromise(() => discard.calls.any(), "the canceled preview to be disposed");
      expect(discard).toHaveBeenCalledTimes(1);
      expect(pane.getActiveItem()).toBe(replacement);
    } finally {
      gate.resolve();
      await Promise.allSettled([preview, retry]);
      newerSelection.destroy();
    }
  });

  async function beginDelayedDoubleClick() {
    const gate = Promise.withResolvers();
    const { viewer, open } = registerDefaultViewer(gate.promise);
    const promote = spyOn(tree, "openAfterPromise").and.callThrough();
    try {
      click(nameFor(second));
      const preview = opening.calls.mostRecent().returnValue;
      await conditionPromise(() => open.calls.count() === 1, "the pending viewer opener");
      click(nameFor(second), { detail: 2 });
      return { gate, viewer, open, preview, promotion: promote.calls.mostRecent().returnValue };
    } catch (error) {
      gate.resolve();
      throw error;
    }
  }

  it("pins a delayed preview in its own pane while staying in the tree", async () => {
    const pane = lumine.workspace.getCenter().getActivePane();
    tree.focus();
    const { gate, viewer, open, preview, promotion } = await beginDelayedDoubleClick();
    gate.resolve();
    expect(await preview).toBe(viewer);
    expect(await promotion).toBe(viewer);
    expect(open).toHaveBeenCalledTimes(1);
    expect(lumine.workspace.paneForItem(viewer)).toBe(pane);
    expect(pane.getPendingItem()).toBeNull();
    expect(lumine.workspace.getCenter().getActivePane()).toBe(pane);
  });

  it("pins an already presented preview without activating it after navigating away", async () => {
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
    opening.and.callFake((uri, options) => {
      const operation = openFile(uri, options);
      if (uri !== second.getPath() || !options?.pending) return operation;
      return operation.then((item) => {
        presented.resolve(item);
        return handoff.promise.then(() => item);
      });
    });

    try {
      const { gate, viewer, open, preview, promotion } = await beginDelayedDoubleClick();
      gate.resolve();
      expect(await presented.promise).toBe(viewer);
      expect(pane.getPendingItem()).toBe(viewer);
      other.activate();
      const focus = tree.element.ownerDocument.activeElement;
      handoff.resolve();
      expect(await preview).toBe(viewer);
      expect(await promotion).toBe(viewer);

      expect(open).toHaveBeenCalledTimes(1);
      expect(workspace.paneForItem(viewer)).toBe(pane);
      expect(pane.getPendingItem()).toBeNull();
      expect(center.getActivePane()).toBe(other);
      expect(other.getActiveItem()).toBe(otherItem);
      expect(tree.element.ownerDocument.activeElement).toBe(focus);
      expect(opening).toHaveBeenCalledTimes(1);
    } finally {
      handoff.resolve();
      otherItem.destroy();
    }
  });

  it("does not repeat a delayed open after the original pane closes", async () => {
    const center = lumine.workspace.getCenter();
    const pane = center.getActivePane();
    const other = pane.splitRight();
    pane.activate();
    const { gate, viewer, open, preview, promotion } = await beginDelayedDoubleClick();
    try {
      await pane.destroy();
    } finally {
      gate.resolve();
    }
    await preview;
    expect(await promotion).toBeUndefined();
    expect(open).toHaveBeenCalledTimes(1);
    expect(opening).toHaveBeenCalledTimes(1);
    expect(lumine.workspace.paneForItem(viewer)).toBeUndefined();
    expect(center.getActivePane()).toBe(other);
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
        opening.calls.reset();

        openEntry(second);
        const opened = await opening.calls.mostRecent().returnValue;

        expect(lumine.workspace.paneForItem(opened)).toBe(reuse ? originalPane : otherPane);
        expect(originalPane.itemForURI(filePath)).toBe(original);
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
    opening.calls.reset();

    lumine.commands.dispatch(tree.element, "tree-view:open-selected-entry-right");
    const opened = await opening.calls.mostRecent().returnValue;

    expect(center.getPanes().length).toBe(2);
    expect(lumine.workspace.paneForItem(opened)).toBe(center.getPanes()[1]);
    expect(opened).not.toBe(original);
    expect(originalPane.itemForURI(filePath)).toBe(original);
  });

  it("keeps Shift-click range selection for folders without requesting a text editor", () => {
    tree.selectEntry(first);
    const range = spyOn(tree, "selectContinuousEntries").and.callThrough();
    const toggle = spyOn(folder, "toggleExpansion").and.callThrough();
    click(nameFor(folder), { shiftKey: true });

    expect(range).toHaveBeenCalledOnceWith(folder);
    expect(opening).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
    expect(actions).toEqual([]);
  });

  it("adds a clicked directory to the range without toggling it or dispatching a file action", () => {
    tree.selectEntry(second);
    tree.selectMultipleEntries(first);
    const range = spyOn(tree, "selectContinuousEntries").and.callThrough();
    const toggle = spyOn(folder, "toggleExpansion").and.callThrough();
    const modifiers =
      process.platform === "darwin"
        ? { metaKey: true, shiftKey: true }
        : { ctrlKey: true, shiftKey: true };
    click(tree.elementForTreeEntry(folder).querySelector(".tree-view-disclosure"), modifiers);

    expect(range).toHaveBeenCalledOnceWith(folder, false);
    expect(tree.selectedPaths()).toEqual([folder.getPath(), first.getPath(), second.getPath()]);
    expect(opening).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
    expect(actions).toEqual([]);
  });

  it("keeps Enter on the default opener without a separate Shift+Enter action", () => {
    const bindings = lumine.keymaps.findKeyBindings({ target: tree.element, keystrokes: "enter" });
    expect(bindings[0]?.command).toBe("tree-view:open-selected-entry");
    const shifted = lumine.keymaps.findKeyBindings({
      target: tree.element,
      keystrokes: "shift-enter",
    });
    expect(shifted.some((binding) => binding.command.startsWith("tree-view:"))).toBe(false);
  });
});

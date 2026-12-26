const fs = require("fs");
const os = require("os");
const path = require("path");
const TreeView = require("../lib/tree-view");

describe("TreeView drop targets and selection", () => {
  let originalPaths, project, tree, stylesheet, entries, rows, dataTransfer;

  beforeEach(async () => {
    originalPaths = lumine.project.getPaths();
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-drag-")));
    for (const name of ["a", "b", "c", "d", "e"]) fs.mkdirSync(path.join(project, name));
    lumine.project.setPaths([project]);
    stylesheet = lumine.themes.requireStylesheet(path.resolve(__dirname, "../styles/main.css"));
    jasmine.attachToDOM(lumine.workspace.getElement());
    tree = new TreeView({});
    spyOn(tree, "pastePaths").and.resolveTo();
    await tree.show();
    await tree.roots[0].expand();
    tree.element.style.setProperty("--tree-view-row-border-radius", "6px");
    entries = tree.visibleRows.slice(1);
    rows = entries.map((entry) => tree.elementForTreeEntry(entry));
    dataTransfer = new DataTransfer();
  });

  afterEach(async () => {
    await tree?.destroy();
    stylesheet.dispose();
    lumine.project.setPaths(originalPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function drag(type, target, relatedTarget = null) {
    target.dispatchEvent(
      new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, relatedTarget }),
    );
  }

  it("keeps the destination under the pointer until drop and publishes one new layout", async () => {
    const root = tree.roots[0];
    const above = entries[0];
    const child = path.join(above.getPath(), "nested.txt");
    fs.writeFileSync(child, "content");
    await above.expand();
    const childRow = tree.entryForPath(child);
    const target = rows[2];
    tree.selectEntry(entries[4]);
    drag("dragstart", rows[4]);
    drag("dragover", target);
    const top = target.getBoundingClientRect().top;
    const render = spyOn(tree, "renderVisibleRows").and.callThrough();
    fs.renameSync(above.getPath(), path.join(project, "moved"));
    await root.directory.reloadAsync();
    fs.mkdirSync(path.join(project, "added"));
    await root.directory.reloadAsync();
    expect(render).not.toHaveBeenCalled();
    expect(target.getBoundingClientRect().top).toBe(top);
    expect(target).toHaveClass("drag-over");
    for (const row of [rows[0], childRow]) {
      expect(row.isConnected).toBeTrue();
      expect(row.getAttribute("aria-disabled")).toBe("true");
      const style = getComputedStyle(row.querySelector(".name"));
      expect(style.textDecorationLine).toBe("line-through");
      expect(style.opacity).toBe("0.5");
    }
    expect(tree.visibleRows.some((entry) => entry.name === "moved")).toBeFalse();
    drag("drop", target);
    expect(tree.pastePaths).toHaveBeenCalledOnceWith(
      [entries[4].getPath()],
      "cut",
      entries[2].getPath(),
    );
    expect(render).toHaveBeenCalledTimes(1);
    expect(rows[0].isConnected).toBeFalse();
    expect(childRow.isConnected).toBeFalse();
    expect(tree.visibleRows.slice(1).map((entry) => entry.name)).toEqual([
      "added",
      "b",
      "c",
      "d",
      "e",
      "moved",
    ]);
    drag("dragend", rows[4]);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("rejects a retired target including its sticky copy and a replacement at the same path", async () => {
    tree.selectEntry(entries[4]);
    drag("dragstart", rows[4]);
    tree.renderStickyHeaderEntries([entries[0]]);
    const sticky = tree.stickyHeaderList.firstElementChild;
    drag("dragover", sticky);
    fs.rmdirSync(entries[0].getPath());
    tree.roots[0].directory.reload();
    expect(sticky).not.toHaveClass("drag-over");
    expect(sticky).toHaveClass("retired-during-drag");
    fs.mkdirSync(entries[0].getPath());
    await tree.roots[0].directory.reloadAsync();
    drag("dragover", rows[0]);
    expect(rows[0]).not.toHaveClass("drag-over");
    drag("drop", rows[0]);
    expect(tree.pastePaths).not.toHaveBeenCalled();
    expect(tree.visibleRows[1]).not.toBe(entries[0]);
    expect(tree.visibleRows[1].getPath()).toBe(entries[0].getPath());
  });

  it("retires a same-name replacement found in a single scan", async () => {
    tree.selectEntry(entries[4]);
    drag("dragstart", rows[4]);
    drag("dragover", rows[0]);
    const old = entries[0].getPath();
    fs.renameSync(old, old + "-old");
    fs.mkdirSync(old);
    await tree.roots[0].directory.reloadAsync();
    expect(rows[0]).toHaveClass("retired-during-drag");
    drag("drop", rows[0]);
    expect(tree.pastePaths).not.toHaveBeenCalled();
    const replacement = tree.treeEntryForPath(old);
    expect(replacement).not.toBe(entries[0]);
    drag("dragstart", rows[4]);
    drag("drop", tree.elementForTreeEntry(replacement));
    expect(tree.pastePaths).toHaveBeenCalledOnceWith([entries[4].getPath()], "cut", old);
  });

  for (const index of [0, 4]) {
    it(`rejects a replacement ${index ? "source" : "destination"} even before a scan`, () => {
      tree.selectEntry(entries[4]);
      drag("dragstart", rows[4]);
      drag("dragover", rows[0]);
      const old = entries[index].getPath();
      fs.renameSync(old, old + "-old");
      fs.mkdirSync(old);
      drag("drop", rows[0]);
      expect(tree.pastePaths).not.toHaveBeenCalled();
    });
  }

  for (const copy of [true, false]) {
    it(`keeps an expanded source intact during a ${copy ? "copy" : "move"} drop`, async () => {
      await entries[0].expand();
      tree.selectEntry(entries[0]);
      drag("dragstart", rows[0]);
      rows[3].dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer,
          ctrlKey: copy && process.platform !== "darwin",
          altKey: copy && process.platform === "darwin",
        }),
      );
      expect(tree.pastePaths).toHaveBeenCalledOnceWith(
        [entries[0].getPath()],
        copy ? "copy" : "cut",
        entries[3].getPath(),
      );
      expect(entries[0].isExpanded).toBeTrue();
    });
  }

  for (const end of ["escape", "outside", "dragend"]) {
    it(`releases a changed layout on ${end} even after the source disappears`, async () => {
      tree.selectEntry(entries[0]);
      drag("dragstart", rows[0]);
      fs.rmdirSync(entries[0].getPath());
      await tree.roots[0].directory.reloadAsync();
      expect(rows[0].isConnected).toBeTrue();
      if (end === "escape") window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      else if (end === "outside") drag("drop", document.body);
      else drag("dragend", rows[0]);
      expect(rows[0].isConnected).toBeFalse();
      expect(tree.selectedEntry()).toBe(tree.roots[0]);
      expect(tree.dragSource).toBeNull();
    });
  }

  it("keeps a file drag stable across sorting changes and a queued root refresh", async () => {
    const file = path.join(project, "aaa.txt");
    fs.writeFileSync(file, "test");
    const root = tree.roots[0];
    await root.directory.reloadAsync();
    const source = tree.treeEntryForPath(file);
    const previous = lumine.config.get("tree-view.sortFoldersBeforeFiles");
    tree.selectEntry(source);
    const row = tree.elementForTreeEntry(source);
    const order = tree.visibleRows.slice();
    drag("dragstart", row);
    drag("dragover", rows[2]);
    try {
      lumine.config.set("tree-view.sortFoldersBeforeFiles", !previous);
      const refreshed = tree.updateRoots();
      expect(tree.visibleRows).toEqual(order);
      expect(rows[2].isConnected).toBeTrue();
      drag("drop", rows[2]);
      await refreshed;
      expect(tree.pastePaths).toHaveBeenCalledOnceWith([file], "cut", entries[2].getPath());
      expect(tree.roots[0]).not.toBe(root);
      expect(tree.selectedPaths()).toEqual([file]);
    } finally {
      lumine.config.set("tree-view.sortFoldersBeforeFiles", previous);
    }
  });

  it("holds an incoming native drag across children and releases it on exit", async () => {
    dataTransfer.items.add(new File(["example"], "incoming.txt"));
    drag("dragenter", rows[0]);
    fs.rmdirSync(entries[0].getPath());
    await tree.roots[0].directory.reloadAsync();
    drag("dragleave", rows[0], rows[2]);
    drag("dragover", rows[2]);
    await waitForFrames(() => true);
    expect(rows[0].isConnected).toBeTrue();
    drag("dragleave", rows[2]);
    await waitForFrames(() => !tree.dragLayout);
    expect(rows[0].isConnected).toBeFalse();
    expect(tree.dropTargetRow).toBeNull();
  });

  it("keeps a Shift range joined across a directory dropped onto itself", () => {
    tree.selectRange(entries[1], entries[3]);
    drag("dragstart", rows[1]);
    drag("dragenter", rows[2]);
    drag("dragover", rows[2]);
    drag("drop", rows[2]);
    expect(rows[2]).not.toHaveClass("drag-over");
    expect(tree.pastePaths).not.toHaveBeenCalled();
    drag("dragend", rows[1]);

    tree.selectEntry(entries[0]);
    for (const type of ["mousedown", "mouseup", "click"]) {
      rows[4].dispatchEvent(new MouseEvent(type, { bubbles: true, shiftKey: true, detail: 1 }));
    }
    expect(tree.getSelectedEntries()).toEqual(entries);
    expect(rows.map((row) => getComputedStyle(row, "::before").borderRadius)).toEqual([
      "6px 6px 0px 0px",
      "0px",
      "0px",
      "0px",
      "0px 0px 6px 6px",
    ]);
  });

  it("preserves selected rows when the pointer leaves and clears a cancelled preview", () => {
    tree.selectRange(entries[0], entries[2]);
    drag("dragstart", rows[0]);
    drag("dragenter", rows[1]);
    drag("dragover", rows[1]);
    drag("dragleave", rows[1]);
    expect(rows[1]).toHaveClass("selected");
    expect(rows[1].getAttribute("aria-selected")).toBe("true");
    expect(getComputedStyle(rows[1], "::before").borderRadius).toBe("0px");

    drag("dragenter", rows[3]);
    expect(rows[3]).not.toHaveClass("selected");
    expect(rows[3].getAttribute("aria-selected")).toBe("false");
    entries[3].syncViews();
    expect(getComputedStyle(rows[3], "::before").backgroundColor).toBe(
      getComputedStyle(rows[0], "::before").backgroundColor,
    );
    drag("dragend", rows[0]);
    expect(tree.element.querySelector(".drag-over")).toBeNull();
    expect(tree.getSelectedEntries()).toEqual(entries.slice(0, 3));
  });

  it("tracks one target across child elements and sticky copies of the same directory", () => {
    tree.selectEntry(entries[0]);
    drag("dragstart", rows[0]);
    const row = tree.elementForTreeEntry(tree.roots[0]);
    const name = row.querySelector(".name");
    tree.renderStickyHeaderEntries([tree.roots[0]]);
    const sticky = tree.stickyHeaderList.firstElementChild;
    drag("dragenter", row);
    drag("dragenter", name, row);
    drag("dragleave", row, name);
    expect(row).toHaveClass("drag-over");
    drag("dragenter", sticky, name);
    drag("dragleave", name, sticky);
    expect(row).not.toHaveClass("drag-over");
    expect(sticky).toHaveClass("drag-over");
    tree.renderStickyHeaderEntries([]);
    expect(sticky).not.toHaveClass("drag-over");
    drag("dragend", rows[0]);
  });
});

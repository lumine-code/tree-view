const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const TreeView = require("../../lib/tree-view");

describe("TreeView drop targets and selection", () => {
  let originalPaths, project, tree, stylesheet, entries, rows, dataTransfer;

  beforeEach(async (t) => {
    originalPaths = lumine.project.getPaths();
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-drag-")));
    for (const name of ["a", "b", "c", "d", "e"]) fs.mkdirSync(path.join(project, name));
    lumine.project.setPaths([project]);
    stylesheet = lumine.themes.requireStylesheet(path.resolve(__dirname, "../../styles/main.css"));
    globalThis.attachToDOM(lumine.workspace.getElement());
    tree = new TreeView({});
    t.mock.method(tree, "pastePaths", async () => {});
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

  it("numbers conflicting files in tree order on an internal drop", async (t) => {
    const sources = entries.slice(0, 2).map((entry) => path.join(entry.getPath(), "model.png"));
    for (const [index, source] of sources.entries()) {
      fs.writeFileSync(source, String(index));
      await entries[index].expand();
    }
    const [first, second] = sources.map((source) => tree.treeEntryForPath(source));
    tree.selectEntry(second);
    tree.selectMultipleEntries(first);
    assert.deepEqual(tree.selectedPaths(), sources);
    tree.pastePaths.mock.restore();
    const confirm = t.mock.method(lumine.window, "confirm", async () => 0);
    const drop = t.mock.method(tree, "onDrop");
    const target = tree.elementForTreeEntry(entries[2]);
    drag("dragstart", tree.elementForTreeEntry(first));
    drag("dragover", target);
    drag("drop", target);
    drag("dragend", target);
    await drop.mock.calls.at(-1).result;

    assert.equal(confirm.mock.callCount(), 1);
    const folder = entries[2].getPath();
    assert.equal(fs.readFileSync(path.join(folder, "model.png"), "utf8"), "0");
    assert.equal(fs.readFileSync(path.join(folder, "model (2).png"), "utf8"), "1");
    assert.ok(sources.every((source) => !fs.existsSync(source)));
  });

  it("keeps the destination under the pointer until drop and publishes one new layout", async (t) => {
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
    const render = t.mock.method(tree, "renderVisibleRows");
    fs.renameSync(above.getPath(), path.join(project, "moved"));
    await root.directory.reloadAsync();
    fs.mkdirSync(path.join(project, "added"));
    await root.directory.reloadAsync();
    assert.equal(render.mock.callCount(), 0);
    assert.equal(target.getBoundingClientRect().top, top);
    assert.ok(target.classList.contains("drag-over"));
    for (const row of [rows[0], childRow]) {
      assert.equal(row.isConnected, true);
      assert.equal(row.getAttribute("aria-disabled"), "true");
      const style = getComputedStyle(row.querySelector(".name"));
      assert.equal(style.textDecorationLine, "line-through");
      assert.equal(style.opacity, "0.5");
    }
    assert.equal(
      tree.visibleRows.some((entry) => entry.name === "moved"),
      false,
    );
    drag("drop", target);
    assert.deepEqual(globalThis.callArgs(tree.pastePaths), [
      [[entries[4].getPath()], "cut", entries[2].getPath()],
    ]);
    assert.equal(render.mock.callCount(), 1);
    assert.equal(rows[0].isConnected, false);
    assert.equal(childRow.isConnected, false);
    assert.deepEqual(
      tree.visibleRows.slice(1).map((entry) => entry.name),
      ["added", "b", "c", "d", "e", "moved"],
    );
    drag("dragend", rows[4]);
    assert.equal(render.mock.callCount(), 1);
  });

  it("rejects a retired target including its sticky copy and a replacement at the same path", async () => {
    tree.selectEntry(entries[4]);
    drag("dragstart", rows[4]);
    tree.renderStickyHeaderEntries([entries[0]]);
    const sticky = tree.stickyHeaderList.firstElementChild;
    drag("dragover", sticky);
    fs.rmdirSync(entries[0].getPath());
    tree.roots[0].directory.reload();
    assert.ok(!sticky.classList.contains("drag-over"));
    assert.ok(sticky.classList.contains("retired-during-drag"));
    fs.mkdirSync(entries[0].getPath());
    await tree.roots[0].directory.reloadAsync();
    drag("dragover", rows[0]);
    assert.ok(!rows[0].classList.contains("drag-over"));
    drag("drop", rows[0]);
    assert.equal(tree.pastePaths.mock.callCount(), 0);
    assert.notEqual(tree.visibleRows[1], entries[0]);
    assert.equal(tree.visibleRows[1].getPath(), entries[0].getPath());
  });

  it("retires a same-name replacement found in a single scan", async () => {
    tree.selectEntry(entries[4]);
    drag("dragstart", rows[4]);
    drag("dragover", rows[0]);
    const old = entries[0].getPath();
    fs.renameSync(old, old + "-old");
    fs.mkdirSync(old);
    await tree.roots[0].directory.reloadAsync();
    assert.ok(rows[0].classList.contains("retired-during-drag"));
    drag("drop", rows[0]);
    assert.equal(tree.pastePaths.mock.callCount(), 0);
    const replacement = tree.treeEntryForPath(old);
    assert.notEqual(replacement, entries[0]);
    drag("dragstart", rows[4]);
    drag("drop", tree.elementForTreeEntry(replacement));
    assert.deepEqual(globalThis.callArgs(tree.pastePaths), [[[entries[4].getPath()], "cut", old]]);
  });

  it("retires a dragged file when a named refresh finds a replacement at the same path", async () => {
    const root = tree.roots[0];
    const file = path.join(project, "dragged.txt");
    fs.writeFileSync(file, "first");
    await root.directory.reloadAsync();
    const previous = tree.treeEntryForPath(file);
    const row = tree.elementForTreeEntry(previous);
    tree.selectEntry(previous);
    drag("dragstart", row);
    const staging = path.join(project, "staging");
    fs.writeFileSync(staging, "replacement");
    fs.renameSync(staging, file);
    await root.directory.reloadAsync({ rescan: true, changedNames: new Set(["dragged.txt"]) });
    assert.ok(previous.retired && row.isConnected, "old drag source retired in place");
    drag("drop", rows[0]);
    assert.equal(tree.pastePaths.mock.callCount(), 0);
    assert.ok(tree.treeEntryForPath(file) !== previous, "new file owns a different entry");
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
      assert.equal(tree.pastePaths.mock.callCount(), 0);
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
      assert.deepEqual(globalThis.callArgs(tree.pastePaths), [
        [[entries[0].getPath()], copy ? "copy" : "cut", entries[3].getPath()],
      ]);
      assert.equal(entries[0].isExpanded, true);
    });
  }

  for (const end of ["escape", "outside", "dragend"]) {
    it(`releases a changed layout on ${end} even after the source disappears`, async () => {
      tree.selectEntry(entries[0]);
      drag("dragstart", rows[0]);
      fs.rmdirSync(entries[0].getPath());
      await tree.roots[0].directory.reloadAsync();
      assert.equal(rows[0].isConnected, true);
      if (end === "escape") window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      else if (end === "outside") drag("drop", document.body);
      else drag("dragend", rows[0]);
      assert.equal(rows[0].isConnected, false);
      assert.equal(tree.selectedEntry(), tree.roots[0]);
      assert.equal(tree.dragSource, null);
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
      assert.deepEqual(tree.visibleRows, order);
      assert.equal(rows[2].isConnected, true);
      drag("drop", rows[2]);
      await refreshed;
      assert.deepEqual(globalThis.callArgs(tree.pastePaths), [
        [[file], "cut", entries[2].getPath()],
      ]);
      assert.notEqual(tree.roots[0], root);
      assert.deepEqual(tree.selectedPaths(), [file]);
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
    assert.equal(rows[0].isConnected, true);
    drag("dragleave", rows[2]);
    await waitForFrames(() => !tree.dragLayout);
    assert.equal(rows[0].isConnected, false);
    assert.equal(tree.dropTargetRow, null);
  });

  it("keeps a Shift range joined across a directory dropped onto itself", () => {
    tree.selectRange(entries[1], entries[3]);
    drag("dragstart", rows[1]);
    drag("dragenter", rows[2]);
    drag("dragover", rows[2]);
    drag("drop", rows[2]);
    assert.ok(!rows[2].classList.contains("drag-over"));
    assert.equal(tree.pastePaths.mock.callCount(), 0);
    drag("dragend", rows[1]);

    tree.selectEntry(entries[0]);
    for (const type of ["mousedown", "mouseup", "click"]) {
      rows[4].dispatchEvent(new MouseEvent(type, { bubbles: true, shiftKey: true, detail: 1 }));
    }
    assert.deepEqual(tree.getSelectedEntries(), entries);
    assert.deepEqual(
      rows.map((row) => getComputedStyle(row, "::before").borderRadius),
      ["6px 6px 0px 0px", "0px", "0px", "0px", "0px 0px 6px 6px"],
    );
  });

  it("preserves selected rows when the pointer leaves and clears a cancelled preview", () => {
    tree.selectRange(entries[0], entries[2]);
    drag("dragstart", rows[0]);
    drag("dragenter", rows[1]);
    drag("dragover", rows[1]);
    drag("dragleave", rows[1]);
    assert.ok(rows[1].classList.contains("selected"));
    assert.equal(rows[1].getAttribute("aria-selected"), "true");
    assert.equal(getComputedStyle(rows[1], "::before").borderRadius, "0px");

    drag("dragenter", rows[3]);
    assert.ok(!rows[3].classList.contains("selected"));
    assert.equal(rows[3].getAttribute("aria-selected"), "false");
    entries[3].syncViews();
    assert.equal(
      getComputedStyle(rows[3], "::before").backgroundColor,
      getComputedStyle(rows[0], "::before").backgroundColor,
    );
    drag("dragend", rows[0]);
    assert.equal(tree.element.querySelector(".drag-over"), null);
    assert.deepEqual(tree.getSelectedEntries(), entries.slice(0, 3));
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
    assert.ok(row.classList.contains("drag-over"));
    drag("dragenter", sticky, name);
    drag("dragleave", name, sticky);
    assert.ok(!row.classList.contains("drag-over"));
    assert.ok(sticky.classList.contains("drag-over"));
    tree.renderStickyHeaderEntries([]);
    assert.ok(!sticky.classList.contains("drag-over"));
    drag("dragend", rows[0]);
  });
});

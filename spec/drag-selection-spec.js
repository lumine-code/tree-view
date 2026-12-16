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

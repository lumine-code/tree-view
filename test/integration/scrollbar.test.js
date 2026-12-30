const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ipcRenderer } = require("electron");
const TreeView = require("../../lib/tree-view");
const TreeEntry = require("../../lib/rows/tree-entry");

describe("Tree View scrollbar with sticky directory headers", () => {
  let originalPaths, projectPath, fixture, treeView, stylesheet, motion;

  beforeEach(async (t) => {
    originalPaths = lumine.project.getPaths();
    projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-rail-")));
    const nested = path.join(projectPath, "source", "nested");
    fs.mkdirSync(nested, { recursive: true });
    for (let index = 0; index < 100; index++) {
      fs.writeFileSync(
        path.join(nested, `sample-${String(index).padStart(3, "0")}.txt`),
        "sample\n",
      );
    }
    lumine.project.setPaths([projectPath]);
    stylesheet = lumine.styles.addStyleSheet(
      fs.readFileSync(path.join(__dirname, "../../styles/main.css"), "utf8"),
      { priority: 1000 },
    );
    fixture = document.createElement("div");
    fixture.className = "item-views";
    fixture.style.cssText =
      "position:fixed;left:40px;top:40px;width:320px;height:220px;z-index:10000";
    // Wheel navigation subscribes to this query when the tree is constructed.
    const media = window.matchMedia.bind(window);
    motion = Object.assign(new EventTarget(), { matches: false });
    t.mock.method(window, "matchMedia", (query) =>
      query === "(prefers-reduced-motion: reduce)" ? motion : media(query),
    );
    treeView = new TreeView({});
    treeView.element.style.cssText = "width:100%;height:100%";
    fixture.appendChild(treeView.element);
    globalThis.attachToDOM(fixture);
    await treeView.roots[0].expand();
    await treeView.treeEntryForPath(path.join(projectPath, "source")).expand();
    await treeView.treeEntryForPath(nested).expand();
    await settle();
  });

  afterEach(async () => {
    await treeView?.destroy();
    fixture?.remove();
    stylesheet?.dispose();
    lumine.project.setPaths(originalPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function settle() {
    let frames = 0;
    await waitForFrames(() => ++frames === 3);
  }

  it("scrolls the tree from its focus owner without moving the selected entry", () => {
    lumine.config.set("core.smoothScrolling", false);
    treeView.selectEntry(treeView.roots[0]);
    treeView.focus();
    const port = treeView.scroller;
    port.scrollTop = 0;
    const height = treeView.getContentViewportHeight();
    assert.ok(height > 0);
    for (const type of ["keydown", "keyup"])
      treeView.element.dispatchEvent(
        new KeyboardEvent(type, {
          key: "PageDown",
          code: "PageDown",
          altKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    assert.ok(Math.abs(port.scrollTop - height / 16) <= 1);
    assert.equal(treeView.selectedEntry(), treeView.roots[0]);
  });

  it("scrolls immediately when reduced motion is enabled on an open tree", async () => {
    lumine.config.set("core.smoothScrolling", true);
    treeView.selectEntry(treeView.roots[0]);
    treeView.focus();
    motion.matches = true;
    motion.dispatchEvent(new Event("change"));
    const height = treeView.getContentViewportHeight();
    assert.ok(height > 0);
    await lumine.commands.dispatch(treeView.element, "core:scroll-down");
    assert.equal(treeView.scrollNavigation.active, false);
    assert.ok(Math.abs(treeView.scroller.scrollTop - height / 4) <= 1);
    assert.equal(treeView.selectedEntry(), treeView.roots[0]);
  });

  it("stops a pending scroll step when the next selected entry is already visible", async () => {
    lumine.config.set("core.smoothScrolling", true);
    treeView.selectEntry(treeView.roots[0]);
    treeView.focus();
    await lumine.commands.dispatch(treeView.element, "core:scroll-down");
    const finished = treeView.scrollNavigation.finished;
    assert.equal(treeView.scrollNavigation.active, true);
    await lumine.commands.dispatch(treeView.element, "core:move-down");
    assert.equal(treeView.scrollNavigation.active, false);
    await finished;
    assert.equal(treeView.selectedEntry(), treeView.visibleRows[1]);
    assert.equal(treeView.scroller.scrollTop, 0);
  });

  describe("large expanded trees", () => {
    let nested, extra;
    beforeEach(async () => {
      nested = treeView.visibleRows[2];
      extra = Array.from({ length: 1600 }, (_, i) => {
        const name = "photo-" + String(i).padStart(4, "0") + ".JPG";
        const item = { name, path: path.join(nested.getPath(), name), symlink: false };
        return treeView.registerTreeEntry(
          new TreeEntry(treeView, { item, kind: "file", parent: nested }),
        );
      });
      nested.children.push(...extra);
      treeView.setStickyHeaderMode("directories");
      treeView.rebuildVisibleRows();
      await settle();
    });

    function checkCoverage() {
      const { scroller, visibleRows, rowViews } = treeView;
      const first = treeView.indexAtOffset(scroller.scrollTop);
      const last = treeView.indexAtOffset(scroller.scrollTop + scroller.clientHeight);
      assert.ok(rowViews.size < 80);
      const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
      for (let i = first; i <= last; i++) {
        const entry = visibleRows[i];
        const row = treeView.elementForTreeEntry(entry);
        assert.equal(row?.treeEntry, entry);
        assert.ok(Math.abs(row.getBoundingClientRect().top - (origin + entry.top)) <= 1);
      }
    }

    it("publishes one projection and selection when collapsing a large selected subtree", async (t) => {
      const root = treeView.roots[0];
      treeView.selectRange(extra[0], extra.at(-1));
      const changes = [];
      const observer = treeView.onDidChangeSelection(({ paths }) => changes.push(paths));
      t.after(() => observer.dispose());
      const rebuild = t.mock.method(treeView, "rebuildVisibleRows");
      root.collapse(true);
      assert.equal(rebuild.mock.callCount(), 1);
      assert.deepEqual(changes, [[projectPath]]);
      assert.ok(treeView.selectedEntry() === root, "the collapsed root owns selection");
      assert.equal(treeView.treeEntries.size, 1);
      await root.expand();
      assert.equal(root.children[0].isExpanded, false);
      assert.equal(treeView.visibleRows.length, 2);
    });

    for (const reset of [false, true]) {
      it(`restores the first visible frame after hidden edits with reset=${reset}`, async (t) => {
        fixture.style.width = "130px";
        await settle();
        const anchor = extra[740];
        treeView.setScrollTop(anchor.top + 5);
        treeView.setScrollLeft(24);
        await settle();
        const left = treeView.scroller.scrollLeft;
        const offset = treeView.scroller.scrollTop - anchor.top;
        assert.ok(Math.abs(offset - 5) <= 1);
        assert.ok(left > 0);
        const row = treeView.elementForTreeEntry(anchor);
        const render = t.mock.method(treeView, "renderVisibleRows");
        treeView.setDockVisible(true);
        treeView.setDockVisible(false);
        fixture.style.display = "none";
        if (!reset) await settle();
        for (const removed of extra.slice(0, 3)) {
          treeView.applyDirectoryListing(nested, { added: [], removed: new Set([removed.item]) });
        }
        treeView.scroller.dispatchEvent(new Event("scroll"));
        assert.equal(render.mock.callCount(), 0);
        assert.equal(treeView.scrollPosition.top, anchor.top + offset);
        if (reset) {
          treeView.setScrollTop(0);
          treeView.setScrollLeft(0);
        }
        fixture.style.display = "";
        treeView.setDockVisible(true);
        const check = () => {
          checkCoverage();
          assert.ok(Math.abs(treeView.scroller.scrollTop - (reset ? 0 : anchor.top + offset)) <= 1);
          assert.equal(treeView.scroller.scrollLeft, reset ? 0 : left);
          assert.equal(treeView.stickyHeaderList.childElementCount, reset ? 0 : 3);
          if (!reset)
            assert.ok(treeView.elementForTreeEntry(anchor) === row, "anchor stayed mounted");
        };
        await new Promise(requestAnimationFrame);
        check();
        await settle();
        check();
        assert.equal(render.mock.callCount(), 1);
      });
    }

    it("covers jumps and reversals before paint, including a wheel over sticky headers", async () => {
      lumine.config.set("core.smoothScrolling", false);
      lumine.config.set("core.wheelScrollMultiplier", 1);
      checkCoverage();
      for (const deltaY of [530, 12200, 16800, -21200, 32000, -50000]) {
        const target = treeView.stickyHeaderList.lastElementChild ?? treeView.scroller;
        const event = new WheelEvent("wheel", { deltaY, cancelable: true, bubbles: true });
        target.dispatchEvent(event);
        assert.equal(event.defaultPrevented, true);
        await treeView.scrollNavigation.finished;
        checkCoverage();
        assert.equal(treeView.scrollPosition.top, treeView.scroller.scrollTop);
      }
      assert.equal(treeView.scroller.scrollTop, 0);
    });

    it("keeps the same rows mounted when repeatedly scanning a short range", () => {
      const start = extra[700].top;
      const end = extra[706].top;
      treeView.setScrollTop(start);
      treeView.setScrollTop(end);
      const rows = Array.from(treeView.list.children);
      for (const top of [start, end, start, end]) {
        treeView.setScrollTop(top);
        checkCoverage();
        assert.equal(treeView.list.childElementCount, rows.length);
        assert.ok(rows.every((row, i) => treeView.list.children[i] === row));
      }

      const previous = treeView.elementForTreeEntry(extra[700]);
      treeView.setScrollTop(extra[1100].top);
      checkCoverage();
      assert.equal(previous.isConnected, false);
      assert.equal(previous.treeEntry, null);
      assert.equal(previous.file, null);
      assert.equal(previous.getPath(), undefined);
      assert.equal(extra[700].mountedViews, null);
      assert.equal(extra[700].views.size, 0);
    });

    it("publishes a consecutive refill as one insertion and keeps retained rows connected", () => {
      const observer = new MutationObserver(() => {});
      observer.observe(treeView.list, { childList: true });
      try {
        treeView.setScrollTop(extra[700].top);
        const inserted = observer.takeRecords().filter(({ addedNodes }) => addedNodes.length);
        assert.equal(inserted.length, 1);
        assert.ok(inserted[0].addedNodes.length > 1);
        checkCoverage();
        const retained = treeView.elementForTreeEntry(extra[706]);
        treeView.setScrollTop(extra[706].top);
        assert.equal(treeView.elementForTreeEntry(extra[706]), retained);
        assert.ok(
          observer
            .takeRecords()
            .every(({ removedNodes }) => !Array.from(removedNodes).includes(retained)),
        );
        checkCoverage();
      } finally {
        observer.disconnect();
      }
    });

    it("keeps live rows across repeated multi-step reversals and releases them on a jump", () => {
      const scan = () => {
        for (const step of [0, 6, 12, 18, 24, 30, 36, 30, 24, 18, 12, 6, 0]) {
          treeView.setScrollTop(extra[700 + step].top);
          checkCoverage();
        }
      };
      scan();
      const rows = [...treeView.rowViews];
      scan();
      for (const [entry, view] of rows) assert.equal(treeView.rowViews.get(entry), view);
      treeView.setScrollTop(extra[1200].top);
      checkCoverage();
      for (const [entry] of rows) assert.equal(entry.views.size, 0);
    });

    it("mounts a retired row when scrolling through a frozen drag layout", () => {
      const transfer = new DataTransfer();
      const source = treeView.visibleRows[3];
      treeView.selectEntry(source);
      const sourceRow = treeView.elementForTreeEntry(source);
      sourceRow.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: transfer }),
      );
      const removed = extra[1000];
      assert.equal(treeView.elementForTreeEntry(removed), null);
      treeView.applyDirectoryListing(nested, { removed: new Set([removed.item]), added: [] });
      treeView.setScrollTop(removed.top);
      checkCoverage();
      const retired = treeView.elementForTreeEntry(removed);
      assert.ok(retired.classList.contains("retired-during-drag"));
      assert.equal(sourceRow.isConnected, true);
      sourceRow.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: transfer }));
      assert.equal(retired.isConnected, false);
      assert.ok(!treeView.visibleRows.includes(removed));
      checkCoverage();
    });

    it("keeps live interaction targets while unrelated rows leave the DOM", () => {
      const entries = treeView.visibleRows.slice(4, 8);
      const [hover, menu, drag, ordinary] = entries.map((e) => treeView.elementForTreeEntry(e));
      treeView.setHoveredRow(hover);
      menu.setAttribute("data-context-menu-hover", "");
      treeView.dragSource = drag.treeEntry;
      treeView.setScrollTop(16000);
      checkCoverage();
      assert.equal(ordinary.isConnected, false);
      assert.equal(hover.hasAttribute("data-tree-hover"), true);
      for (const row of [hover, menu, drag]) assert.equal(row.isConnected, true);
      treeView.setScrollTop(0);
      assert.equal(treeView.elementForTreeEntry(entries[0]), hover);
      menu.removeAttribute("data-context-menu-hover");
      treeView.element.dispatchEvent(new Event("dragend"));
      treeView.setHoveredRow(null);
      treeView.setScrollTop(16000);
      for (const row of [hover, menu, drag]) assert.equal(row.isConnected, false);
    });

    it("keeps the selection and anchor across reordering and reveals an offscreen keyboard target", () => {
      const target = extra[1000];
      assert.equal(treeView.elementForTreeEntry(target), null);
      treeView.selectEntry(target);
      treeView.scrollToEntry(target);
      checkCoverage();
      assert.equal(treeView.elementForTreeEntry(target).getAttribute("aria-selected"), "true");
      assert.equal(treeView.elementForTreeEntry(target).getAttribute("aria-posinset"), "1001");
      assert.equal(treeView.elementForTreeEntry(target).getAttribute("aria-setsize"), "1700");
      const offset = target.top - treeView.scrollPosition.top;
      nested.children.splice(nested.children.indexOf(extra[0]), 1);
      treeView.rebuildVisibleRows();
      assert.ok(Math.abs(target.top - treeView.scrollPosition.top - offset) <= 1);
      treeView.selectRange(extra[50], target);
      assert.equal(treeView.getSelectedEntries().length, 951);
      assert.equal(treeView.keyboardEntry(), target);
      treeView.scrollToEntry(extra[50]);
      assert.ok(treeView.elementForTreeEntry(extra[50]).classList.contains("selected"));
      treeView.scrollToBottom();
      checkCoverage();
      assert.equal(treeView.selectedEntry(), treeView.visibleRows.at(-1));
    });

    it("keeps unchanged width measurements when earlier files disappear", () => {
      const widths = treeView.list.querySelector(".tree-view-widths");
      const late = Array.from(widths.children).find((block) =>
        block.textContent.includes(extra[1200].name),
      );
      const text = late.firstChild;
      treeView.applyDirectoryListing(nested, {
        added: [],
        removed: new Set(extra.slice(0, 40).map((entry) => entry.item)),
      });
      assert.equal(widths.textContent.includes(extra[0].name), false);
      assert.equal(text.isConnected, true);
      assert.equal(late.firstChild, text);
      checkCoverage();
    });

    it("keeps the window mounted when a temporary file crosses the layout threshold", () => {
      // Three ancestors plus 254 files. Drop one file and put it back
      // without changing the viewport or rebuilding offscreen icons.
      nested.children = extra.slice(0, 254);
      treeView.rebuildVisibleRows();
      treeView.setScrollTop(extra[130].top);
      const views = [...treeView.rowViews];
      const temporary = nested.children.pop();
      for (let i = 0; i < 3; i++) {
        treeView.rebuildVisibleRows();
        checkCoverage();
        nested.children.push(temporary);
        treeView.rebuildVisibleRows();
        checkCoverage();
        nested.children.pop();
      }
      for (const [entry, view] of views)
        assert.ok(treeView.rowViews.get(entry) === view, "retained row and icon");
    });

    it("uses the width of an offscreen row, shrinks after removal and returns to normal flow", async () => {
      const wide = extra[800];
      wide.name = "W".repeat(150) + ".jpg";
      treeView.rebuildVisibleRows();
      await settle();
      assert.equal(treeView.elementForTreeEntry(wide), null);
      const width = treeView.scroller.scrollWidth;
      assert.ok(width > 700);
      treeView.scrollToEntry(wide);
      checkCoverage();
      assert.equal(treeView.scroller.scrollWidth, width);
      const row = treeView.elementForTreeEntry(wide);
      assert.ok(row.scrollWidth <= row.clientWidth + 1);
      nested.children.splice(nested.children.indexOf(wide), 1);
      treeView.rebuildVisibleRows();
      assert.ok(treeView.scroller.scrollWidth < width);
      nested.children.length = 100;
      treeView.rebuildVisibleRows();
      assert.equal(treeView.list.style.height, "");
      assert.equal(treeView.list.querySelector(".tree-view-widths"), null);
      assert.equal(treeView.rowViews.size, treeView.visibleRows.length);
      for (const view of treeView.rowViews.values()) assert.equal(view.element.style.top, "");
    });
  });

  it("scrolls within a branch without changing the mounted rows or sticky styles", async (t) => {
    treeView.setStickyHeaderMode("directories");
    const port = treeView.scroller;
    port.scrollTop = 300;
    await settle();
    const headers = Array.from(treeView.stickyHeaderList.children);
    assert.equal(headers.length, 3);
    const observer = new MutationObserver(() => {});
    for (const element of [treeView.list, treeView.stickyHeaderLayer])
      observer.observe(element, { childList: true, attributes: true, subtree: true });
    const depth = t.mock.method(headers[1].style, "setProperty");
    const sync = t.mock.method(headers[1].treeRowView, "sync");
    const collect = t.mock.method(treeView, "collectStickyHeaderEntries");
    const icons = t.mock.method(lumine.icons, "applyTo");
    try {
      for (let i = 1; i <= 100; i++) {
        port.scrollTop = 300 + i;
        port.dispatchEvent(new Event("scroll"));
      }
      assert.equal(treeView.scrollPosition.top, 400);
      assert.deepEqual(observer.takeRecords(), []);
      assert.equal(depth.mock.callCount(), 0);
      assert.equal(sync.mock.callCount(), 0);
      assert.equal(collect.mock.callCount(), 0);
      assert.equal(icons.mock.callCount(), 0);
      assert.deepEqual(Array.from(treeView.stickyHeaderList.children), headers);
    } finally {
      observer.disconnect();
    }
  });

  it("publishes a collapsed branch once and keeps status updates local to its row views", async (t) => {
    treeView.setStickyHeaderMode("directories");
    treeView.setScrollTop(300);
    await settle();
    const nested = treeView.visibleRows[2];
    const ordinary = treeView.elementForTreeEntry(nested);
    const sticky = treeView.stickyHeaderList.lastElementChild;
    assert.equal(sticky.treeEntry, nested);
    const snapshot = t.mock.method(treeView, "updateSelectionSnapshot");
    const paint = t.mock.method(treeView, "updateStickyHeaderOverlay");
    const readStatusResult = { status: "modified", staged: true };
    t.mock.method(nested.directory, "readStatus", () => readStatusResult);
    nested.directory.updateStatus(null);
    assert.ok(ordinary.classList.contains("status-staged"));
    assert.ok(sticky.classList.contains("status-staged"));
    assert.equal(snapshot.mock.callCount(), 0);
    assert.equal(treeView.stickyHeaderUpdateFrame.pending, false);
    assert.equal(nested.children.length, 100);
    nested.collapse();
    assert.equal(snapshot.mock.callCount(), 1);
    assert.equal(paint.mock.callCount(), 1);
    assert.equal(treeView.rowViews.size, 3);
    assert.equal(treeView.stickyHeaderLayer.hidden, true);
  });

  for (const sticky of [false, true]) {
    it(`keeps the original highlight when scrolling a ${sticky ? "pinned" : "regular"} row under the pointer`, async () => {
      const send = (input) => ipcRenderer.invoke("lumine:window", "sendInputEvent", input);
      const highlight = "rgb(31, 98, 167)";
      treeView.element.style.setProperty("--background-color-highlight", highlight);
      treeView.setStickyHeaderMode("directories");
      await settle();
      const selected = treeView.getSelectionSnapshot();
      const from = treeView.elementForTreeEntry(treeView.visibleRows[sticky ? 1 : 6]);
      const bounds = from.getBoundingClientRect();
      const x = Math.round(bounds.left + 115);
      const y = Math.round(bounds.top + bounds.height / 2);
      const background = (row) =>
        getComputedStyle(row, row.matches(".tree-view-row") ? "::before" : null).backgroundColor;
      // Changing hover markers on a list ancestor invalidates styles for
      // every mounted file. Watch the writes even when a move undoes them.
      const mutations = [];
      const observer = new MutationObserver((records) => mutations.push(...records));
      for (const element of [
        treeView.viewport,
        treeView.scroller,
        treeView.list,
        treeView.stickyHeaderLayer,
        treeView.stickyHeaderList,
      ]) {
        observer.observe(element, {
          attributeFilter: ["data-scroll-hover-muted", "data-scroll-hover", "data-tree-hover"],
        });
      }
      try {
        await send({ type: "mouseMove", x, y });
        await waitForFrames(() => from.matches(":hover"), {
          frames: 60,
          description: "initial row hover",
        });
        assert.equal(background(from), highlight);
        let finished = false;
        treeView.scroller.addEventListener(
          "scrollend",
          () => {
            finished = true;
          },
          { once: true },
        );
        await send({ type: "mouseWheel", x, y, deltaX: 0, deltaY: -30, canScroll: true });
        await waitForFrames(() => finished && treeView.scroller.scrollTop > bounds.height / 2, {
          frames: 90,
          description: "the wheel gesture to settle",
        });
        const row = document
          .elementFromPoint(x, y)
          .closest(".tree-view-row, .tree-view-sticky-header-row");
        assert.equal(row.matches(".tree-view-sticky-header-row"), sticky);
        assert.notEqual(row, from);
        assert.equal(from.hasAttribute("data-tree-hover"), true);
        assert.equal(background(from), highlight);
        assert.notEqual(background(row), highlight);
        row.setAttribute("data-context-menu-hover", "");
        assert.equal(background(row), highlight);
        row.removeAttribute("data-context-menu-hover");
        assert.notEqual(background(row), highlight);
        await send({ type: "mouseMove", x: x + 1, y });
        await waitForFrames(() => background(row) === highlight, {
          frames: 60,
          description: "pointer motion to release hover",
        });
        assert.notEqual(background(from), highlight);
        assert.equal(background(row), highlight);
        // The held path may now start on a pinned copy outside the scroller.
        // A subsequent scroll must preserve that exact row as well.
        treeView.scroller.scrollTop += 5;
        await waitForFrames(() => treeView.scrollPosition.top === treeView.scroller.scrollTop, {
          frames: 60,
          description: "the next scroll after moving the pointer",
        });
        assert.equal(row.hasAttribute("data-tree-hover"), true);
        assert.equal(background(row), highlight);
        assert.equal(from.hasAttribute("data-tree-hover"), false);
        assert.equal(treeView.getSelectionSnapshot(), selected);
        mutations.push(...observer.takeRecords());
        assert.deepEqual(
          mutations.map((record) => record.attributeName),
          [],
        );
      } finally {
        observer.disconnect();
        await send({ type: "mouseMove", x: 5, y: 5 });
      }
      await waitForFrames(() => !treeView.viewport.querySelector("[data-tree-hover]"), {
        frames: 60,
        description: "pointer leaving the tree to clear row hover",
      });
    });
  }

  it("retains hover when scrolling retargets the pointer before scroll dispatch", () => {
    const from = treeView.elementForTreeEntry(treeView.visibleRows[6]);
    const row = treeView.elementForTreeEntry(treeView.visibleRows[7]);
    pointer(from, "pointerover", 120, 110);
    treeView.scroller.scrollTop = 30;
    pointer(row, "pointerover", 120, 110);
    assert.equal(from.hasAttribute("data-tree-hover"), true);
    assert.equal(row.hasAttribute("data-tree-hover"), false);

    pointer(row, "pointermove", 121, 110);
    assert.equal(from.hasAttribute("data-tree-hover"), false);
    assert.equal(row.hasAttribute("data-tree-hover"), true);
  });

  it("releases a hovered header or file as soon as its row is unmounted", async () => {
    treeView.setStickyHeaderMode("directories");
    treeView.setScrollTop(300);
    await settle();
    const header = treeView.stickyHeaderList.lastElementChild.header;
    pointer(header, "pointermove", 120, 110);
    assert.equal(header.hasAttribute("data-tree-hover"), true);
    treeView.setScrollTop(0);
    await settle();
    assert.equal(header.isConnected, false);
    assert.equal(header.hasAttribute("data-tree-hover"), false);
    assert.equal(treeView.hoveredRow, null);

    const row = treeView.elementForTreeEntry(treeView.visibleRows[3]);
    pointer(row, "pointerover", 120, 110);
    assert.equal(row.hasAttribute("data-tree-hover"), false);
    pointer(row.fileName, "pointermove", 121, 110);
    assert.equal(row.hasAttribute("data-tree-hover"), true);
    treeView.visibleRows[2].collapse();
    assert.equal(row.isConnected, false);
    assert.equal(row.hasAttribute("data-tree-hover"), false);
    assert.equal(treeView.hoveredRow, null);
  });

  function pointer(target, type, x, y) {
    target.dispatchEvent(
      new PointerEvent(type, {
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        pointerId: 1,
        clientX: x,
        clientY: y,
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  function expectWholeTrack(track, expectedViewport) {
    const rect = track.getBoundingClientRect();
    const viewport = treeView.scroller.getBoundingClientRect();
    const geometry = lumine.scrollbars.getGeometry(treeView.scroller);
    assert.equal(geometry.layout, "overlay");
    assert.equal(geometry.viewportHeight, expectedViewport);
    assert.equal(geometry.canScrollHorizontally, false);
    assert.equal(rect.top, viewport.top);
    assert.equal(rect.bottom, viewport.bottom);
    // Test actual pointer targets, including the part painted by every pinned
    // directory. A visually complete rail behind those rows is still unusable.
    for (let y = rect.top + 2; y < rect.bottom; y += 8) {
      assert.equal(track.contains(document.elementFromPoint(rect.right - 3, y)), true);
    }
    return rect;
  }

  async function horizontalGeometry(layout = "overlay") {
    fixture.style.width = "120px";
    treeView.scroller.dataset.scrollbarLayout = layout;
    await waitForFrames(
      () => {
        const geometry = lumine.scrollbars.getGeometry(treeView.scroller);
        const inset = layout === "overlay" ? geometry.horizontalSize : 0;
        return (
          geometry.layout === layout &&
          geometry.canScrollHorizontally &&
          geometry.scrollEndInset === inset &&
          treeView.scrollEndInset === inset
        );
      },
      { frames: 60, description: `the ${layout} horizontal rail and its published end inset` },
    );
    await settle();
    return lumine.scrollbars.getGeometry(treeView.scroller);
  }

  for (const layout of ["overlay", "gutter"]) {
    it(`reveals the whole last row above the horizontal ${layout} rail with Down and End`, async () => {
      const geometry = await horizontalGeometry(layout);
      const last = treeView.visibleRows.at(-1);
      const rail = treeView.viewport.querySelector(".lumine-scrollbar.horizontal");
      const expectLastRowVisible = () => {
        const row = treeView.elementForTreeEntry(last).getBoundingClientRect();
        assert.equal(treeView.selectedEntry(), last);
        assert.ok(row.bottom <= rail.getBoundingClientRect().top + 1);
        assert.ok(Math.abs(treeView.scroller.scrollTop - treeView.maxScrollTop()) <= 1);
        assert.ok(
          Math.abs(
            treeView.maxScrollTop() -
              (treeView.scroller.scrollHeight - treeView.scroller.clientHeight),
          ) <= 1,
        );
        assert.ok(Math.abs(treeView.scrollBottom() - treeView.rowTops.at(-1)) <= 1);
      };
      assert.equal(
        treeView.getContentViewportHeight(),
        treeView.scroller.clientHeight - geometry.scrollEndInset,
      );

      treeView.setScrollTop(0);
      treeView.selectEntry(treeView.visibleRows.at(-2));
      treeView.moveDown();
      await settle();
      expectLastRowVisible();

      treeView.setScrollTop(0);
      treeView.scrollToBottom();
      await settle();
      expectLastRowVisible();
    });
  }

  it("drops the overlay end inset and reconciles the cached offset when horizontal overflow ends", async () => {
    const geometry = await horizontalGeometry();
    treeView.scrollToBottom();
    await settle();
    const maximumWithRail = treeView.maxScrollTop();
    fixture.style.width = "1000px";
    await waitForFrames(
      () => {
        const geometry = lumine.scrollbars.getGeometry(treeView.scroller);
        return !geometry.canScrollHorizontally && geometry.scrollEndInset === 0;
      },
      { frames: 60, description: "the horizontal overlay end inset to be removed" },
    );
    await settle();

    assert.equal(treeView.scrollEndInset, 0);
    assert.ok(Math.abs(treeView.maxScrollTop() - (maximumWithRail - geometry.scrollEndInset)) <= 1);
    assert.ok(
      Math.abs(
        treeView.maxScrollTop() - (treeView.scroller.scrollHeight - treeView.scroller.clientHeight),
      ) <= 1,
    );
    assert.equal(treeView.scrollPosition.top, treeView.scroller.scrollTop);
    assert.ok(Math.abs(treeView.scrollPosition.top - treeView.maxScrollTop()) <= 1);
  });

  it("settles End above a horizontal overlay that appears after the synchronous reveal", async () => {
    fixture.style.width = "120px";
    treeView.scrollToBottom();
    const last = treeView.selectedEntry();
    await horizontalGeometry();

    const rail = treeView.viewport.querySelector(".lumine-scrollbar.horizontal");
    const row = treeView.elementForTreeEntry(last).getBoundingClientRect();
    assert.ok(row.bottom <= rail.getBoundingClientRect().top + 1);
    assert.ok(Math.abs(treeView.scrollPosition.top - treeView.maxScrollTop()) <= 1);
    assert.equal(treeView.scrollPosition.top, treeView.scroller.scrollTop);
  });

  it("keeps a revealed selected row visible when its horizontal overlay settles", async () => {
    const selected = treeView.visibleRows[20];
    treeView.selectEntry(selected);
    treeView.scrollToEntry(selected, false);
    assert.ok(treeView.scrollPosition.top < treeView.maxScrollTop());
    fixture.style.width = "120px";
    treeView.scrollToEntry(selected, false);
    await horizontalGeometry();

    const rail = treeView.viewport.querySelector(".lumine-scrollbar.horizontal");
    const row = treeView.elementForTreeEntry(selected).getBoundingClientRect();
    assert.ok(Math.abs(row.bottom - rail.getBoundingClientRect().top) <= 1);
    assert.equal(treeView.selectedEntry(), selected);
  });

  it("does not pull an offscreen selection back after the user scrolls away before inset publication", async () => {
    fixture.style.width = "120px";
    treeView.scrollToBottom();
    const last = treeView.selectedEntry();
    treeView.scroller.scrollTop = 0;
    await horizontalGeometry();

    assert.equal(treeView.selectedEntry(), last);
    assert.equal(treeView.scrollPosition.top, 0);
    assert.equal(treeView.scroller.scrollTop, 0);
  });

  it("does not replay a reveal after the selection changes to an offscreen row", async () => {
    const selected = treeView.visibleRows[20];
    treeView.selectEntry(selected);
    treeView.scrollToEntry(selected, false);
    const scrollTop = treeView.scroller.scrollTop;
    fixture.style.width = "120px";
    treeView.scrollToEntry(selected, false);
    const last = treeView.visibleRows.at(-1);
    treeView.selectEntry(last);
    await horizontalGeometry();

    assert.equal(treeView.selectedEntry(), last);
    assert.equal(treeView.scrollPosition.top, scrollTop);
    assert.equal(treeView.scroller.scrollTop, scrollTop);
  });

  it("keeps the full track reachable with no, root-only and multiple taller sticky headers", async () => {
    const height = treeView.scroller.clientHeight;
    const track = lumine.scrollbars.getVerticalTrack(treeView.scroller);
    for (const [mode, count] of [
      ["none", 0],
      ["roots", 1],
      ["directories", 3],
    ]) {
      treeView.setStickyHeaderMode(mode);
      treeView.setScrollTop(200);
      await settle();
      assert.equal(treeView.stickyHeaderList.children.length, count);
      expectWholeTrack(track, height);
    }
    treeView.element.style.setProperty("--tree-view-root-header-height", "48px");
    treeView.element.style.setProperty("--ui-row-height", "32px");
    await settle();
    assert.ok(treeView.stickyHeaderList.getBoundingClientRect().height > 100);
    expectWholeTrack(track, height);
  });

  it("jumps and drags through the whole viewport while sticky headers appear and disappear", async () => {
    treeView.setStickyHeaderMode("directories");
    treeView.setScrollTop(200);
    await settle();
    const track = lumine.scrollbars.getVerticalTrack(treeView.scroller);
    const rect = expectWholeTrack(track, treeView.scroller.clientHeight);
    const x = rect.right - 3;
    const y = rect.top + 45;
    const target = document.elementFromPoint(x, y);
    assert.equal(track.contains(target), true);
    pointer(target, "pointerdown", x, y);
    // A click under the sticky stack jumps in the same event, with no scroll
    // animation and no deduction for the stack's changing painted height.
    assert.ok(treeView.scroller.scrollTop > 200);
    pointer(track, "pointermove", x, rect.bottom);
    assert.equal(
      treeView.scroller.scrollTop,
      treeView.scroller.scrollHeight - treeView.scroller.clientHeight,
    );
    await settle();
    expectWholeTrack(track, treeView.scroller.clientHeight);
    pointer(track, "pointermove", x, rect.top);
    assert.equal(treeView.scroller.scrollTop, 0);
    await settle();
    assert.equal(treeView.stickyHeaderList.children.length, 0);
    expectWholeTrack(track, treeView.scroller.clientHeight);
    pointer(track, "pointerup", x, rect.top);
    await treeView.destroy();
    treeView.element.remove();
    await settle();
    assert.equal(track.isConnected, false);
  });

  it("keeps the owned rail above sticky headers after the pane item is detached and restored", async () => {
    treeView.setStickyHeaderMode("directories");
    treeView.setScrollTop(200);
    await settle();
    const originalTrack = treeView.viewport.querySelector(".lumine-scrollbar.vertical");
    expectWholeTrack(originalTrack, treeView.scroller.clientHeight);

    treeView.element.remove();
    await settle();
    fixture.appendChild(treeView.element);
    await settle();
    treeView.setScrollTop(200);
    await settle();
    // Read only the chrome that discovery actually installed. The public
    // getter attaches a missing controller and could hide this lifecycle bug.
    const restoredTrack = treeView.viewport.querySelector(".lumine-scrollbar.vertical");
    assert.notEqual(restoredTrack, null);
    assert.equal(treeView.stickyHeaderList.children.length, 3);
    expectWholeTrack(restoredTrack, treeView.scroller.clientHeight);
    await treeView.destroy();
    treeView.element.remove();
    await settle();
    assert.equal(restoredTrack.isConnected, false);
  });

  it("keeps the rail above sticky rows when the tree is first mounted after construction", async () => {
    await treeView.destroy();
    treeView.element.remove();
    await settle();
    treeView = new TreeView({});
    treeView.element.style.cssText = "width:100%;height:100%";
    // The workspace can construct its default dock item before attaching it.
    // Let a full discovery pass happen while this instance is disconnected.
    await settle();
    fixture.appendChild(treeView.element);
    await treeView.roots[0].expand();
    await treeView.treeEntryForPath(path.join(projectPath, "source")).expand();
    await treeView.treeEntryForPath(path.join(projectPath, "source", "nested")).expand();
    treeView.setStickyHeaderMode("directories");
    await settle();
    treeView.setScrollTop(200);
    await settle();
    const track = treeView.viewport.querySelector(".lumine-scrollbar.vertical");
    assert.notEqual(track, null);
    assert.equal(treeView.stickyHeaderList.children.length, 3);
    expectWholeTrack(track, treeView.scroller.clientHeight);
  });
});

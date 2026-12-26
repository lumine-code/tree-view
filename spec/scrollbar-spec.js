const fs = require("fs");
const os = require("os");
const path = require("path");
const { ipcRenderer } = require("electron");
const TreeView = require("../lib/tree-view");
const TreeEntry = require("../lib/tree-entry");

describe("Tree View scrollbar with sticky directory headers", () => {
  let originalPaths, projectPath, fixture, treeView, stylesheet;

  beforeEach(async () => {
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
      fs.readFileSync(path.join(__dirname, "../styles/main.css"), "utf8"),
      { priority: 1000 },
    );
    fixture = document.createElement("div");
    fixture.className = "item-views";
    fixture.style.cssText =
      "position:fixed;left:40px;top:40px;width:320px;height:220px;z-index:10000";
    treeView = new TreeView({});
    treeView.element.style.cssText = "width:100%;height:100%";
    fixture.appendChild(treeView.element);
    jasmine.attachToDOM(fixture);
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
    lumine.config.set("editor.smoothScrolling", false);
    treeView.selectEntry(treeView.roots[0]);
    treeView.focus();
    const port = treeView.scroller;
    port.scrollTop = 0;
    const height = treeView.getContentViewportHeight();
    expect(height).toBeGreaterThan(0);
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
    expect(port.scrollTop).toBeNear(height / 16);
    expect(treeView.selectedEntry()).toBe(treeView.roots[0]);
  });

  it("stops a pending scroll step when the next selected entry is already visible", async () => {
    lumine.config.set("editor.smoothScrolling", true);
    const media = window.matchMedia.bind(window);
    spyOn(window, "matchMedia").and.callFake((query) =>
      query === "(prefers-reduced-motion: reduce)" ? { matches: false } : media(query),
    );
    treeView.selectEntry(treeView.roots[0]);
    treeView.focus();
    await lumine.commands.dispatch(treeView.element, "core:scroll-down");
    const finished = treeView.scrollNavigation.finished;
    expect(treeView.scrollNavigation.active).toBeTrue();
    await lumine.commands.dispatch(treeView.element, "core:move-down");
    expect(treeView.scrollNavigation.active).toBeFalse();
    await finished;
    expect(treeView.selectedEntry()).toBe(treeView.visibleRows[1]);
    expect(treeView.scroller.scrollTop).toBe(0);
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
      expect(rowViews.size).toBeLessThan(80);
      const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
      for (let i = first; i <= last; i++) {
        const entry = visibleRows[i];
        const row = treeView.elementForTreeEntry(entry);
        expect(row?.treeEntry).toBe(entry);
        expect(row.getBoundingClientRect().top).toBeNear(origin + entry.top);
      }
    }

    it("covers jumps and reversals before paint, including a wheel over sticky headers", async () => {
      lumine.config.set("editor.smoothScrolling", false);
      lumine.config.set("editor.wheelScrollMultiplier", 1);
      checkCoverage();
      for (const deltaY of [530, 12200, 16800, -21200, 32000, -50000]) {
        const target = treeView.stickyHeaderList.lastElementChild ?? treeView.scroller;
        const event = new WheelEvent("wheel", { deltaY, cancelable: true, bubbles: true });
        target.dispatchEvent(event);
        expect(event.defaultPrevented).toBeTrue();
        await treeView.scrollNavigation.finished;
        checkCoverage();
        expect(treeView.scrollPosition.top).toBe(treeView.scroller.scrollTop);
      }
      expect(treeView.scroller.scrollTop).toBe(0);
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
      expect(treeView.elementForTreeEntry(removed)).toBeNull();
      treeView.applyDirectoryListing(nested, { removed: new Set([removed.item]), added: [] });
      treeView.setScrollTop(removed.top);
      checkCoverage();
      const retired = treeView.elementForTreeEntry(removed);
      expect(retired).toHaveClass("retired-during-drag");
      expect(sourceRow.isConnected).toBeTrue();
      sourceRow.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: transfer }));
      expect(retired.isConnected).toBeFalse();
      expect(treeView.visibleRows).not.toContain(removed);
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
      expect(ordinary.isConnected).toBeFalse();
      expect(hover.hasAttribute("data-tree-hover")).toBeTrue();
      for (const row of [hover, menu, drag]) expect(row.isConnected).toBeTrue();
      treeView.setScrollTop(0);
      expect(treeView.elementForTreeEntry(entries[0])).toBe(hover);
      menu.removeAttribute("data-context-menu-hover");
      treeView.element.dispatchEvent(new Event("dragend"));
      treeView.setHoveredRow(null);
      treeView.setScrollTop(16000);
      for (const row of [hover, menu, drag]) expect(row.isConnected).toBeFalse();
    });

    it("keeps the selection and anchor across reordering and reveals an offscreen keyboard target", () => {
      const target = extra[1000];
      expect(treeView.elementForTreeEntry(target)).toBeNull();
      treeView.selectEntry(target);
      treeView.scrollToEntry(target);
      checkCoverage();
      expect(treeView.elementForTreeEntry(target).getAttribute("aria-selected")).toBe("true");
      expect(treeView.elementForTreeEntry(target).getAttribute("aria-posinset")).toBe("1001");
      expect(treeView.elementForTreeEntry(target).getAttribute("aria-setsize")).toBe("1700");
      const offset = target.top - treeView.scrollPosition.top;
      nested.children.splice(nested.children.indexOf(extra[0]), 1);
      treeView.rebuildVisibleRows();
      expect(target.top - treeView.scrollPosition.top).toBeNear(offset);
      treeView.selectRange(extra[50], target);
      expect(treeView.getSelectedEntries().length).toBe(951);
      expect(treeView.keyboardEntry()).toBe(target);
      treeView.scrollToEntry(extra[50]);
      expect(treeView.elementForTreeEntry(extra[50])).toHaveClass("selected");
      treeView.scrollToBottom();
      checkCoverage();
      expect(treeView.selectedEntry()).toBe(treeView.visibleRows.at(-1));
    });

    it("uses the width of an offscreen row, shrinks after removal and returns to normal flow", async () => {
      const wide = extra[800];
      wide.name = "W".repeat(150) + ".jpg";
      treeView.rebuildVisibleRows();
      await settle();
      expect(treeView.elementForTreeEntry(wide)).toBeNull();
      const width = treeView.scroller.scrollWidth;
      expect(width).toBeGreaterThan(700);
      treeView.scrollToEntry(wide);
      checkCoverage();
      expect(treeView.scroller.scrollWidth).toBe(width);
      const row = treeView.elementForTreeEntry(wide);
      expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
      nested.children.splice(nested.children.indexOf(wide), 1);
      treeView.rebuildVisibleRows();
      expect(treeView.scroller.scrollWidth).toBeLessThan(width);
      nested.children.length = 100;
      treeView.rebuildVisibleRows();
      expect(treeView.list.style.height).toBe("");
      expect(treeView.list.querySelector(".tree-view-widths")).toBeNull();
      expect(treeView.rowViews.size).toBe(treeView.visibleRows.length);
      for (const view of treeView.rowViews.values()) expect(view.element.style.top).toBe("");
    });
  });

  it("scrolls within a branch without changing the mounted rows or sticky styles", async () => {
    treeView.setStickyHeaderMode("directories");
    const port = treeView.scroller;
    port.scrollTop = 300;
    await settle();
    const headers = Array.from(treeView.stickyHeaderList.children);
    expect(headers.length).toBe(3);
    const observer = new MutationObserver(() => {});
    for (const element of [treeView.list, treeView.stickyHeaderLayer])
      observer.observe(element, { childList: true, attributes: true, subtree: true });
    const depth = spyOn(headers[1].style, "setProperty").and.callThrough();
    const icons = spyOn(lumine.icons, "applyTo").and.callThrough();
    try {
      for (let i = 1; i <= 100; i++) {
        port.scrollTop = 300 + i;
        port.dispatchEvent(new Event("scroll"));
      }
      expect(treeView.scrollPosition.top).toBe(400);
      expect(observer.takeRecords()).toEqual([]);
      expect(depth).not.toHaveBeenCalled();
      expect(icons).not.toHaveBeenCalled();
      expect(Array.from(treeView.stickyHeaderList.children)).toEqual(headers);
    } finally {
      observer.disconnect();
    }
  });

  it("publishes a collapsed branch once and keeps status updates local to its row views", async () => {
    treeView.setStickyHeaderMode("directories");
    treeView.setScrollTop(300);
    await settle();
    const nested = treeView.visibleRows[2];
    const ordinary = treeView.elementForTreeEntry(nested);
    const sticky = treeView.stickyHeaderList.lastElementChild;
    expect(sticky.treeEntry).toBe(nested);
    const snapshot = spyOn(treeView, "updateSelectionSnapshot").and.callThrough();
    const paint = spyOn(treeView, "updateStickyHeaderOverlay").and.callThrough();
    spyOn(nested.directory, "readStatus").and.returnValue({ status: "modified", staged: true });
    nested.directory.updateStatus(null);
    expect(ordinary).toHaveClass("status-staged");
    expect(sticky).toHaveClass("status-staged");
    expect(snapshot).not.toHaveBeenCalled();
    expect(treeView.stickyHeaderUpdateFrame.pending).toBeFalse();
    expect(nested.children.length).toBe(100);
    nested.collapse();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(paint).toHaveBeenCalledTimes(1);
    expect(treeView.rowViews.size).toBe(3);
    expect(treeView.stickyHeaderLayer.hidden).toBeTrue();
  });

  for (const sticky of [false, true]) {
    it(`keeps the original highlight when scrolling a ${sticky ? "pinned" : "regular"} row under the pointer`, async () => {
      jasmine.useRealClock();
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
        expect(background(from)).toBe(highlight);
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
        expect(row.matches(".tree-view-sticky-header-row")).toBe(sticky);
        expect(row).not.toBe(from);
        expect(from.hasAttribute("data-tree-hover")).toBeTrue();
        expect(background(from)).toBe(highlight);
        expect(background(row)).not.toBe(highlight);
        row.setAttribute("data-context-menu-hover", "");
        expect(background(row)).toBe(highlight);
        row.removeAttribute("data-context-menu-hover");
        expect(background(row)).not.toBe(highlight);
        await send({ type: "mouseMove", x: x + 1, y });
        await waitForFrames(() => background(row) === highlight, {
          frames: 60,
          description: "pointer motion to release hover",
        });
        expect(background(from)).not.toBe(highlight);
        expect(background(row)).toBe(highlight);
        // The held path may now start on a pinned copy outside the scroller.
        // A subsequent scroll must preserve that exact row as well.
        treeView.scroller.scrollTop += 5;
        await waitForFrames(() => treeView.scrollPosition.top === treeView.scroller.scrollTop, {
          frames: 60,
          description: "the next scroll after moving the pointer",
        });
        expect(row.hasAttribute("data-tree-hover")).toBeTrue();
        expect(background(row)).toBe(highlight);
        expect(from.hasAttribute("data-tree-hover")).toBeFalse();
        expect(treeView.getSelectionSnapshot()).toBe(selected);
        mutations.push(...observer.takeRecords());
        expect(mutations.map((record) => record.attributeName)).toEqual([]);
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
    expect(from.hasAttribute("data-tree-hover")).toBeTrue();
    expect(row.hasAttribute("data-tree-hover")).toBeFalse();

    pointer(row, "pointermove", 121, 110);
    expect(from.hasAttribute("data-tree-hover")).toBeFalse();
    expect(row.hasAttribute("data-tree-hover")).toBeTrue();
  });

  it("releases a hovered header or file as soon as its row is unmounted", async () => {
    treeView.setStickyHeaderMode("directories");
    treeView.setScrollTop(300);
    await settle();
    const header = treeView.stickyHeaderList.lastElementChild.header;
    pointer(header, "pointermove", 120, 110);
    expect(header.hasAttribute("data-tree-hover")).toBeTrue();
    treeView.setScrollTop(0);
    await settle();
    expect(header.isConnected).toBeFalse();
    expect(header.hasAttribute("data-tree-hover")).toBeFalse();
    expect(treeView.hoveredRow).toBeNull();

    const row = treeView.elementForTreeEntry(treeView.visibleRows[3]);
    pointer(row, "pointerover", 120, 110);
    expect(row.hasAttribute("data-tree-hover")).toBeFalse();
    pointer(row.fileName, "pointermove", 121, 110);
    expect(row.hasAttribute("data-tree-hover")).toBeTrue();
    treeView.visibleRows[2].collapse();
    expect(row.isConnected).toBeFalse();
    expect(row.hasAttribute("data-tree-hover")).toBeFalse();
    expect(treeView.hoveredRow).toBeNull();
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
    expect(geometry.layout).toBe("overlay");
    expect(geometry.viewportHeight).toBe(expectedViewport);
    expect(geometry.canScrollHorizontally).toBeFalse();
    expect(rect.top).toBe(viewport.top);
    expect(rect.bottom).toBe(viewport.bottom);
    // Test actual pointer targets, including the part painted by every pinned
    // directory. A visually complete rail behind those rows is still unusable.
    for (let y = rect.top + 2; y < rect.bottom; y += 8) {
      expect(track.contains(document.elementFromPoint(rect.right - 3, y))).toBeTrue();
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
        expect(treeView.selectedEntry()).toBe(last);
        expect(row.bottom).toBeLessThanOrEqual(rail.getBoundingClientRect().top + 1);
        expect(treeView.scroller.scrollTop).toBeNear(treeView.maxScrollTop());
        expect(treeView.maxScrollTop()).toBeNear(
          treeView.scroller.scrollHeight - treeView.scroller.clientHeight,
        );
        expect(treeView.scrollBottom()).toBeNear(treeView.rowTops.at(-1));
      };
      expect(treeView.getContentViewportHeight()).toBe(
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

    expect(treeView.scrollEndInset).toBe(0);
    expect(treeView.maxScrollTop()).toBeNear(maximumWithRail - geometry.scrollEndInset);
    expect(treeView.maxScrollTop()).toBeNear(
      treeView.scroller.scrollHeight - treeView.scroller.clientHeight,
    );
    expect(treeView.scrollPosition.top).toBe(treeView.scroller.scrollTop);
    expect(treeView.scrollPosition.top).toBeNear(treeView.maxScrollTop());
  });

  it("settles End above a horizontal overlay that appears after the synchronous reveal", async () => {
    fixture.style.width = "120px";
    treeView.scrollToBottom();
    const last = treeView.selectedEntry();
    await horizontalGeometry();

    const rail = treeView.viewport.querySelector(".lumine-scrollbar.horizontal");
    const row = treeView.elementForTreeEntry(last).getBoundingClientRect();
    expect(row.bottom).toBeLessThanOrEqual(rail.getBoundingClientRect().top + 1);
    expect(treeView.scrollPosition.top).toBeNear(treeView.maxScrollTop());
    expect(treeView.scrollPosition.top).toBe(treeView.scroller.scrollTop);
  });

  it("keeps a revealed selected row visible when its horizontal overlay settles", async () => {
    const selected = treeView.visibleRows[20];
    treeView.selectEntry(selected);
    treeView.scrollToEntry(selected, false);
    expect(treeView.scrollPosition.top).toBeLessThan(treeView.maxScrollTop());
    fixture.style.width = "120px";
    treeView.scrollToEntry(selected, false);
    await horizontalGeometry();

    const rail = treeView.viewport.querySelector(".lumine-scrollbar.horizontal");
    const row = treeView.elementForTreeEntry(selected).getBoundingClientRect();
    expect(row.bottom).toBeNear(rail.getBoundingClientRect().top);
    expect(treeView.selectedEntry()).toBe(selected);
  });

  it("does not pull an offscreen selection back after the user scrolls away before inset publication", async () => {
    fixture.style.width = "120px";
    treeView.scrollToBottom();
    const last = treeView.selectedEntry();
    treeView.scroller.scrollTop = 0;
    await horizontalGeometry();

    expect(treeView.selectedEntry()).toBe(last);
    expect(treeView.scrollPosition.top).toBe(0);
    expect(treeView.scroller.scrollTop).toBe(0);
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

    expect(treeView.selectedEntry()).toBe(last);
    expect(treeView.scrollPosition.top).toBe(scrollTop);
    expect(treeView.scroller.scrollTop).toBe(scrollTop);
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
      expect(treeView.stickyHeaderList.children.length).toBe(count);
      expectWholeTrack(track, height);
    }
    treeView.element.style.setProperty("--tree-view-root-header-height", "48px");
    treeView.element.style.setProperty("--ui-row-height", "32px");
    await settle();
    expect(treeView.stickyHeaderList.getBoundingClientRect().height).toBeGreaterThan(100);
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
    expect(track.contains(target)).toBeTrue();
    pointer(target, "pointerdown", x, y);
    // A click under the sticky stack jumps in the same event, with no scroll
    // animation and no deduction for the stack's changing painted height.
    expect(treeView.scroller.scrollTop).toBeGreaterThan(200);
    pointer(track, "pointermove", x, rect.bottom);
    expect(treeView.scroller.scrollTop).toBe(
      treeView.scroller.scrollHeight - treeView.scroller.clientHeight,
    );
    await settle();
    expectWholeTrack(track, treeView.scroller.clientHeight);
    pointer(track, "pointermove", x, rect.top);
    expect(treeView.scroller.scrollTop).toBe(0);
    await settle();
    expect(treeView.stickyHeaderList.children.length).toBe(0);
    expectWholeTrack(track, treeView.scroller.clientHeight);
    pointer(track, "pointerup", x, rect.top);
    await treeView.destroy();
    treeView.element.remove();
    await settle();
    expect(track.isConnected).toBeFalse();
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
    expect(restoredTrack).not.toBeNull();
    expect(treeView.stickyHeaderList.children.length).toBe(3);
    expectWholeTrack(restoredTrack, treeView.scroller.clientHeight);
    await treeView.destroy();
    treeView.element.remove();
    await settle();
    expect(restoredTrack.isConnected).toBeFalse();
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
    expect(track).not.toBeNull();
    expect(treeView.stickyHeaderList.children.length).toBe(3);
    expectWholeTrack(track, treeView.scroller.clientHeight);
  });
});

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TreeView = require("../../lib/tree-view");
const { entry, layout, stickyHarness } = require("./helpers/row-layout");

describe("TreeView row model and sticky headers", () => {
  it("keeps the cached offset inside the range the scroller can reach", () => {
    const treeView = stickyHarness();
    const first = entry(treeView, "first", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", first);
    const second = entry(treeView, "second", "directory", null, { projectRoot: true });
    entry(treeView, "two.js", "file", second);
    layout(treeView, [first, second]);
    treeView.scrollportHeight = 24;

    // Paging down at the end asks for more than there is. The element stops
    // where it already was and reports no scroll, so an unclamped cache would
    // keep the overshoot and name a row the tree is nowhere near.
    treeView.setScrollTop(1000);

    assert.equal(treeView.scrollPosition.top, 88);
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["second"],
    );
  });

  it("reveals the last row and pages within the content area above a horizontal overlay", (t) => {
    const treeView = stickyHarness();
    treeView.stickyHeaderMode = "none";
    treeView.scrollportHeight = 80;
    treeView.scrollEndInset = 10;
    treeView.updateStickyHeaderOverlay = t.mock.fn();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    for (let index = 0; index < 10; index++) entry(treeView, `${index}.txt`, "file", root);
    layout(treeView, [root]);
    const last = treeView.visibleRows.at(-1);

    treeView.pageDown();
    assert.equal(treeView.scrollPosition.top, 70);
    treeView.pageUp();
    assert.equal(treeView.scrollPosition.top, 0);

    treeView.scrollToEntry(last, false);
    assert.equal(treeView.scrollPosition.top + 70, last.top + last.height);
    assert.equal(treeView.maxScrollTop(), treeView.rowTops.at(-1) + 10 - 80);
    treeView.setScrollTop(Infinity);
    assert.equal(treeView.scrollPosition.top, treeView.maxScrollTop());

    // Gutter geometry reports no extra inset: clientHeight already excludes
    // its native reservation, so the model must not reserve it twice.
    treeView.scrollportHeight = 70;
    treeView.scrollEndInset = 0;
    assert.equal(treeView.getContentViewportHeight(), 70);
    assert.equal(treeView.maxScrollTop(), treeView.rowTops.at(-1) - 70);

    // The scroll range still includes the whole physical inset when a tiny
    // scrollport is shorter than the rail itself.
    treeView.scrollportHeight = 5;
    treeView.scrollEndInset = 10;
    assert.equal(treeView.getContentViewportHeight(), 0);
    assert.equal(treeView.maxScrollTop(), treeView.rowTops.at(-1) + 5);
  });

  it("keeps sticky context when only the overlay end inset makes the last row scrollable", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", root);
    layout(treeView, [root]);
    treeView.scrollportHeight = 60;
    treeView.scrollEndInset = 10;
    treeView.scrollPosition.top = 1;

    assert.equal(treeView.maxScrollTop(), 6);
    assert.deepEqual(treeView.collectStickyHeaderEntries(), [root]);
    treeView.scrollEndInset = 0;
    assert.equal(treeView.maxScrollTop(), 0);
    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);
  });

  it("does not retain an anchor whose former position was underneath the horizontal overlay", (t) => {
    const treeView = stickyHarness();
    treeView.scrollportHeight = 80;
    treeView.scrollEndInset = 10;
    treeView.stickyHeaderMode = "none";
    treeView.regularRowHeight = 24;
    treeView.rootRowHeight = 32;
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    for (let index = 0; index < 10; index++) entry(treeView, `${index}.txt`, "file", root);
    layout(treeView, [root]);
    treeView.treeEntries = new Set(treeView.visibleRows);
    treeView.roots = [root];
    treeView.specialRoots = [];
    treeView.viewport = document.createElement("div");
    treeView.visibleChildren = (directory) => directory.children;
    treeView.reconcileFilteredSelection = t.mock.fn();
    treeView.renderVisibleRows = t.mock.fn();
    treeView.updateSelectionSnapshot = t.mock.fn();
    treeView.updateStickyHeaderOverlay = t.mock.fn();
    treeView.scrollPosition.top = root.height;
    const survivor = root.children[3];
    assert.equal(survivor.top - treeView.scrollPosition.top, 72);

    root.children.splice(0, 3);
    treeView.rebuildVisibleRows();

    assert.equal(treeView.scrollPosition.top, survivor.top);
    assert.equal(treeView.scrollPosition.top, 32);
  });

  it("takes the offset back from the scroller once the scrollport is real again", (t) => {
    const treeView = stickyHarness();
    const first = entry(treeView, "first", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", first);
    const second = entry(treeView, "second", "directory", null, { projectRoot: true });
    entry(treeView, "two.js", "file", second);
    layout(treeView, [first, second]);
    treeView.updateStickyHeaderOverlay = t.mock.fn();

    // What a dock hiding its item leaves behind: the scroll box was destroyed
    // and rebuilt at the top, and no scroll event announced it.
    treeView.scrollPosition = { top: second.top, left: 0 };
    let scrollportHeight = 0;
    Object.defineProperty(treeView.scroller, "clientHeight", {
      configurable: true,
      get: () => scrollportHeight,
    });
    treeView.refreshViewportMetrics();

    assert.equal(treeView.scrollPosition.top, second.top);

    scrollportHeight = 80;
    treeView.refreshViewportMetrics();

    assert.equal(treeView.scrollPosition.top, 0);
    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);
  });

  it("updates immediately on scroll instead of waiting for another animation frame", (t) => {
    const treeView = stickyHarness();
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.visibleRows = [];
    const render = t.mock.method(treeView, "renderStickyHeaderEntries", () => {});
    const request = t.mock.method(window, "requestAnimationFrame", () => 42);
    t.mock.method(window, "cancelAnimationFrame", () => {});

    treeView.scheduleStickyHeadersUpdate();
    treeView.scheduleStickyHeadersUpdate();
    assert.equal(request.mock.callCount(), 1);
    treeView.updateStickyHeadersOnScroll();

    globalThis.assertCalledWith(window.cancelAnimationFrame, 42);
    assert.equal(treeView.stickyHeaderUpdateFrame.pending, false);
    request.mock.calls.at(0).arguments[0]();
    assert.equal(render.mock.callCount(), 1);
  });

  it("clips sticky paint to the scrollport before the scrollbar", (t) => {
    const treeView = stickyHarness();
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.contentWidth = 300;
    treeView.scrollportWidth = 284;
    treeView.renderStickyHeaderEntries = t.mock.fn();
    treeView.collectStickyHeaderEntries = t.mock.fn(
      ((value) => () => {
        return value;
      })([]),
    );

    treeView.updateStickyHeaderOverlay();

    assert.equal(treeView.stickyHeaderList.style.left, "0px");
    assert.equal(treeView.stickyHeaderList.style.width, "300px");
    assert.equal(treeView.stickyHeaderList.style.clipPath, "inset(0px 16px 0px 0px)");

    treeView.contentWidth = 400;
    treeView.scrollPosition.left = 30;
    treeView.updateStickyHeaderOverlay();

    assert.equal(treeView.stickyHeaderList.style.left, "-30px");
    assert.equal(treeView.stickyHeaderList.style.width, "400px");
    assert.equal(treeView.stickyHeaderList.style.clipPath, "inset(0px 86px 0px 30px)");
  });

  it("renders sticky rows from the same logical entry without source-row handoffs", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    root.height = 32;
    root.depth = 0;

    treeView.renderStickyHeaderEntries([root]);
    const stickyElement = treeView.stickyHeaderList.firstElementChild;
    assert.equal(stickyElement.treeEntry, root);
    assert.equal(stickyElement.classList.contains("tree-view-sticky-header"), true);
    assert.equal(treeView.treeEntryForElement(stickyElement.firstElementChild), root);

    treeView.selectedEntries.add(root);
    root.item.status = "modified";
    treeView.renderStickyHeaderEntries([root]);
    assert.equal(treeView.stickyHeaderList.firstElementChild, stickyElement);
    assert.equal(stickyElement.classList.contains("selected"), true);
    assert.equal(stickyElement.classList.contains("status-modified"), true);

    treeView.renderStickyHeaderEntries([]);
    assert.equal(treeView.stickyHeaderLayer.hidden, true);
    assert.equal(root.views.size, 0);
  });

  it("refreshes a reused sticky row when the measured row grid changes", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    root.height = 32;
    root.depth = 0;

    treeView.renderStickyHeaderEntries([root]);
    const stickyElement = treeView.stickyHeaderList.firstElementChild;
    assert.equal(stickyElement.style.height, "32px");
    assert.equal(treeView.stickyHeaderList.style.height, "32px");

    // A stylesheet arriving after the sticky mounted re-measured the rows.
    // The copy is in the stable prefix, so it is reused, not recreated — it
    // must follow the new grid the way renderVisibleRows refreshes real rows.
    root.height = 24;
    treeView.renderStickyHeaderEntries([root]);

    assert.equal(treeView.stickyHeaderList.firstElementChild, stickyElement);
    assert.equal(stickyElement.style.height, "24px");
    assert.equal(treeView.stickyHeaderList.style.height, "24px");
    treeView.clearStickyHeaderViews();
  });

  it("keeps the stable sticky prefix mounted when a nested directory joins the stack", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    root.height = 32;
    source.height = 24;

    treeView.renderStickyHeaderEntries([root]);
    const rootElement = treeView.stickyHeaderList.firstElementChild;
    treeView.renderStickyHeaderEntries([root, source]);

    assert.equal(treeView.stickyHeaderList.firstElementChild, rootElement);
    assert.equal(treeView.stickyHeaderList.lastElementChild.treeEntry, source);
    treeView.clearStickyHeaderViews();
  });

  it("keeps every visible row mounted while scrolling", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderMode = "none";
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];
    treeView.rowViews = new Map();
    treeView.specialRoots = [];
    treeView.contentWidth = 0;
    treeView.regularRowHeight = 24;
    treeView.list = document.createElement("ol");
    Object.defineProperty(treeView.scroller, "clientWidth", { value: 300 });

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    for (let index = 0; index < 100; index++) {
      entry(treeView, `file-${index}.js`, "file", root);
    }
    layout(treeView, [root]);

    treeView.renderVisibleRows();
    const initialElements = new Map(
      Array.from(treeView.rowViews, ([row, view]) => [row, view.element]),
    );
    assert.equal(treeView.rowViews.size, treeView.visibleRows.length);

    treeView.scrollPosition.top = 12000;
    treeView.updateStickyHeaderOverlay();
    assert.equal(treeView.rowViews.size, treeView.visibleRows.length);
    for (const [row, element] of initialElements) {
      assert.equal(treeView.rowViews.get(row).element, element);
    }
    treeView.destroyRowViews();
  });

  it("leaves unchanged row layout styles untouched and applies changed heights and depths", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderMode = "none";
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderEntries = [];
    treeView.rowViews = new Map();
    treeView.specialRoots = [];
    treeView.contentWidth = 0;
    treeView.regularRowHeight = 24;
    treeView.list = document.createElement("ol");
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const child = entry(treeView, "file.js", "file", root);
    layout(treeView, [root]);
    treeView.renderVisibleRows();
    const observer = new MutationObserver(() => {});
    observer.observe(treeView.list, { attributes: true, subtree: true });
    try {
      treeView.renderVisibleRows();
      assert.deepEqual(observer.takeRecords(), []);
      const element = treeView.rowViews.get(child).element;
      element.style.height = "99px";
      element.style.setProperty("--tree-view-depth", "99");
      treeView.renderVisibleRows();
      assert.equal(element.style.height, `${child.height}px`);
      assert.equal(element.style.getPropertyValue("--tree-view-depth"), `${child.depth}`);
      child.height = 28;
      child.depth = 2;
      treeView.renderVisibleRows();
      assert.equal(element.style.height, "28px");
      assert.equal(element.style.getPropertyValue("--tree-view-depth"), "2");
    } finally {
      observer.disconnect();
      treeView.destroyRowViews();
    }
  });

  it("keeps the package-owned state and clears the overlay when disabled", (t) => {
    const treeView = stickyHarness();
    t.mock.method(treeView, "renderStickyHeaderEntries", () => {});
    treeView.setStickyHeaderMode("directories");
    assert.equal(treeView.element.classList.contains("sticky-headers"), true);
    assert.equal(treeView.stickyHeaderUpdateFrame.pending, true);

    treeView.setStickyHeaderMode("roots");
    assert.equal(treeView.element.classList.contains("sticky-headers"), true);

    treeView.setStickyHeaderMode("none");
    assert.equal(treeView.stickyHeaderUpdateFrame.pending, false);
    assert.equal(treeView.element.classList.contains("sticky-headers"), false);
    globalThis.assertCalledWith(treeView.renderStickyHeaderEntries, []);
  });

  it("pins only the project root in the roots mode", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    entry(treeView, "button.js", "file", source);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 1;
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["root", "source"],
    );

    treeView.stickyHeaderMode = "roots";
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["root"],
    );

    treeView.stickyHeaderMode = "none";
    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);
  });

  it("switches between guide and classic appearances without rebuilding rows", () => {
    const treeView = { element: document.createElement("div") };

    TreeView.prototype.setTreeAppearance.call(treeView, "classic");
    assert.equal(treeView.element.classList.contains("tree-view-classic"), true);

    TreeView.prototype.setTreeAppearance.call(treeView, "guides");
    assert.equal(treeView.element.classList.contains("tree-view-classic"), false);
  });
});

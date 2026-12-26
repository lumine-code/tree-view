const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TreeRowView = require("../../lib/tree-row-view");
const { entry, layout, stickyHarness } = require("./helpers/row-layout");

describe("TreeView row model and sticky headers", () => {
  it("updates row heights only when the metric probes change", (t) => {
    const treeView = stickyHarness();
    treeView.rowMetrics = { isConnected: true };
    treeView.regularRowHeight = 24;
    treeView.rootRowHeight = 32;
    treeView.regularRowMetricsProbe = {
      getBoundingClientRect: t.mock.fn(
        ((value) => () => {
          return value;
        })({ height: 24 }),
      ),
    };
    treeView.rootHeaderMetricsProbe = {
      getBoundingClientRect: t.mock.fn(
        ((value) => () => {
          return value;
        })({ height: 32 }),
      ),
    };

    assert.equal(treeView.measureRowHeights(), false);

    const mockResult2 = { height: 28 };
    treeView.regularRowMetricsProbe.getBoundingClientRect.mock.mockImplementation(
      () => mockResult2,
    );
    const mockResult3 = { height: 36 };
    treeView.rootHeaderMetricsProbe.getBoundingClientRect.mock.mockImplementation(
      () => mockResult3,
    );
    assert.equal(treeView.measureRowHeights(), true);
    assert.equal(treeView.regularRowHeight, 28);
    assert.equal(treeView.rootRowHeight, 36);
  });

  it("ends a nested guide column before the ancestor's next sibling", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    entry(treeView, "nested.js", "file", source);
    entry(treeView, "sibling.js", "file", root);
    layout(treeView, [root]);

    const views = treeView.visibleRows.map((row) => {
      const view = new TreeRowView(treeView, row.kind);
      view.bind(row);
      return view;
    });

    assert.deepEqual(
      views.map((view) => view.indentGuides.children.length),
      [0, 1, 2, 1],
    );
    for (const view of views) view.destroy();
  });

  it("pins directories only after scrolling past the root's original position", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    const components = entry(treeView, "components", "directory", source);
    entry(treeView, "button.js", "file", components);
    layout(treeView, [root]);

    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);

    treeView.scrollPosition.top = 1;
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["root", "source", "components"],
    );

    treeView.scrollPosition.top = 0;
    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);
  });

  it("unpins a directory exactly when its final descendant leaves its sticky slot", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const directory = entry(treeView, "source", "directory", root);
    entry(treeView, "last.js", "file", directory);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 47;
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["root", "source"],
    );

    treeView.scrollPosition.top = 48;
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["root"],
    );
  });

  it("unpins a nested header whole before it would start sliding under its parent", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderExitBehavior = "unpin";
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const directory = entry(treeView, "source", "directory", root);
    entry(treeView, "last.js", "file", directory);
    entry(treeView, "following.js", "file", root);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 23;
    const before = treeView.getStickyHeaderLayout();
    assert.deepEqual(
      before.rows.map(({ entry, top }) => [entry.name, top]),
      [
        ["root", 0],
        ["source", 32],
      ],
    );
    assert.equal(before.height, 56);

    treeView.scrollPosition.top = 24;
    assert.deepEqual(treeView.collectStickyHeaderEntries(), [root]);
    assert.equal(treeView.getStickyHeaderLayout().height, 32);
  });

  it("unpins ending project roots whole in both sticky header modes", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderExitBehavior = "unpin";
    const first = entry(treeView, "first", "directory", null, { projectRoot: true });
    entry(treeView, "last.js", "file", first);
    const second = entry(treeView, "second", "directory", null, { projectRoot: true });
    entry(treeView, "next.js", "file", second);
    layout(treeView, [first, second]);

    for (const mode of ["roots", "directories"]) {
      treeView.stickyHeaderMode = mode;
      treeView.scrollPosition.top = 0;
      assert.deepEqual(treeView.collectStickyHeaderEntries(), [], mode);
      treeView.scrollPosition.top = 23;
      assert.deepEqual(treeView.collectStickyHeaderEntries(), [first], mode);
      assert.equal(treeView.getStickyHeaderLayout().rows[0].top, 0);

      treeView.scrollPosition.top = 24;
      assert.deepEqual(treeView.collectStickyHeaderEntries(), [], mode);
      treeView.scrollPosition.top = second.top + 1;
      assert.deepEqual(treeView.collectStickyHeaderEntries(), [second], mode);
    }
  });

  it("refreshes the sticky boundary when switching exit behaviors and preserves the common prefix", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderEntries = [];
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const documents = entry(treeView, "documents", "directory", root);
    entry(treeView, "a.txt", "file", documents);
    entry(treeView, "b.txt", "file", documents);
    const sibling = entry(treeView, "next", "directory", root);
    entry(treeView, "main.js", "file", sibling);
    layout(treeView, [root]);
    treeView.scrollPosition.top = 60;

    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    const rootElement = treeView.stickyHeaderList.firstElementChild;
    assert.deepEqual(treeView.stickyHeaderEntries, [root, documents]);
    assert.equal(treeView.stickyHeaderList.style.height, "44px");
    assert.equal(treeView.stickyHeaderList.lastElementChild.style.top, "20px");

    treeView.stickyHeaderExitBehavior = "unpin";
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.deepEqual(treeView.stickyHeaderEntries, [root]);
    assert.equal(treeView.stickyHeaderList.style.height, "32px");
    assert.equal(treeView.stickyHeaderList.firstElementChild, rootElement);

    treeView.stickyHeaderExitBehavior = "slide";
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.deepEqual(treeView.stickyHeaderEntries, [root, documents]);
    assert.equal(treeView.stickyHeaderList.style.height, "44px");
    assert.equal(treeView.stickyHeaderList.firstElementChild, rootElement);
    treeView.clearStickyHeaderViews();
  });

  it("keeps expanded empty directories in the scrolling content in both directions", () => {
    const treeView = stickyHarness();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const folder = entry(treeView, "bcdr", "directory", root);
    const assets = entry(treeView, "assets", "directory", folder);
    const report = entry(treeView, "report", "directory", folder);
    report.isExpanded = false;
    entry(treeView, "main.ipy", "file", folder);
    entry(treeView, "following.js", "file", root);
    layout(treeView, [root]);

    const offsets = Array.from({ length: treeView.rowTops.at(-1) }, (_, index) => index);
    for (const behavior of ["slide", "unpin"]) {
      treeView.stickyHeaderExitBehavior = behavior;
      for (const top of [...offsets, ...offsets.toReversed()]) {
        treeView.scrollPosition.top = top;
        const pinned = treeView.collectStickyHeaderEntries();
        assert.ok(!pinned.includes(assets), `${behavior}, scrollTop=${top}`);
        assert.ok(!pinned.includes(report), `${behavior}, scrollTop=${top}`);
      }
    }

    treeView.scrollPosition.top = 15;
    assert.deepEqual(treeView.collectStickyHeaderEntries(), [root, folder]);
  });

  it("does not pin roots without visible descendants", () => {
    const treeView = stickyHarness();
    const empty = entry(treeView, "empty", "directory", null, { projectRoot: true });
    const closed = entry(treeView, "closed", "directory", null, { projectRoot: true });
    entry(treeView, "hidden.js", "file", closed);
    closed.isExpanded = false;
    const restoring = entry(treeView, "restoring", "directory", null, { specialRoot: true });
    entry(treeView, "pending.js", "file", restoring);
    restoring.restoringExpansion = Promise.resolve();
    const following = entry(treeView, "following", "directory", null, { projectRoot: true });
    entry(treeView, "visible.js", "file", following);
    layout(treeView, [empty, closed, restoring, following]);

    for (const mode of ["roots", "directories"]) {
      treeView.stickyHeaderMode = mode;
      for (const root of [empty, closed, restoring]) {
        treeView.scrollPosition.top = root.top + 1;
        assert.deepEqual(treeView.collectStickyHeaderEntries(), [], mode);
      }
    }
  });

  it("removes a sticky directory after its last visible child disappears", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderEntries = [];
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const folder = entry(treeView, "bcdr", "directory", root);
    const assets = entry(treeView, "assets", "directory", folder);
    entry(treeView, "image.png", "file", assets);
    entry(treeView, "main.ipy", "file", folder);
    layout(treeView, [root]);
    treeView.scrollPosition.top = 15;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    const rootElement = treeView.stickyHeaderList.firstElementChild;
    assert.deepEqual(treeView.stickyHeaderEntries, [root, folder, assets]);

    assets.children = [];
    layout(treeView, [root]);
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());

    assert.deepEqual(treeView.stickyHeaderEntries, [root, folder]);
    assert.equal(treeView.stickyHeaderList.firstElementChild, rootElement);
    assert.equal(treeView.stickyHeaderList.style.height, "56px");
    assert.equal(assets.views.size, 0);

    entry(treeView, "restored.png", "file", assets);
    layout(treeView, [root]);
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.deepEqual(treeView.stickyHeaderEntries, [root, folder, assets]);

    assets.isExpanded = false;
    layout(treeView, [root]);
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.deepEqual(treeView.stickyHeaderEntries, [root, folder]);
    treeView.clearStickyHeaderViews();
  });

  it("pushes an ending sticky directory upward before its next sibling", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const directory = entry(treeView, "source", "directory", root);
    entry(treeView, "last.js", "file", directory);
    entry(treeView, "next-directory", "directory", root);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 25;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());

    assert.equal(treeView.stickyHeaderList.children.length, 2);
    assert.deepEqual(
      Array.from(
        treeView.stickyHeaderList.children,
        (row) => row.querySelectorAll(".tree-view-indent-guide").length,
      ),
      [0, 1],
    );
    assert.equal(treeView.stickyHeaderList.children[1].style.top, "31px");
    assert.equal(treeView.stickyHeaderList.children[0].style.zIndex, "2");
    assert.equal(treeView.stickyHeaderList.children[1].style.zIndex, "1");

    treeView.scrollPosition.top = 47;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.equal(treeView.stickyHeaderList.children[1].style.top, "9px");

    treeView.scrollPosition.top = 48;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());
    assert.equal(treeView.stickyHeaderList.children.length, 1);
    treeView.clearStickyHeaderViews();
  });

  it("shrinks the sticky list with a departing header instead of covering the reveal", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const documents = entry(treeView, "documents", "directory", root);
    entry(treeView, "a.txt", "file", documents);
    entry(treeView, "b.txt", "file", documents);
    const sibling = entry(treeView, "bcdr", "directory", root);
    entry(treeView, "main.ipy", "file", sibling);
    layout(treeView, [root]);

    treeView.scrollPosition.top = 60;
    treeView.renderStickyHeaderEntries(treeView.collectStickyHeaderEntries());

    assert.equal(treeView.stickyHeaderList.children.length, 2);
    assert.equal(treeView.stickyHeaderList.children[1].style.top, "20px");
    // The departing header's subtree ends 44px below the viewport top, so the
    // opaque list must end there too. At the summed 56px, a dead band below
    // the pushed header blankets the top of the sibling row sliding in — one
    // band per simultaneously departing header.
    assert.equal(treeView.stickyHeaderList.style.height, "44px");
    treeView.clearStickyHeaderViews();
  });

  it("uses the visible sticky boundary when keeping a following row in view", (t) => {
    const treeView = stickyHarness();
    treeView.scrollportHeight = 80;
    treeView.updateStickyHeaderOverlay = t.mock.fn();
    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const documents = entry(treeView, "documents", "directory", root);
    entry(treeView, "a.txt", "file", documents);
    entry(treeView, "b.txt", "file", documents);
    const sibling = entry(treeView, "bcdr", "directory", root);
    entry(treeView, "main.ipy", "file", sibling);
    layout(treeView, [root]);
    treeView.scrollPosition.top = 60;
    treeView.scroller.scrollTop = 60;

    treeView.scrollToEntry(sibling, false);

    assert.equal(treeView.scrollPosition.top, 60);
  });

  it("switches roots from logical row boundaries without reading layout geometry", () => {
    const treeView = stickyHarness();
    const first = entry(treeView, "first", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", first);
    const second = entry(treeView, "second", "directory", null, { projectRoot: true });
    entry(treeView, "two.js", "file", second);
    layout(treeView, [first, second]);

    treeView.scrollPosition.top = second.top;
    assert.deepEqual(treeView.collectStickyHeaderEntries(), []);

    treeView.scrollPosition.top++;
    assert.deepEqual(
      treeView.collectStickyHeaderEntries().map((row) => row.name),
      ["second"],
    );
  });

  it("hides sticky rows at the top and when the whole tree fits in the viewport", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];
    treeView.contentWidth = 300;
    treeView.scrollportWidth = 300;

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    entry(treeView, "one.js", "file", root);
    layout(treeView, [root]);

    treeView.scrollportHeight = 24;
    treeView.scrollPosition.top = 1;
    treeView.updateStickyHeaderOverlay();
    assert.deepEqual(treeView.stickyHeaderEntries, [root]);
    assert.equal(treeView.stickyHeaderLayer.hidden, false);

    treeView.scrollPosition.top = 0;
    treeView.updateStickyHeaderOverlay();
    assert.deepEqual(treeView.stickyHeaderEntries, []);
    assert.equal(treeView.stickyHeaderList.children.length, 0);
    assert.equal(treeView.stickyHeaderLayer.hidden, true);

    treeView.scrollPosition.top = 1;
    treeView.scrollportHeight = treeView.rowTops.at(-1);
    treeView.updateStickyHeaderOverlay();
    assert.deepEqual(treeView.stickyHeaderEntries, []);
    assert.equal(treeView.stickyHeaderList.children.length, 0);
    assert.equal(treeView.stickyHeaderLayer.hidden, true);
  });

  it("joins a selected sticky header to the selected list row below it", () => {
    const treeView = stickyHarness();
    treeView.stickyHeaderLayer = document.createElement("div");
    treeView.stickyHeaderList = document.createElement("ol");
    treeView.stickyHeaderLayer.appendChild(treeView.stickyHeaderList);
    treeView.stickyHeaderEntries = [];
    treeView.contentWidth = 300;
    treeView.scrollportWidth = 300;
    treeView.scrollportHeight = 40;

    const root = entry(treeView, "root", "directory", null, { projectRoot: true });
    const source = entry(treeView, "source", "directory", root);
    entry(treeView, "one.js", "file", source);
    const readme = entry(treeView, "readme.md", "file", root);
    layout(treeView, [root]);
    treeView.scrollPosition.top = 33;
    treeView.selectedEntries.add(source);
    treeView.selectedEntries.add(readme);

    treeView.updateStickyHeaderOverlay();
    assert.deepEqual(treeView.stickyHeaderEntries, [root, source]);
    assert.ok(treeView.stickyHeaderList.classList.contains("selection-continues-below"));

    treeView.selectedEntries.delete(readme);
    treeView.updateStickyHeaderOverlay();
    assert.ok(!treeView.stickyHeaderList.classList.contains("selection-continues-below"));
  });
});

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const TreeView = require("../lib/tree-view");
const TreeEntry = require("../lib/rows/tree-entry");
const TreeRowWindow = require("../lib/rows/tree-row-window");

function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = (fraction) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return {
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: sorted.at(-1),
  };
}

// Reverse after a short gesture, like scanning around a single file.
function scanOffset(i, step) {
  const phase = i % 12;
  return 1200 + Math.min(phase, 12 - phase) * step;
}

function prepareScan(tree) {
  tree.setScrollTop(0);
  tree.setScrollTop(1200);
  tree.didScroll(1200, 0);
  tree.list.getBoundingClientRect();
}

// Exclude the initial jump and keep observers outside the timed samples.
function measureChurn(tree, step) {
  prepareScan(tree);
  const rows = new MutationObserver(() => {});
  const sticky = new MutationObserver(() => {});
  rows.observe(tree.list, { childList: true });
  sticky.observe(tree.stickyHeaderList, { childList: true, subtree: true, attributes: true });
  let mounted = 0;
  let removed = 0;
  let updates = 0;
  let stickyWrites = 0;
  let maximumRows = tree.rowViews.size;
  const seen = new Set(tree.rowViews.keys());
  let remounts = 0;
  try {
    for (let i = 0; i < 120; i++) {
      tree.scroller.scrollTop = scanOffset(i, step);
      tree.scroller.dispatchEvent(new Event("scroll"));
      const mutations = rows.takeRecords();
      if (mutations.length) updates++;
      for (const mutation of mutations) {
        removed += mutation.removedNodes.length;
        mounted += mutation.addedNodes.length;
        for (const row of mutation.addedNodes) {
          if (seen.has(row.treeEntry)) remounts++;
          seen.add(row.treeEntry);
        }
      }
      maximumRows = Math.max(maximumRows, tree.rowViews.size);
      stickyWrites += sticky.takeRecords().length;
    }
    return { step, updates, mounted, removed, remounts, maximumRows, stickyWrites };
  } finally {
    rows.disconnect();
    sticky.disconnect();
  }
}

// Measure renderer scheduling separately from synchronous layout. rAF
// intervals do not describe the compositor or physical presentation.
async function wheelBurst(tree) {
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  tree.setScrollTop(0);
  let time = await nextFrame();
  const intervals = [];
  let gaps = 0;
  for (let frame = 0; frame < 90 || tree.scrollNavigation.active; frame++) {
    if (frame >= 180) throw new Error("Wheel gesture did not settle");
    if (frame < 90) {
      const direction = frame < 60 ? 1 : -1;
      const deltaY = direction * (frame < 12 ? 100 : frame < 36 ? 800 : 400);
      tree.scroller.dispatchEvent(
        new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }),
      );
    }
    const now = await nextFrame();
    intervals.push(now - time);
    time = now;
    const top = tree.scroller.scrollTop;
    const first = tree.indexAtOffset(top);
    const last = tree.indexAtOffset(top + tree.scroller.clientHeight);
    for (let i = first; i <= last; i++) if (!tree.rowViews.has(tree.visibleRows[i])) gaps++;
  }
  assert.ok(tree.scroller.scrollTop > 0);
  assert.equal(gaps, 0);
  return {
    frames: intervals.length,
    ...distribution(intervals),
    over20ms: intervals.filter((ms) => ms > 20).length,
    over33ms: intervals.filter((ms) => ms > 33).length,
    gaps,
  };
}

// Isolate mounting and layout from filesystem enumeration. Use the same
// positions and force the same layout fence in every run.
describe("Tree View scroll workload", () => {
  it(
    "reports synchronous work for small and expanded photo directories",
    { timeout: 60000 },
    async (t) => {
      const paths = lumine.project.getPaths();
      lumine.project.setPaths([]);
      const stylesheet = lumine.styles.addStyleSheet(
        fs.readFileSync(path.join(__dirname, "../styles/main.css"), "utf8"),
        { priority: 1000 },
      );
      try {
        const needsWindow = TreeRowWindow.needed;
        const policy = t.mock.method(TreeRowWindow, "needed", () => {});
        for (const count of [100, 670, 1620, 10000]) {
          for (const windowed of needsWindow(count) ? [false, true] : [false]) {
            policy.mock.mockImplementation(() => windowed);
            const tree = new TreeView();
            try {
              tree.element.style.cssText = "position:fixed;inset:0;width:300px;height:1300px";
              tree.addProjectsView.element.remove();
              globalThis.attachToDOM(tree.element);
              tree.setStickyHeaderMode("directories");
              tree.measureRowHeights();
              await new Promise((resolve) => requestAnimationFrame(resolve));
              tree.viewport.hidden = false;
              const rows = [];
              const tops = [0];
              function append(name, parent, kind) {
                const row = new TreeEntry(tree, {
                  item: {
                    name,
                    symlink: false,
                    path: path.join(
                      parent?.getPath() ?? require("node:path").resolve(__dirname, "./"),
                      name,
                    ),
                  },
                  kind,
                  parent,
                  projectRoot: !parent,
                });
                row.index = rows.length;
                row.top = tops.at(-1);
                row.height = parent ? tree.regularRowHeight : tree.rootRowHeight;
                row.isExpanded = kind === "directory";
                parent?.children.push(row);
                rows.push(row);
                tops.push(row.top + row.height);
                row.subtreeEndIndex = rows.length;
                return row;
              }
              const root = append("Sample", null, "directory");
              const photos = append("Photos", root, "directory");
              const camera = append("Camera", photos, "directory");
              for (let i = 0; i < count; i++) append("DSCN" + (1000 + i) + ".JPG", camera, "file");
              camera.children.forEach((entry, index) => {
                entry.positionInSet = index + 1;
                entry.setSize = count;
              });
              root.subtreeEndIndex = photos.subtreeEndIndex = camera.subtreeEndIndex = rows.length;
              tree.visibleRows = rows;
              tree.rowTops = tops;
              tree.refreshViewportMetrics();
              const start = performance.now();
              tree.renderVisibleRows();
              tree.refreshViewportMetrics();
              const mountMs = performance.now() - start;
              const nodes = tree.list.querySelectorAll("*").length;
              const samples = [];
              const maximum = tree.maxScrollTop();
              if (!Number.isFinite(maximum) || maximum <= 0) throw new Error("Missing scrollport");
              const gestures = [{ step: 12 }, { step: 144 }, { step: 480 }];
              if (windowed) gestures.push({ step: 24, scan: true });
              for (const { step, scan } of gestures) {
                const costs = [];
                const dispatch = [];
                if (scan) prepareScan(tree);
                for (let i = 0; i < 120; i++) {
                  const offset = (i * step) % (2 * maximum);
                  const top = scan ? scanOffset(i, step) : Math.min(offset, 2 * maximum - offset);
                  const before = performance.now();
                  tree.scroller.scrollTop = top;
                  tree.scroller.dispatchEvent(new Event("scroll"));
                  dispatch.push(performance.now() - before);
                  tree.list.getBoundingClientRect();
                  costs.push(performance.now() - before);
                  const middle = tree.indexAtOffset(top + tree.scrollportHeight / 2);
                  assert.equal(tree.rowViews.has(rows[middle]), true);
                }
                samples.push({
                  step,
                  scan,
                  ...distribution(costs),
                  dispatch: distribution(dispatch).p95,
                  totalMs: costs.reduce((a, b) => a + b, 0),
                });
              }
              const churn = windowed
                ? [12, 24, 144].map((step) => measureChurn(tree, step))
                : undefined;
              const wheel = count >= 1620 ? await wheelBurst(tree) : undefined;
              console.log(
                "TREE_SCROLL=" +
                  JSON.stringify({ count, windowed, mountMs, nodes, samples, churn, wheel }),
              );
            } finally {
              await tree.destroy();
              tree.element.remove();
            }
          }
        }
      } finally {
        stylesheet.dispose();
        lumine.project.setPaths(paths);
      }
    },
  );
});

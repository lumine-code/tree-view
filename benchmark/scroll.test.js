const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const TreeView = require("../lib/tree-view");
const TreeEntry = require("../lib/tree-entry");
const TreeRowWindow = require("../lib/tree-row-window");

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
  intervals.sort((a, b) => a - b);
  return {
    frames: intervals.length,
    p95: intervals[Math.ceil(intervals.length * 0.95) - 1],
    max: intervals.at(-1),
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
              for (const step of [12, 144, 480]) {
                const costs = [];
                const dispatch = [];
                for (let i = 0; i < 120; i++) {
                  const offset = (i * step) % (2 * maximum);
                  const top = Math.min(offset, 2 * maximum - offset);
                  const before = performance.now();
                  tree.scroller.scrollTop = top;
                  tree.scroller.dispatchEvent(new Event("scroll"));
                  dispatch.push(performance.now() - before);
                  tree.list.getBoundingClientRect();
                  costs.push(performance.now() - before);
                  const middle = tree.indexAtOffset(top + tree.scrollportHeight / 2);
                  assert.equal(tree.rowViews.has(rows[middle]), true);
                }
                costs.sort((a, b) => a - b);
                dispatch.sort((a, b) => a - b);
                samples.push({
                  step,
                  p95: costs[Math.ceil(costs.length * 0.95) - 1],
                  dispatch: dispatch[Math.ceil(dispatch.length * 0.95) - 1],
                  max: costs.at(-1),
                });
              }
              const wheel = count === 1620 ? await wheelBurst(tree) : undefined;
              console.log(
                "TREE_SCROLL=" +
                  JSON.stringify({ count, windowed, mountMs, nodes, samples, wheel }),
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

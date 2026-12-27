const { it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { GitRepository } = require("lumine");

const parameters = { singleFileCount: 100000, multiRootCount: 25, filesPerRoot: 1000 };
const frame = () => new Promise(requestAnimationFrame);
const now = () => performance.now();
const round = (ms) => Number(ms.toFixed(2));
const filename = (index) => "photo-" + String(index).padStart(6, "0") + ".JPG";

// Avoid holding a mock call record for every file during the measurement.
function replace(t, object, key, value) {
  const saved = Object.getOwnPropertyDescriptor(object, key);
  object[key] = value;
  t.after(() => {
    if (saved) Object.defineProperty(object, key, saved);
    else delete object[key];
  });
}

// Use the editor's actual path normalization and cache lookups without a
// live Git index or a platform-dependent filesystem traversal.
function repository(base) {
  const { getStatusPathKey, relativize, getStatusSnapshot, isPathIgnoredCached } =
    GitRepository.prototype;
  return {
    getStatusPathKey,
    relativize,
    getStatusSnapshot,
    isPathIgnoredCached,
    workingDirectoryPath: base,
    getWorkingDirectory: () => base,
    workingDirectoryAliases: new Set([base]),
    caseInsensitiveFs: process.platform === "win32",
    statusSnapshot: { initialized: true, includesIgnored: true, generation: 1 },
    ignoredFileKeys: new Set(["absent.tmp"]),
    ignoredDirKeys: new Set(),
    onDidChangeStatusPaths: () => ({ dispose() {} }),
    getDirectoryStatusSummary: () => null,
    getPathStatusSummary: () => null,
    isSubmodule: () => false,
    isDestroyed: () => false,
  };
}

function mounted(tree) {
  const { scrollTop, clientHeight } = tree.scroller;
  const first = tree.indexAtOffset(scrollTop);
  const last = tree.indexAtOffset(scrollTop + clientHeight - 1);
  if (!clientHeight || first < 0 || last < first) return false;
  for (let index = first; index <= last; index++) {
    const entry = tree.visibleRows[index];
    const row = tree.rowViews.get(entry);
    if (!row?.element.isConnected || row.entry !== entry || row.name.textContent !== entry.name)
      return false;
  }
  return true;
}

async function open(tree, metrics, prefix) {
  await frame();
  const previousText = tree.list.textContent;
  assert.ok(previousText);
  let worst = 0,
    missing = 0,
    handle;
  const start = now();
  let previous = start;
  function sample() {
    const current = now();
    worst = Math.max(worst, current - previous);
    previous = current;
    if (!tree.rootsLoadingView.hidden) {
      if (tree.previousRows?.firstElementChild?.textContent !== previousText) missing++;
    } else if (!mounted(tree)) missing++;
    handle = requestAnimationFrame(sample);
  }
  handle = requestAnimationFrame(sample);
  try {
    // Include the asynchronous reader, sorting and atomic publication.
    await tree.updateRoots();
    metrics[prefix + "OpenMs"] = round(now() - start);
    tree.list.getBoundingClientRect();
    // This is the first renderer callback after publication, not a physical
    // display timestamp. Include the layout fence in the last frame gap.
    await frame();
    metrics[prefix + "FirstFrameMs"] = round(now() - start);
    metrics[prefix + "MaxFrameGapMs"] = round(worst);
  } finally {
    cancelAnimationFrame(handle);
  }
  assert.equal(missing, 0);
  assert.equal(tree.previousRows, null);
  assert.ok(tree.rootsLoadingView.hidden && mounted(tree));
}

function checkListing(tree, paths, count) {
  assert.equal(tree.visibleRows.length, paths.length * (count + 1));
  assert.equal(tree.roots.length, paths.length);
  let index = 0;
  for (const [i, root] of tree.roots.entries()) {
    assert.equal(root.getPath(), paths[i]);
    assert.equal(root.directory.entries.size, count);
    assert.ok(tree.visibleRows[index++] === root);
    for (let j = 0; j < count; j++, index++) {
      const entry = tree.visibleRows[index];
      assert.equal(entry.name, filename(j));
      assert.ok(entry.file === root.directory.entries.get(entry.name));
      assert.equal(entry.index, index);
      assert.equal(entry.top, tree.rowTops[index]);
      assert.equal(entry.top + entry.height, tree.rowTops[index + 1]);
    }
  }
}

async function scroll(tree) {
  const max = tree.scroller.scrollHeight - tree.scroller.clientHeight;
  assert.ok(max > 0);
  const samples = [];
  await frame();
  for (let i = 0; i < 32; i++) {
    const top = Math.round((max * ((i * 13) % 32)) / 31);
    // Time the synchronous handler and layout. Check both this frame and
    // the next callback so an empty intermediate viewport cannot pass.
    const start = now();
    tree.scroller.scrollTop = top;
    tree.scroller.dispatchEvent(new Event("scroll"));
    tree.list.getBoundingClientRect();
    samples.push(now() - start);
    assert.ok(mounted(tree));
    await frame();
    assert.ok(Math.abs(tree.scroller.scrollTop - top) <= 1);
    assert.ok(mounted(tree));
  }
  return round(samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]);
}

it(
  "opens and scrolls wide directory listings without empty frames",
  { timeout: 180000 },
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "tree-open-"));
    const paths = [];
    const listings = new Map();
    t.after(() => {
      for (const folder of listings.keys()) fs.rmdirSync(folder);
      fs.rmdirSync(base);
    });
    const repo = repository(base);
    const getForPath = lumine.repositories.getForPath.bind(lumine.repositories);
    replace(t, lumine.project, "getPaths", () => paths.slice());
    replace(t, lumine.repositories, "getForPath", (file) =>
      file?.startsWith(base + path.sep) ? repo : getForPath(file),
    );
    const workspace = lumine.workspace.getElement();
    const style = workspace.style.cssText;
    t.after(() => {
      workspace.style.cssText = style;
    });
    workspace.style.cssText = "position:fixed;left:0;top:0;width:990px;height:720px";
    globalThis.attachToDOM(workspace);
    const root = path.resolve(__dirname, "..");
    const pack = await lumine.packages.activatePackage(root);
    assert.equal(fs.realpathSync(pack.path), fs.realpathSync(root));
    for (const key of [
      "hideIgnoredNames",
      "hideVcsIgnoredFiles",
      "squashDirectoryNames",
      "autoReveal",
      "sortByExtension",
    ])
      lumine.config.set("tree-view." + key, false);
    const Directory = require("../lib/entries/directory");
    const files = require("../lib/operations/fs-compat");
    const io = files.promises;
    const fileStat = fs.statSync(__filename);
    replace(t, Directory.prototype, "watch", async () => {});
    replace(t, files, "promises", {
      ...io,
      async readdir(folder) {
        return listings.get(folder) ?? io.readdir(folder);
      },
      async lstat(file) {
        return listings.has(path.dirname(file)) ? fileStat : io.lstat(file);
      },
    });
    function add(name, count) {
      const folder = path.join(base, name);
      fs.mkdirSync(folder);
      listings.set(
        folder,
        Array.from({ length: count }, (_, i) => filename(count - i - 1)),
      );
      return folder;
    }
    const metrics = {};
    try {
      const tree = pack.mainModule.getTreeViewInstance();
      await tree.show();
      tree.setStickyHeaderMode("directories");
      const seed = add("seed", 48);
      for (const [prefix, roots, count] of [
        ["single", 1, parameters.singleFileCount],
        ["multi", parameters.multiRootCount, parameters.filesPerRoot],
      ]) {
        paths.splice(0, paths.length, seed);
        await tree.updateRoots();
        await frame();
        assert.ok(mounted(tree));
        paths.length = 0;
        for (let i = 0; i < roots; i++) paths.push(add(prefix + "-" + i, count));
        await open(tree, metrics, prefix);
        checkListing(tree, paths, count);
        metrics[prefix + "ScrollP95Ms"] = await scroll(tree);
      }
    } finally {
      await lumine.packages.deactivatePackage("tree-view");
    }
    console.log("LUMINE_PERF=" + JSON.stringify({ scenario: "tree-open", metrics, parameters }));
  },
);

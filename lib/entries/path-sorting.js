const path = require("node:path");
const { ProjectPathIndex } = require("lumine");
const { sortEntries, sortEntriesAsync } = require("./entry-sorting");
const { readSortingOptions } = require("./sorting-config");
const { LARGE_LISTING_SIZE, pauseIfNeeded } = require("./listing-budget");

const separator = path.sep === "\\" ? /[/\\]/ : "/";

function directory(name) {
  return { name, kind: "directory", folders: new Map(), children: [] };
}

async function orderedEntries(entries, options, signal) {
  signal?.throwIfAborted();
  if (entries.length <= LARGE_LISTING_SIZE) return sortEntries(entries, options);
  const result = await sortEntriesAsync(entries, options, () => !signal?.aborted);
  signal?.throwIfAborted();
  return result;
}

function sortProjectPaths(paths, options) {
  return sortPaths(paths, options, lumine.project.getPaths());
}

async function sortPaths(paths, { getPath = (value) => value, signal } = {}, projectPaths) {
  signal?.throwIfAborted();
  const options = readSortingOptions();
  const project = projectPaths && new ProjectPathIndex(projectPaths);
  const roots = new Map(projectPaths?.map((root) => [root, directory(root)]));
  // Many matches share a directory. Resolve its project and walk its
  // ancestors once, without retaining paths beyond this request.
  const parents = new Map();
  const other = directory("");
  const pathless = [];
  // Only the supplied paths exist in this tree. A deleted file and a new
  // directory of the same name can both be present in a single change list.
  for (let index = 0; index < paths.length; index++) {
    if (index && index % LARGE_LISTING_SIZE === 0) {
      const pause = pauseIfNeeded();
      if (pause) await pause;
    }
    signal?.throwIfAborted();
    const item = paths[index];
    const filePath = getPath(item);
    if (!filePath) {
      pathless.push(item);
      continue;
    }
    const offset = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf(path.sep)) + 1;
    const prefix = filePath.slice(0, offset);
    let parent = parents.get(prefix);
    if (!parent) {
      const root = prefix && project?.rootFor(prefix);
      parent = roots.get(root) ?? other;
      const parts = (root ? path.relative(root, filePath) : filePath).split(separator);
      for (let i = 0; i < parts.length - 1; i++) {
        const name = parts[i];
        let child = parent.folders.get(name);
        if (!child) {
          child = directory(name);
          parent.folders.set(name, child);
          parent.children.push(child);
        }
        parent = child;
      }
      parents.set(prefix, parent);
    }
    parent.children.push({ name: filePath.slice(offset), kind: "file", item });
  }

  // Sort siblings together, including directory slots when files are
  // grouped by extension. A pairwise comparison of full paths cannot do this.
  const result = [];
  const pending = [other, ...Array.from(roots.values()).reverse()];
  let visited = 0;
  while (pending.length) {
    if (++visited % LARGE_LISTING_SIZE === 0) {
      const pause = pauseIfNeeded();
      if (pause) await pause;
    }
    signal?.throwIfAborted();
    const entry = pending.pop();
    if (entry.kind === "file") {
      result.push(entry.item);
      continue;
    }
    const { children } = entry;
    if (children.length > LARGE_LISTING_SIZE) {
      await orderedEntries(children, options, signal);
    } else {
      sortEntries(children, options);
    }
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
  }
  return pathless.length ? result.concat(pathless) : result;
}

module.exports = {
  sortPaths,
  sortProjectPaths,
  sortEntries: (entries, { signal } = {}) =>
    orderedEntries(entries.slice(), readSortingOptions(), signal),
};

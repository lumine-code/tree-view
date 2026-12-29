const path = require("node:path");
const { sortEntries, sortEntriesAsync } = require("./entry-sorting");
const { readSortingOptions } = require("./sorting-config");
const { LARGE_LISTING_SIZE, pauseIfNeeded } = require("./listing-budget");

const separator = path.sep === "\\" ? /[/\\]/ : "/";

function directory(name) {
  return { name, kind: "directory", folders: new Map(), children: [] };
}

async function sortPaths(paths) {
  const options = readSortingOptions();
  const root = directory("");
  // Only the supplied paths exist in this tree. A deleted file and a new
  // directory of the same name can both be present in a single change list.
  for (let index = 0; index < paths.length; index++) {
    if (index && index % LARGE_LISTING_SIZE === 0) {
      const pause = pauseIfNeeded();
      if (pause) await pause;
    }
    const filePath = paths[index];
    const parts = filePath.split(separator);
    let parent = root;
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
    parent.children.push({ name: parts.at(-1), kind: "file", filePath });
  }

  // Sort siblings together, including directory slots when files are
  // grouped by extension. A pairwise comparison of full paths cannot do this.
  const result = [];
  const pending = [root];
  let visited = 0;
  while (pending.length) {
    if (++visited % LARGE_LISTING_SIZE === 0) {
      const pause = pauseIfNeeded();
      if (pause) await pause;
    }
    const entry = pending.pop();
    if (entry.kind === "file") {
      result.push(entry.filePath);
      continue;
    }
    const { children } = entry;
    if (children.length > LARGE_LISTING_SIZE) {
      await sortEntriesAsync(children, options, () => true);
    } else {
      sortEntries(children, options);
    }
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
  }
  return result;
}

module.exports = { sortPaths };

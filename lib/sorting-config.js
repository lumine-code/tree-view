const SORTING_CONFIG_KEYS = [
  "tree-view.sortMethod",
  "tree-view.sortByBase",
  "tree-view.sortFoldersBeforeFiles",
  "tree-view.sortByExtension",
];

function readSortingOptions() {
  const [sortMethod, sortByBase, sortFoldersBeforeFiles, sortByExtension] = SORTING_CONFIG_KEYS.map(
    (key) => lumine.config.get(key),
  );
  return { sortMethod, sortByBase, sortFoldersBeforeFiles, sortByExtension };
}

module.exports = { readSortingOptions, SORTING_CONFIG_KEYS };

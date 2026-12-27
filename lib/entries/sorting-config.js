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

function sameSortingOptions(a, b) {
  return (
    a.sortMethod === b.sortMethod &&
    a.sortByBase === b.sortByBase &&
    a.sortFoldersBeforeFiles === b.sortFoldersBeforeFiles &&
    a.sortByExtension === b.sortByExtension
  );
}

module.exports = { readSortingOptions, sameSortingOptions, SORTING_CONFIG_KEYS };

const naturalCompare = require("natural-compare-lite");
const { readSortingOptions } = require("./sorting-config");
const collatorCompare = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
  .compare;

function compareSpelling(first, second) {
  return first < second ? -1 : first > second ? 1 : 0;
}

function sortEntries(
  entries,
  {
    sortMethod,
    sortByBase = true,
    sortFoldersBeforeFiles = true,
    sortByExtension = false,
  } = readSortingOptions(),
) {
  if (entries.length < 2) return entries;
  const compare = sortMethod === "natural" ? naturalCompare : collatorCompare;

  // Compute keys once per entry. Renames and policy changes take effect on the
  // next sort, and the original spelling breaks otherwise equal name ties.
  let folderCount = 0;
  const keys = entries.map((entry) => {
    const folder = entry.kind === "directory";
    if (folder) folderCount++;
    const name = entry.name;
    const dot = sortByBase || (sortByExtension && !folder) ? name.lastIndexOf(".") : -1;
    const suffix = dot > 0 ? name.slice(dot).toLowerCase() : "";
    return {
      entry,
      folder,
      base: (sortByBase && suffix ? name.slice(0, dot) : name).toLowerCase(),
      suffix,
      extension: suffix === "." ? "" : suffix,
    };
  });

  const compareNames = (first, second) =>
    compare(first.base, second.base) ||
    (sortByBase ? compare(first.suffix, second.suffix) : 0) ||
    Number(second.folder) - Number(first.folder) ||
    compareSpelling(first.entry.name, second.entry.name);

  const compareExtensions = (first, second) =>
    first.extension === second.extension
      ? 0
      : compare(first.extension, second.extension) ||
        compareSpelling(first.extension, second.extension);
  const compareFiles = (first, second) =>
    compareExtensions(first, second) || compareNames(first, second);

  if (sortFoldersBeforeFiles) {
    keys.sort(
      (first, second) =>
        Number(second.folder) - Number(first.folder) ||
        (sortByExtension && !first.folder
          ? compareFiles(first, second)
          : compareNames(first, second)),
    );
  } else if (sortByExtension && folderCount === 0) {
    keys.sort(compareFiles);
  } else {
    keys.sort(compareNames);
    if (sortByExtension && folderCount < keys.length) {
      // Keep each directory at its position in name order. Sorting file pairs
      // by extension and mixed pairs by name in a single pass can form cycles.
      const files = keys.filter((key) => !key.folder).sort(compareExtensions);
      let nextFile = 0;
      for (let index = 0; index < keys.length; index++) {
        if (!keys[index].folder) keys[index] = files[nextFile++];
      }
    }
  }

  for (let index = 0; index < entries.length; index++) entries[index] = keys[index].entry;
  return entries;
}

module.exports = { sortEntries };

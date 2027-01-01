const naturalCompare = require("natural-compare-lite");
const { readSortingOptions } = require("./sorting-config");
const { pauseIfNeeded } = require("./listing-budget");
const collatorCompare = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
  .compare;

function compareSpelling(first, second) {
  return first < second ? -1 : first > second ? 1 : 0;
}

// Keep the synchronous API and the asynchronous listing on exactly the
// same key, tie-break and mixed-directory policies.
function sortEntries(entries, options) {
  return orderEntries(entries, options, false).next().value;
}

async function sortEntriesAsync(entries, options, isCurrent) {
  const steps = orderEntries(entries, options, true);
  while (isCurrent()) {
    const step = steps.next();
    if (step.done) return step.value;
    const pause = pauseIfNeeded();
    if (pause) await pause;
  }
}

// Native sort is fast on small runs. Merge only overlapping runs and take
// from the left on ties so the original directory order remains stable.
function* sortKeys(keys, compare, cooperative) {
  const size = 512;
  if (!cooperative || keys.length <= size) {
    keys.sort(compare);
    return;
  }
  for (let start = 0; start < keys.length; start += size) {
    const run = keys.slice(start, start + size).sort(compare);
    for (let i = 0; i < run.length; i++) keys[start + i] = run[i];
    yield;
  }
  const left = [];
  for (let width = size; width < keys.length; width *= 2) {
    for (let start = 0; start + width < keys.length; start += 2 * width) {
      const middle = start + width;
      if (compare(keys[middle - 1], keys[middle]) <= 0) continue;
      const end = Math.min(middle + width, keys.length);
      // Entire runs can arrive in reverse order. Copy the right run
      // first only on a strict separation so equal names remain stable.
      const rightFirst = compare(keys[end - 1], keys[start]) < 0;
      for (let i = 0; i < width; i++) left[i] = keys[start + i];
      let a = 0,
        b = middle;
      for (let i = start; a < width; i++) {
        keys[i] =
          b === end || (!rightFirst && compare(left[a], keys[b]) <= 0) ? left[a++] : keys[b++];
        if (i % size === 0) yield;
      }
    }
  }
}

function* orderEntries(
  entries,
  {
    sortMethod,
    sortByBase = true,
    sortFoldersBeforeFiles = true,
    sortByExtension = false,
  } = readSortingOptions(),
  cooperative,
) {
  if (entries.length < 2) return entries;
  const compare = sortMethod === "natural" ? naturalCompare : collatorCompare;

  // Compute keys once per entry. Renames and policy changes take effect on the
  // next sort, and the original spelling breaks otherwise equal name ties.
  let folderCount = 0;
  const keys = [];
  for (const entry of entries) {
    const folder = entry.kind === "directory";
    if (folder) folderCount++;
    const name = entry.name;
    const dot = sortByBase || (sortByExtension && !folder) ? name.lastIndexOf(".") : -1;
    const suffix = dot > 0 ? name.slice(dot).toLowerCase() : "";
    keys.push({
      entry,
      folder,
      base: (sortByBase && suffix ? name.slice(0, dot) : name).toLowerCase(),
      suffix,
      extension: suffix === "." ? "" : suffix,
    });
    if (cooperative && keys.length % 512 === 0) yield;
  }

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
    yield* sortKeys(
      keys,
      (first, second) =>
        Number(second.folder) - Number(first.folder) ||
        (sortByExtension && !first.folder
          ? compareFiles(first, second)
          : compareNames(first, second)),
      cooperative,
    );
  } else if (sortByExtension && folderCount === 0) {
    yield* sortKeys(keys, compareFiles, cooperative);
  } else {
    yield* sortKeys(keys, compareNames, cooperative);
    if (sortByExtension && folderCount < keys.length) {
      // Keep each directory at its position in name order. Sorting file pairs
      // by extension and mixed pairs by name in a single pass can form cycles.
      const files = keys.filter((key) => !key.folder);
      yield* sortKeys(files, compareExtensions, cooperative);
      let nextFile = 0;
      for (let index = 0; index < keys.length; index++) {
        if (!keys[index].folder) keys[index] = files[nextFile++];
      }
    }
  }

  for (let index = 0; index < entries.length; index++) entries[index] = keys[index].entry;
  return entries;
}

module.exports = { sortEntries, sortEntriesAsync };

const path = require("path");
const fs = require("../operations/fs-compat");
const { pauseIfNeeded, LARGE_LISTING_SIZE } = require("./listing-budget");

// Read filesystem facts without creating models or publishing partial results.
// Workers write at readdir indices so I/O completion cannot change stable ties.
module.exports = async function readDirectoryEntries(
  directory,
  {
    isCurrent = () => true,
    concurrency = 16,
    changedNames,
    hasDeletions = false,
    isPathIgnored = () => false,
    squashDirectoryNames = lumine.config.get("tree-view.squashDirectoryNames"),
  } = {},
) {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("Directory reader concurrency must be a positive integer");
  }
  if (!isCurrent()) return [];

  // Publishing replacement rows is synchronous. Large batches need the
  // cooperative listing builder. A deletion or a possible change to a
  // sibling link's target needs an authoritative inventory.
  if (
    changedNames &&
    !hasDeletions &&
    !directory.symlinkCount &&
    changedNames.size <= LARGE_LISTING_SIZE
  ) {
    const replacements = await probeChanges(directory, changedNames, concurrency, isCurrent);
    if (!isCurrent()) return null;
    if (replacements) return replacements.length ? { replacements } : null;
  }

  const previousRealPath = directory.realPath;
  await directory.loadRealPathPromise();
  if (!isCurrent()) return [];
  if (directory.realPath !== previousRealPath) changedNames = null;

  let names;
  try {
    names = await fs.promises.readdir(directory.path);
  } catch (error) {
    // A transient sharing/permission failure is not an empty directory.
    if (directory.entries?.size && !fs.isMissingPathError(error)) return null;
    return [];
  }
  if (!isCurrent()) return [];

  const entries = new Array(names.length);
  const large = names.length > LARGE_LISTING_SIZE;
  // readdir returns individual names. Normalize the parent just once rather
  // than parsing the entire project path for every file in a wide directory.
  const prefix =
    large && path.isAbsolute(directory.path) ? path.join(directory.path, path.sep) : null;
  const folded =
    changedNames && fs.isCaseInsensitive()
      ? new Set(Array.from(changedNames, (name) => name.toLowerCase()))
      : null;
  let nextIndex = 0;
  async function worker() {
    while (isCurrent() && nextIndex < names.length) {
      if (large) {
        const pause = pauseIfNeeded();
        if (pause) {
          await pause;
          continue;
        }
      }
      const index = nextIndex++;
      const name = names[index];
      const existing = directory.entries?.get(name);
      // readdir owns membership and case spelling. Only named, newly
      // discovered or moved entries need fresh metadata. A symlink's target
      // can disappear without a change to the link itself.
      const reusable =
        existing && !existing.destroyed && !existing.repositoryStatusRegistration.moved;
      if (
        changedNames &&
        reusable &&
        !existing.symlink &&
        !changedNames.has(name) &&
        !folded?.has(name.toLowerCase())
      ) {
        entries[index] = retainedRecord(directory, name);
        continue;
      }
      // Reuse only the spelling that readdir just confirmed. A compact
      // directory's display path can be several levels below its source.
      const fullPath =
        existing?.sourcePath ??
        existing?.path ??
        (prefix ? prefix + name : path.join(directory.path, name));
      const ignored = isPathIgnored(fullPath);
      if (!isCurrent()) return;
      if (ignored) continue;

      let stat = await statNoException("lstat", fullPath);
      if (!isCurrent()) return;
      const symlink = stat && stat.isSymbolicLink();
      if (symlink) {
        stat = await statNoException("stat", fullPath);
        if (!isCurrent()) return;
      }
      if (!stat) {
        // Keep a known row during a sharing violation. ENOENT and ENOTDIR
        // still remove a vanished entry or a dangling symlink.
        if (stat === null && reusable) entries[index] = retainedRecord(directory, name);
        continue;
      }

      const kind = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : null;
      if (!kind) continue;
      const entry = { name, fullPath, stat, symlink, kind };
      if (existing && directory.hasEntryOfKind(name, kind, stat, symlink)) {
        // Reload keeps the same models and paths. Their fresh stat above still
        // filters missing entries and broken links, but preparation is only
        // needed for a new model that will consume its result.
        entry.realPath = existing.realPath ?? path.join(directory.realPath, name);
        if (kind === "directory") {
          if (existing.path !== fullPath) entry.directoryPath = existing.path;
          if (existing.squashedNames) entry.squashedNames = existing.squashedNames;
        }
        entries[index] = entry;
        continue;
      }
      let resolvedPath = fullPath;
      if (kind === "directory" && squashDirectoryNames && !symlink) {
        const squashed = await squashDirectory(name, fullPath, isCurrent);
        if (!isCurrent()) return;
        if (squashed) {
          entry.directoryPath = squashed.directoryPath;
          entry.squashedNames = squashed.squashedNames;
          entry.targetStats = squashed.targetStats;
          resolvedPath = squashed.directoryPath;
        }
      }

      if (symlink || entry.directoryPath) {
        entry.realPath = await realPathOrOriginal(resolvedPath, isCurrent);
        if (!isCurrent()) return;
      } else {
        // The parent is already canonical. Ordinary children need no separate
        // realpath request, which also keeps model construction free of I/O.
        entry.realPath =
          directory.realPath === directory.path ? fullPath : path.join(directory.realPath, name);
      }
      entries[index] = entry;
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, names.length) }, () => worker()));
  return isCurrent() ? entries.filter(Boolean) : [];
};

// Limit simultaneous I/O independently of the number of known names. Any
// inconclusive probe requires readdir.
async function probeChanges(directory, changedNames, concurrency, isCurrent) {
  for (const name of changedNames) if (!directory.entries.has(name)) return null;
  const names = changedNames.values();
  const replacements = [];
  let enumerate = false;
  async function probe() {
    while (!enumerate && isCurrent()) {
      const { value: name, done } = names.next();
      if (done) return;
      const fullPath = path.join(directory.path, name);
      const stat = await statNoException("lstat", fullPath);
      if (enumerate || !isCurrent()) return;
      if (!stat || stat.isSymbolicLink()) {
        enumerate = true;
        return;
      }
      const kind = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : null;
      if (kind && directory.hasEntryOfKind(name, kind, stat, false)) continue;
      if (
        kind !== "file" ||
        !directory.listingOrder ||
        !directory.hasEntryOfKind(name, "file", undefined, false)
      ) {
        enumerate = true;
        return;
      }
      const record = { name, fullPath, stat, kind, symlink: false };
      replacements.push(record);
      // Check spelling and parent resolution before reusing a file slot.
      const previous = directory.entries.get(name);
      record.realPath = await statNoException("realpath", fullPath);
      if (!record.realPath || record.realPath !== previous.realPath) enumerate = true;
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, changedNames.size) }, probe));
  return enumerate ? null : replacements;
}

function retainedRecord(directory, name) {
  const kind = directory.hasEntryOfKind(name, "directory") ? "directory" : "file";
  return { name, kind, retained: true };
}

async function statNoException(method, fullPath) {
  try {
    return await fs.promises[method](fullPath);
  } catch (error) {
    return fs.isMissingPathError(error) ? false : null;
  }
}

async function realPathOrOriginal(fullPath, isCurrent) {
  try {
    return await fs.promises.realpath(fullPath);
  } catch (error) {
    if (isCurrent() && !fs.isMissingPathError(error)) {
      console.warn(`tree-view: could not resolve real path for ${fullPath}: ${error.message}`);
    }
    return fullPath;
  }
}

async function squashDirectory(name, fullPath, isCurrent) {
  const names = [name];
  let directoryPath = fullPath;
  let targetStats;
  while (isCurrent()) {
    let contents;
    try {
      contents = await fs.promises.readdir(directoryPath);
    } catch {
      break;
    }
    if (!isCurrent() || contents.length !== 1) break;

    const nextPath = path.join(directoryPath, contents[0]);
    // Keep links visible as links. Their target may lead back up this chain.
    const stat = await statNoException("lstat", nextPath);
    if (!isCurrent() || !stat || !stat.isDirectory()) break;

    names.push(path.relative(directoryPath, nextPath));
    directoryPath = nextPath;
    targetStats = stat;
  }

  if (names.length < 2) return null;
  return {
    directoryPath,
    targetStats,
    squashedNames: [names.slice(0, -1).join(path.sep) + path.sep, names[names.length - 1]],
  };
}

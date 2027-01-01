const path = require("path");

const { Emitter, CompositeDisposable, watchDirectory } = require("lumine");
const fs = require("../operations/fs-compat");
const File = require("./file");
const { repoForPath } = require("../helpers");
const repositoryStatusObserver = require("../status/repository-status-observer");
const bufferStatusObserver = require("../status/buffer-status-observer");
const { sortEntries, sortEntriesAsync } = require("./entry-sorting");
const { readSortingOptions, sameSortingOptions } = require("./sorting-config");
const { pauseIfNeeded, hasPendingWork, LARGE_LISTING_SIZE } = require("./listing-budget");

// File-watch already settles individual paths. Allow a short turn for an
// isolated change and a bounded quiet period for sustained membership edits.
const WATCH_BATCH_MS = 16;
const WATCH_QUIET_MS = 80;
const WATCH_MAX_WAIT_MS = 200;
const MAX_CHANGED_NAMES = 4096;

// Sibling watchers often finish together. Wide listings can be separated
// by several cooperative turns. Join those while CPU work is queued, with
// a two-frame limit so a busy sibling cannot starve the ready scans.
let rescanTurn;
function nextRescanTurn(wide = false) {
  if (!rescanTurn) {
    rescanTurn = new Promise((resolve) => {
      const deadline = wide ? performance.now() + 32 : 0;
      const finish = () => {
        if (hasPendingWork() && performance.now() < deadline) return setImmediate(finish);
        rescanTurn = null;
        resolve();
      };
      setImmediate(finish);
    });
  }
  return rescanTurn;
}

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

module.exports = class Directory {
  constructor({
    name,
    fullPath,
    symlink,
    expansionState,
    isRoot,
    ignoredNames,
    useSyncFS,
    stats,
    preparedEntry,
  }) {
    this.name = name;
    this.symlink = symlink;
    this.expansionState = expansionState;
    this.isRoot = isRoot;
    this.ignoredNames = ignoredNames;
    // A squashed row represents the original child as well as its final
    // directory. Filtering must still inspect the unsquashed filesystem path.
    this.sourcePath = fullPath;
    this.ignoredByName = ignoredNames?.matches(fullPath) ?? false;
    this.useSyncFS = useSyncFS;
    this.stats = stats;
    this.destroyed = false;
    this.emitter = new Emitter();

    if (preparedEntry) {
      fullPath = preparedEntry.directoryPath ?? fullPath;
      this.squashedNames = preparedEntry.squashedNames;
      this.targetStats = preparedEntry.targetStats;
    } else if (lumine.config.get("tree-view.squashDirectoryNames") && !this.isRoot && !symlink) {
      fullPath = this.squashDirectoryNames(fullPath);
    }

    this.path = fullPath;
    this.realPath = preparedEntry?.realPath ?? this.path;
    if (fs.isCaseInsensitive()) {
      this.lowerCasePath = this.path.toLowerCase();
      this.lowerCaseRealPath = this.realPath.toLowerCase();
    }

    if (this.isRoot == null) {
      this.isRoot = false;
    }

    if (this.expansionState == null) {
      this.expansionState = {};
    }

    if (this.expansionState.isExpanded == null) {
      this.expansionState.isExpanded = false;
    }

    if (!(this.expansionState.entries instanceof Map)) {
      const entries = Array.isArray(this.expansionState.entries)
        ? this.expansionState.entries
        : Object.entries(this.expansionState.entries ?? {});
      this.expansionState.entries = new Map(entries);
    }

    this.status = null;
    this.entries = new Map();
    this.symlinkCount = 0;
    this.fullScanVersion = 0;

    this.bufferStatusRegistration = bufferStatusObserver.observe(this, () => this.updateStatus());

    this.repositoryStatusRegistration = repositoryStatusObserver.observe(this, {
      directory: true,
      onSnapshot: (repository, { ignoredPathsChanged }) => {
        if (ignoredPathsChanged) this.applyRepositoryChange(repository);
        else this.updateStatus(repository);
      },
      onRepositoryChange: (repository) => this.applyRepositoryChange(repository),
    });
    this.updateStatus(this.repositoryStatusRegistration.repository);
    if (!preparedEntry) this.loadRealPath();
  }

  destroy() {
    this.destroyed = true;
    this.unwatch();
    this.repositoryStatusRegistration.dispose();
    this.bufferStatusRegistration.dispose();
    this.emitter.emit("did-destroy");
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  onDidStatusChange(callback) {
    return this.emitter.on("did-status-change", callback);
  }

  onDidChangeVisibility(callback) {
    return this.emitter.on("did-change-visibility", callback);
  }

  onDidAddEntries(callback) {
    return this.onDidChangeEntries(({ added }) => {
      if (added.length) callback(added);
    });
  }

  onDidRemoveEntries(callback) {
    return this.onDidChangeEntries(({ removed }) => {
      if (removed.size) callback(removed);
    });
  }

  onDidChangeEntries(callback) {
    return this.emitter.on("did-change-entries", callback);
  }

  publishEntries(removed, added, { batch = false, prepared, sameSlots = false } = {}) {
    if (!removed.size && !added.length) return;
    // A replacement may change the target of an unmentioned link. Count
    // only committed models, never speculative or superseded listings.
    for (const entry of removed.values()) if (entry.symlink) this.symlinkCount--;
    for (const entry of added) if (entry.symlink) this.symlinkCount++;
    this.emitter.emit("did-change-entries", {
      removed: new Set(removed.values()),
      added,
      batch,
      prepared,
      sameSlots,
    });
  }

  onDidCollapse(callback) {
    return this.emitter.on("did-collapse", callback);
  }

  onDidExpand(callback) {
    return this.emitter.on("did-expand", callback);
  }

  loadRealPathPromise() {
    return new Promise((resolve) => this.loadRealPath(resolve));
  }

  loadRealPath(callback = null) {
    if (this.useSyncFS) {
      this.realPath = fs.realpathSync(this.path);
      if (fs.isCaseInsensitive()) {
        this.lowerCaseRealPath = this.realPath.toLowerCase();
      }
      callback?.();
    } else {
      fs.realpath(this.path, (error, realPath) => {
        if (this.destroyed) {
          callback?.();
          return;
        }
        if (error) {
          // Resolving the real path is best-effort; keep the original path and
          // carry on rather than dropping the entry. A missing path is an
          // expected race with watcher-driven moves and removals.
          if (!fs.isMissingPathError(error)) {
            console.warn(
              `tree-view: could not resolve real path for ${this.path}: ${error.message}`,
            );
          }
          callback?.();
          return;
        }
        if (realPath && realPath !== this.path) {
          this.realPath = realPath;
          if (fs.isCaseInsensitive()) {
            this.lowerCaseRealPath = this.realPath.toLowerCase();
          }
          this.updateStatus();
        }
        callback?.();
      });
    }
  }

  // Repository discovery is coordinated and time-sliced for every loaded tree
  // model. Only a directory whose owner actually changed reaches this hook.
  applyRepositoryChange(repository) {
    this.updateStatus(repository);
    // Filtering belongs to the visible projection. Repository changes can
    // hide or reveal existing models without a filesystem scan or teardown.
    this.emitter.emit("did-change-visibility");
  }

  // Update the status property of this directory using the repo.
  updateStatus(repo = repoForPath(this.path)) {
    const { status, staged } =
      this.repositoryStatusRegistration?.moveStatus ?? this.readStatus(repo);
    if (status !== this.status || staged !== this.staged) {
      this.status = status;
      this.staged = staged;
      this.emitter.emit("did-status-change", status);
    }
  }

  readStatus(repo) {
    if (repo?.isPathIgnoredCached(this.path)) return { status: "ignored", staged: false };
    const summary = repo?.getDirectoryStatusSummary(this.path);
    const dirty = bufferStatusObserver.hasModifiedDescendant(this.path, repo);
    let status = null;
    if (summary?.conflicted) status = "conflicted";
    else if (summary?.modified || dirty) status = "modified";
    else if (summary?.added) status = "added";

    const staged = Boolean(
      summary?.staged &&
      !summary.unstaged &&
      !dirty &&
      (status === "added" || status === "modified"),
    );
    return { status, staged };
  }

  // Does given full path start with the given prefix?
  isPathPrefixOf(prefix, fullPath) {
    return (
      fullPath.length > prefix.length &&
      fullPath.startsWith(prefix) &&
      (prefix.endsWith(path.sep) || fullPath[prefix.length] === path.sep)
    );
  }

  isPathEqual(pathToCompare) {
    return this.path === pathToCompare || this.realPath === pathToCompare;
  }

  // Public: Does this directory contain the given path?
  //
  // See lumine.Directory::contains for more details.
  contains(pathToCheck) {
    if (!pathToCheck) return false;

    // Normalize forward slashes to back slashes on Windows
    if (process.platform === "win32") {
      pathToCheck = pathToCheck.replace(/\//g, "\\");
    }

    let directoryPath;
    if (fs.isCaseInsensitive()) {
      directoryPath = this.lowerCasePath;
      pathToCheck = pathToCheck.toLowerCase();
    } else {
      directoryPath = this.path;
    }

    if (this.isPathPrefixOf(directoryPath, pathToCheck)) return true;

    // Check real path
    if (this.realPath !== this.path) {
      if (fs.isCaseInsensitive()) {
        directoryPath = this.lowerCaseRealPath;
      } else {
        directoryPath = this.realPath;
      }

      return this.isPathPrefixOf(directoryPath, pathToCheck);
    }

    return false;
  }

  // Public: Stop watching this directory for changes.
  unwatch() {
    this.expansionGeneration = (this.expansionGeneration || 0) + 1;
    this.cancelExpansion?.();
    this.cancelExpansion = null;
    this.expansionPromise = null;
    this.cancelListing();
    this.watchGeneration = (this.watchGeneration || 0) + 1;
    this.watchSubscriptions?.dispose();
    this.watchSubscriptions = null;
    clearTimeout(this.watchReloadTimer);
    this.watchReloadTimer = null;
    this.watchSubscription = null;

    for (let [key, entry] of this.entries) {
      entry.destroy();
      this.entries.delete(key);
    }
    this.symlinkCount = 0;
  }

  createWatchReconciler(generation) {
    let changedNames = new Set();
    let fullScanAtRequest;
    let membership = false;
    let deleted = false;
    let lastMembership = -Infinity;
    const current = () =>
      !this.destroyed && generation === this.watchGeneration && this.watchSubscriptions;
    const reload = async () => {
      if (!current()) return;
      // A log that is constantly appended to must not restart a slow
      // inventory forever. Keep collecting names behind the same timer.
      if (changedNames && !membership && this.listingTask) {
        await this.listingTask.promise;
        if (!current()) return;
      }
      this.watchReloadTimer = null;
      const names = changedNames;
      const hasDeletions = deleted;
      const requestedAfter = fullScanAtRequest;
      changedNames = new Set();
      membership = false;
      deleted = false;
      if (this.useSyncFS) {
        if (!fs.existsSync(this.path)) this.destroy();
        else this.reload();
        return;
      }
      if (!names) {
        // An explicit refresh after readiness already covers the gap. A
        // second pass can split a simultaneous refresh of adjacent roots.
        if (requestedAfter !== this.fullScanVersion) return;
        try {
          await fs.promises.access(this.path);
        } catch (error) {
          if (!current() || requestedAfter !== this.fullScanVersion) return;
          if (fs.isMissingPathError(error)) this.destroy();
          else throw error;
          return;
        }
        if (requestedAfter !== this.fullScanVersion) return;
      }
      if (current()) await this.reloadAsync({ rescan: true, changedNames: names, hasDeletions });
    };
    const flush = () => {
      const timer = this.watchReloadTimer;
      reload().catch((error) => {
        if (current() && this.watchReloadTimer === timer) this.watchReloadTimer = null;
        console.error(error);
      });
    };
    const waitForQuiet = (deadline) => {
      if (!current()) return;
      // Repeated creation/removal batches typically mean a checkout or
      // install. Publish once it settles, and keep making bounded progress
      // even if the stream never stops. Only one timer owns the directory.
      const remaining = Math.min(deadline, lastMembership + WATCH_QUIET_MS) - performance.now();
      if (!changedNames || remaining <= 0) flush();
      else this.watchReloadTimer = setTimeout(waitForQuiet, Math.ceil(remaining), deadline);
    };
    return (events) => {
      if (!current()) return;
      let receivedMembership = false;
      let burst = false;
      // Readiness and loss of coverage require an authoritative inventory.
      // Include "updated": a delete/create pair can have the same name.
      if (!events) changedNames = null;
      else if (changedNames) {
        for (const event of events) {
          if (event.action === "updated" && this.isPathEqual(event.path)) continue;
          if (!event.path || !this.filePathIsChildOfDirectory(event.path)) {
            changedNames = null;
            break;
          }
          if (event.action !== "updated") receivedMembership = true;
          if (event.action === "deleted") deleted = true;
          changedNames.add(path.basename(event.path));
          if (changedNames.size > MAX_CHANGED_NAMES) {
            changedNames = null;
            break;
          }
        }
        if (changedNames?.size === 0) return;
        if (receivedMembership) {
          membership = true;
          const now = performance.now();
          burst = now - lastMembership < WATCH_QUIET_MS;
          lastMembership = now;
        }
      }
      if (!changedNames) {
        fullScanAtRequest = this.fullScanVersion;
        if (this.listingTask?.changedNames) this.cancelListing();
      }
      if (this.watchReloadTimer) return;
      // Do not repeatedly restart an in-flight inventory during a checkout.
      // An isolated edit can still supersede a slow named read immediately.
      if (burst && changedNames) waitForQuiet(lastMembership + WATCH_MAX_WAIT_MS);
      else if (this.listingTask?.changedNames && membership && changedNames) flush();
      else this.watchReloadTimer = setTimeout(flush, WATCH_BATCH_MS);
    };
  }

  // Public: Watch this directory for changes.
  async watch() {
    if (this.watchSubscriptions) return;
    const generation = (this.watchGeneration || 0) + 1;
    this.watchGeneration = generation;
    const subscriptions = new CompositeDisposable();
    this.watchSubscriptions = subscriptions;
    try {
      await this.loadRealPathPromise();
      if (this.destroyed || generation !== this.watchGeneration) return;
      const reconcile = this.createWatchReconciler(generation);
      const watcher = watchDirectory(this.path);
      this.watchSubscription = watcher;
      subscriptions.add(
        watcher,
        watcher.onDidChange(reconcile),
        watcher.onDidInvalidate(() => reconcile()),
        watcher.onDidError((error) => console.error("Unable to watch tree directory", error)),
      );
      await watcher.ready;
      reconcile();
    } catch (error) {
      if (generation === this.watchGeneration) {
        if (!isAbortError(error)) console.error(error);
        subscriptions.dispose();
        clearTimeout(this.watchReloadTimer);
        this.watchReloadTimer = null;
        this.watchSubscriptions = null;
        this.watchSubscription = null;
      }
    }
  }

  hasEntryOfKind(name, kind, stat, symlink) {
    const entry = this.entries.get(name);
    // A new file can reuse the source name before the next watcher scan.
    if (!entry || entry.destroyed || entry.repositoryStatusRegistration.moved) return false;
    if (symlink != null && Boolean(entry.symlink) !== symlink) return false;
    if (entry.stats && stat && !fs.sameIdentity(entry.stats, stat)) return false;
    return kind === "directory" ? entry instanceof Directory : entry instanceof File;
  }

  getEntries() {
    let names;
    try {
      names = fs.readdirSync(this.path);
    } catch {
      names = [];
    }
    const records = [];
    for (const name of names) {
      const fullPath = path.join(this.path, name);

      let stat = fs.lstatSyncNoException(fullPath);
      const symlink = typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink();
      if (symlink) {
        stat = fs.statSyncNoException(fullPath);
      }

      const kind = stat.isDirectory?.() ? "directory" : stat.isFile?.() ? "file" : null;
      if (kind) records.push({ name, fullPath, symlink, stat, kind });
    }

    return sortEntries(records).map((record) =>
      // Retain names as placeholders for the insertion indices of new entries.
      this.hasEntryOfKind(record.name, record.kind, record.stat, record.symlink)
        ? record.name
        : this.createEntry(record),
    );
  }

  createEntry(record, { prepared = false, deferStatus = false } = {}) {
    const { name, fullPath, symlink, stat, kind } = record;
    const common = {
      name,
      fullPath,
      symlink,
      useSyncFS: this.useSyncFS,
      stats: flattenStats(stat),
    };
    if (kind === "directory") {
      return new Directory({
        ...common,
        expansionState: this.expansionState.entries.get(name),
        ignoredNames: this.ignoredNames,
        preparedEntry: prepared ? record : undefined,
      });
    }
    return new File({
      ...common,
      deferStatus,
      ignoredByName: this.ignoredNames.matches(fullPath, this.path),
      realPath: record.realPath,
    });
  }

  // Public: Perform a synchronous reload of the directory.
  reload() {
    this.cancelListing();
    this.fullScanVersion++;
    this.listingOrder = null;
    const newEntries = [];
    const removedEntries = new Map(this.entries);

    let index = 0;
    for (let entry of this.getEntries()) {
      if (this.entries.has(entry)) {
        removedEntries.delete(entry);
        index++;
        continue;
      }

      entry.indexInParentDirectory = index;
      index++;
      newEntries.push(entry);
    }

    for (const [name, entry] of removedEntries) {
      entry.destroy();
      this.entries.delete(name);
      this.expansionState.entries.delete(name);
    }
    for (const entry of newEntries) this.entries.set(entry.name, entry);
    this.publishEntries(removedEntries, newEntries);
  }

  cancelListing() {
    this.listingGeneration = (this.listingGeneration || 0) + 1;
    const task = this.listingTask;
    this.listingTask = null;
    task?.discard?.();
    task?.cancel();
  }

  // Keep the synchronous API for explicit callers. Normal expansion and
  // watcher refreshes read metadata off the renderer thread. Publish each
  // completed listing once: repeated partial renders restyle the growing
  // mounted tree and cost more than the filesystem work they try to spread.
  reloadAsync({ rescan = false, changedNames, hasDeletions = false } = {}) {
    if (this.destroyed) return Promise.resolve();
    if (this.listingTask) {
      const task = this.listingTask;
      task.hasDeletions ||= hasDeletions;
      if (task.changedNames) {
        if (!changedNames) {
          task.changedNames = null;
          task.rescan = true;
        } else {
          for (const name of changedNames) task.changedNames.add(name);
          if (task.changedNames.size > MAX_CHANGED_NAMES) task.changedNames = null;
        }
      }
      task.rescan ||= rescan;
      return task.promise;
    }
    const generation = (this.listingGeneration || 0) + 1;
    this.listingGeneration = generation;
    let cancel;
    const cancellation = new Promise((resolve) => {
      cancel = resolve;
    });
    const task = { generation, cancel, rescan, changedNames, hasDeletions, promise: null };
    this.listingTask = task;
    const isCurrent = () =>
      !this.destroyed && this.listingTask === task && generation === this.listingGeneration;
    task.promise = Promise.race([this.loadEntriesAsync(task, isCurrent), cancellation]).finally(
      () => {
        task.discard?.();
        if (this.listingTask === task) this.listingTask = null;
      },
    );
    return task.promise;
  }

  // Keep the published map and retained models untouched between turns.
  // Cancellation owns only subscriptions created by this scan.
  async loadLargeListing(task, records, ownsListing, batch) {
    const isCurrent = () => ownsListing() && !task.rescan;
    const added = [];
    let discardView;
    task.discard = () => {
      task.discard = null;
      discardView?.();
      for (const model of added) model.destroy();
    };
    const matcher = this.ignoredNames?.matcher;
    for (const record of records) {
      const pause = pauseIfNeeded();
      if (pause) {
        await pause;
        if (!isCurrent()) return;
      }
      if (
        !this.entries.size ||
        (!record.retained &&
          !this.hasEntryOfKind(record.name, record.kind, record.stat, record.symlink))
      ) {
        record.model = this.createEntry(record, { prepared: true, deferStatus: true });
        if (!isCurrent()) {
          record.model.destroy();
          return;
        }
        added.push(record.model);
      }
    }
    if (!added.length && records.length === this.entries.size) return;

    while (isCurrent()) {
      const order = readSortingOptions();
      await sortEntriesAsync(records, order, isCurrent);
      if (!isCurrent()) return;
      const entries = new Map();
      const newEntries = [];
      for (const record of records) {
        const pause = pauseIfNeeded();
        if (pause) {
          await pause;
          if (!isCurrent()) return;
        }
        if (record.model) newEntries.push(record.model);
        entries.set(record.name, record.model ?? this.entries.get(record.name));
      }
      const removed = new Map();
      if (records.length - added.length < this.entries.size) {
        for (const [name, entry] of this.entries) {
          if (entries.get(name) !== entry) removed.set(name, entry);
          const pause = pauseIfNeeded();
          if (pause) {
            await pause;
            if (!isCurrent()) return;
          }
        }
      }
      const prepared = await this.prepareView?.(entries, order, isCurrent, (discard) => {
        discardView = discard;
      });
      if (batch) {
        await nextRescanTurn(true);
      }
      if (!isCurrent()) return;
      if (!sameSortingOptions(order, readSortingOptions())) {
        prepared?.discard?.();
        discardView = null;
        continue;
      }
      if (matcher !== this.ignoredNames?.matcher) {
        for (const model of added)
          model.ignoredByName = this.ignoredNames.matches(model.sourcePath ?? model.path);
      }
      this.listingOrder = order;
      this.entries = entries;
      task.discard = null;
      let index = 0;
      for (const model of entries.values()) model.indexInParentDirectory = index++;
      for (const [name, entry] of removed) {
        this.expansionState.entries.delete(name);
        entry.destroy();
      }
      // A destroy listener may request a follow-up scan. Once the model map
      // has changed, its event still belongs to this directory generation.
      if (ownsListing()) this.publishEntries(removed, newEntries, { batch, prepared });
      else prepared?.discard?.();
      return;
    }
  }

  replaceFiles(records, isCurrent) {
    // The reader has checked that names, kinds and canonical paths match.
    // Retain order and publish all replacements as one model change.
    const removed = new Map();
    const added = [];
    for (const record of records) {
      const previous = this.entries.get(record.name);
      const file = this.createEntry(record, { prepared: true });
      added.push(file);
      if (!isCurrent()) {
        for (const model of added) model.destroy();
        return;
      }
      file.indexInParentDirectory = previous.indexInParentDirectory;
      removed.set(record.name, previous);
    }
    added.sort((a, b) => a.indexInParentDirectory - b.indexInParentDirectory);
    for (const file of added) this.entries.set(file.name, file);
    for (const previous of removed.values()) previous.destroy();
    if (isCurrent()) this.publishEntries(removed, added, { batch: true, sameSlots: true });
  }

  async loadEntriesAsync(task, isCurrent) {
    const readDirectoryEntries = require("./directory-reader");
    do {
      const batch = task.rescan && this.entries.size > 0;
      task.rescan = false;
      if (!task.changedNames) this.fullScanVersion++;
      const records = await readDirectoryEntries(this, {
        isCurrent: () => isCurrent() && !task.rescan,
        changedNames: task.changedNames,
        hasDeletions: task.hasDeletions,
      });
      if (!isCurrent()) return;
      if (task.rescan || !records) continue;
      if (records.replacements) {
        await nextRescanTurn();
        if (!isCurrent()) return;
        if (!task.rescan) this.replaceFiles(records.replacements, isCurrent);
        continue;
      }
      if (records.length > LARGE_LISTING_SIZE) {
        await this.loadLargeListing(task, records, isCurrent, batch);
        task.discard?.();
        continue;
      }
      const removed = new Map(this.entries);
      for (const record of records) {
        if (
          record.retained ||
          this.hasEntryOfKind(record.name, record.kind, record.stat, record.symlink)
        ) {
          removed.delete(record.name);
        }
      }
      const hasAdditions = records.length > this.entries.size - removed.size;
      if (!hasAdditions && !removed.size) continue;
      if (batch) {
        await nextRescanTurn();
        if (!isCurrent()) return;
        if (task.rescan) continue;
      }
      // Capture the current policy after the last yield. Retained models
      // also get their current index, so the view can recognize sorted runs.
      this.listingOrder = readSortingOptions();
      sortEntries(records, this.listingOrder);
      for (const [name, entry] of removed) {
        entry.destroy();
        this.entries.delete(name);
        this.expansionState.entries.delete(name);
      }

      const newEntries = [];
      for (let index = 0; index < records.length; index++) {
        if (!isCurrent()) return;
        const record = records[index];
        const existing = this.entries.get(record.name);
        if (existing) {
          existing.indexInParentDirectory = index;
        } else {
          const entry = this.createEntry(record, { prepared: true });
          if (!isCurrent()) {
            entry.destroy();
            return;
          }
          entry.indexInParentDirectory = index;
          this.entries.set(entry.name, entry);
          newEntries.push(entry);
        }
      }
      task.discard = null;
      if (isCurrent()) this.publishEntries(removed, newEntries, { batch });
    } while (task.rescan && isCurrent());
    // Release ownership before the async function fulfills. A refresh queued
    // by the final add event must start a fresh scan, not join an already
    // finished task whose promise still has completion microtasks pending.
    if (this.listingTask === task) this.listingTask = null;
  }

  // Public: Collapse this directory and stop watching it.
  collapse() {
    this.expansionState.isExpanded = false;
    this.expansionState = this.serializeExpansionState();
    this.unwatch();
    this.emitter.emit("did-collapse");
  }

  // Public: Expand this directory, load its children, and start watching it for
  // changes.
  expand() {
    if (this.destroyed) return Promise.resolve();
    if (this.expansionPromise) return this.expansionPromise;
    this.expansionState.isExpanded = true;
    const generation = this.expansionGeneration || 0;
    try {
      if (this.useSyncFS) this.reload();
    } catch (error) {
      return Promise.reject(error);
    }
    const loading = this.useSyncFS ? Promise.resolve() : this.reloadAsync();
    this.entriesLoadedPromise = loading;
    let cancel;
    const cancellation = new Promise((resolve) => {
      cancel = resolve;
    });
    this.cancelExpansion = cancel;
    const isCurrent = () =>
      !this.destroyed &&
      this.expansionState.isExpanded &&
      generation === (this.expansionGeneration || 0);
    const operation = loading.then(async () => {
      if (!isCurrent()) return;
      await this.watch();
      if (isCurrent()) this.emitter.emit("did-expand");
    });
    const promise = Promise.race([operation, cancellation]).finally(() => {
      if (this.expansionPromise === promise) {
        this.expansionPromise = null;
        this.cancelExpansion = null;
      }
    });
    this.expansionPromise = promise;
    return promise;
  }

  serializeExpansionState({ forStorage = false } = {}) {
    const expansionState = {
      isExpanded: this.expansionState.isExpanded,
      // A collapsed directory has no live entries, but its cached descendants
      // still describe what should reopen the next time it is expanded.
      entries: new Map(this.expansionState.entries),
    };
    for (let [name, entry] of this.entries) {
      if (entry.expansionState == null) continue;
      expansionState.entries.set(name, entry.serializeExpansionState());
    }
    return forStorage ? expansionStateForStorage(expansionState) : expansionState;
  }

  squashDirectoryNames(fullPath) {
    const squashedDirs = [this.name];
    let contents;
    while (true) {
      try {
        contents = fs.listSync(fullPath);
      } catch {
        break;
      }

      if (contents.length !== 1) break;
      const stat = fs.lstatSyncNoException(contents[0]);
      if (!stat || !stat.isDirectory()) break;
      this.targetStats = stat;
      const relativeDir = path.relative(fullPath, contents[0]);
      squashedDirs.push(relativeDir);
      fullPath = path.join(fullPath, relativeDir);
    }

    if (squashedDirs.length > 1) {
      this.squashedNames = [
        squashedDirs.slice(0, squashedDirs.length - 1).join(path.sep) + path.sep,
        squashedDirs[squashedDirs.length - 1],
      ];
    }

    return fullPath;
  }

  filePathIsChildOfDirectory(filePath) {
    let dirname = path.dirname(filePath);
    return this.path === dirname || this.realPath === dirname;
  }
};

function flattenStats(stat) {
  // Existing entries keep their model and stats; only new models need a copy.
  // Node 24 stores dates in prototype getters, so copy them explicitly.
  const result = Object.assign({}, stat);
  for (const key of ["atime", "birthtime", "ctime", "mtime"]) {
    const date = stat[key];
    result[key] = date && date.getTime();
  }
  return result;
}

function expansionStateForStorage(expansionState) {
  const entries = expansionState?.entries;
  let pairs;
  if (entries instanceof Map || Array.isArray(entries)) {
    pairs = entries;
  } else {
    pairs = Object.entries(entries ?? {});
  }

  return {
    isExpanded: expansionState?.isExpanded === true,
    entries: Array.from(pairs, ([name, state]) => [name, expansionStateForStorage(state)]),
  };
}

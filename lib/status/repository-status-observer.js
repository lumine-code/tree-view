const { Emitter } = require("lumine");
const { repoForPath } = require("../helpers");

const DEFAULT_BATCH_SIZE = 128;
const DEFAULT_TIME_SLICE_MS = 4;

function scheduleImmediate(callback) {
  const handle = setImmediate(callback);
  return () => clearImmediate(handle);
}

function monotonicNow() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function statusGeneration(repository) {
  try {
    if (repository.isDestroyed?.()) return;
    const snapshot = repository.getStatusSnapshot?.();
    if (snapshot?.initialized && snapshot.includesIgnored) return snapshot.generation;
  } catch {
    // A snapshot may be unavailable while a repository is being replaced.
  }
}

function ignoredPathsSignature(repository) {
  const snapshot = repository.getStatusSnapshot?.();
  if (!snapshot) return null;
  return `${Boolean(snapshot.initialized)}:${Boolean(snapshot.includesIgnored)}:${(
    snapshot.files ?? []
  )
    .filter((entry) => entry.ignored)
    .map((entry) => entry.path)
    .join("\0")}`;
}

function belowChangedDirectory(key, directories) {
  for (let current = key; ;) {
    if (directories.has(current)) return true;
    const separator = current.lastIndexOf("/");
    if (separator === -1) return false;
    current = current.slice(0, separator);
  }
}

// Share the getters across the loaded tree. The handle follows repository
// changes and moves, and dispose can still be passed directly as a callback.
class StatusSubscription {
  #registration;

  constructor(observer, registration) {
    this.#registration = registration;
    this.dispose = () => observer.disposeRegistration(registration);
  }

  get repository() {
    return this.#registration.repository;
  }

  get moveStatus() {
    return this.#registration.departure ?? this.#registration.arrival;
  }

  get moved() {
    return this.#registration.departure?.confirmed;
  }
}

// Directory/File instances exist only for the loaded portion of the tree. Keep
// those models behind one listener per repository, then spread cache reads and
// DOM notifications over event-loop turns instead of running them in the
// repository emitter's synchronous callback.
class RepositoryStatusObserver {
  constructor({
    getRepository = repoForPath,
    schedule = scheduleImmediate,
    now = monotonicNow,
    batchSize = DEFAULT_BATCH_SIZE,
    timeSliceMs = DEFAULT_TIME_SLICE_MS,
  } = {}) {
    this.getRepository = getRepository;
    this.schedule = schedule;
    this.now = now;
    this.batchSize = batchSize;
    this.timeSliceMs = timeSliceMs;

    this.registrations = new Set();
    this.repositoryStates = new Map();
    this.emitter = new Emitter();
    this.tasks = [];
    this.scheduledCancel = null;
    this.routingVersion = 0;
    this.routingTask = null;
    this.routingPending = false;
    this.destroyed = false;
  }

  observe(model, { directory = false, onSnapshot, onRepositoryChange = onSnapshot }) {
    if (this.destroyed) throw new Error("Cannot observe a destroyed repository status observer");

    const registration = {
      model,
      directory,
      key: null,
      onSnapshot,
      onRepositoryChange,
      repository: null,
      departure: null,
      arrival: null,
      version: 0,
      disposed: false,
    };
    this.registrations.add(registration);
    this.rebind(registration, this.getRepository(model.path));

    return new StatusSubscription(this, registration);
  }

  onDidChangeIgnoredPaths(callback) {
    return this.emitter.on("did-change-ignored-paths", ({ repository, models }) =>
      callback(repository, models),
    );
  }

  // File and Directory already read ignored status for their decorations.
  // Only trust an exact path with a fully applied, still current snapshot.
  knownIgnoreStatus(repository, fullPath, model) {
    const registration = model?.repositoryStatusRegistration;
    const move = registration?.moveStatus;
    if (move) return move.status === "ignored";
    if (this.routingPending || registration?.repository !== repository || model.path !== fullPath)
      return;
    const state = this.repositoryStates.get(repository);
    if (state?.generation == null || state.task || state.reset || state.pending.size) return;
    if (state.generation === statusGeneration(repository)) return model.status === "ignored";
  }

  rebind(registration, repository) {
    if (registration.repository === repository) return false;

    this.removeFromRepository(registration);
    if (registration.disposed || this.destroyed) return false;
    registration.repository = repository;
    registration.version++;
    if (repository == null) return true;

    let state = this.repositoryStates.get(repository);
    if (state == null) {
      state = {
        repository,
        registrations: new Set(),
        paths: new Map(),
        destinations: new Map(),
        pending: new Set(),
        reset: false,
        version: 0,
        task: null,
        subscription: null,
        ignoredSignature: null,
        legacyIgnoredPathsChanged: false,
      };
      this.repositoryStates.set(repository, state);
      if (repository.onDidChangeStatusPaths && repository.getStatusPathKey) {
        state.generation = statusGeneration(repository);
        state.subscription = repository.onDidChangeStatusPaths((change) => {
          this.repositorySnapshotChanged(state, change);
        });
      } else {
        state.ignoredSignature = ignoredPathsSignature(repository);
        state.subscription = repository.onDidChangeStatusSnapshot(() => {
          this.repositorySnapshotChanged(state);
        });
      }
    }
    state.registrations.add(registration);
    registration.key = repository.getStatusPathKey?.(registration.model.path) ?? null;
    if (registration.key != null) {
      let group = state.paths.get(registration.key);
      if (!group) state.paths.set(registration.key, (group = new Set()));
      group.add(registration);
      registration.arrival = state.destinations.get(registration.key);
    }
    return true;
  }

  removeFromRepository(registration) {
    const repository = registration.repository;
    if (repository == null) return;

    const state = this.repositoryStates.get(repository);
    state?.registrations.delete(registration);
    state?.pending.delete(registration);
    const group = state?.paths.get(registration.key);
    if (group?.delete(registration) && group.size === 0) state.paths.delete(registration.key);
    registration.key = null;
    registration.departure = null;
    registration.arrival = null;
    registration.repository = null;
    registration.version++;

    if (state?.registrations.size === 0) {
      // Disposal can synchronously mount a replacement for the same path.
      // That model must acquire its own listener before retiring this one.
      this.repositoryStates.delete(repository);
      if (state.task != null) state.task.entries = [];
      state.subscription?.dispose();
    }
  }

  disposeRegistration(registration) {
    if (registration.disposed) return;

    registration.disposed = true;
    registration.version++;
    this.registrations.delete(registration);
    this.removeFromRepository(registration);
  }

  // Git can publish the deletion before the directory drops the old row,
  // or the new row can appear before Git knows its path. Keep the source
  // decoration on those particular models and reserve it for new arrivals.
  beginMove(renames) {
    const moves = [];
    for (const { oldPath, newPath } of renames) {
      const repository = this.getRepository(oldPath);
      const state = this.repositoryStates.get(repository);
      if (!state || !repository.getStatusPathKey || this.getRepository(newPath) !== repository)
        continue;
      const from = repository.getStatusPathKey(oldPath);
      const to = repository.getStatusPathKey(newPath);
      if (from == null || to == null) continue;
      const sources = [...(state.paths.get(from) ?? [])].filter((source) => !source.departure);
      const previous = sources[0]?.model ?? state.destinations.get(from);
      if (!previous) continue;
      const { status, staged } = previous;
      const decoration = { status, staged, confirmed: false };
      for (const source of sources) source.departure = decoration;
      state.destinations.set(to, decoration);
      moves.push({ state, sources, oldPath, newPath, to, decoration });
    }
    return moves;
  }

  completeMove(moves, { renames = [], creates = [] } = {}) {
    // Only the worker knows which parts of a merge reached disk. Include
    // both worktrees for cross-repository moves and any retained copies.
    const confirmed = new Map();
    const refreshes = new Map();
    const includePath = (filePath) => {
      const repository = this.getRepository(filePath);
      if (repository && !refreshes.has(repository)) refreshes.set(repository, []);
    };
    for (const { oldPath, newPath } of renames) {
      confirmed.set(oldPath, newPath);
      includePath(oldPath);
      includePath(newPath);
    }
    for (const { path } of creates) includePath(path);

    for (const move of moves) {
      const { state, sources, oldPath, newPath, decoration } = move;
      decoration.confirmed = confirmed.get(oldPath) === newPath;
      if (!decoration.confirmed) {
        for (const source of sources) {
          if (source.departure !== decoration) continue;
          source.departure = null;
          this.refreshRegistration(source, decoration);
        }
      }
      const group = refreshes.get(state.repository);
      if (decoration.confirmed && group && this.repositoryStates.get(state.repository) === state) {
        group.push(move);
      } else {
        this.releaseDestination(move);
      }
    }
    for (const [repository, group] of refreshes) {
      if (group.length) {
        this.refreshMovedPaths(repository, group).catch((error) =>
          console.error("Unable to update moved tree entries", error),
        );
      } else {
        repository.scheduleStatusSnapshotRefresh();
      }
    }
  }

  async refreshMovedPaths(repository, moves) {
    // A refresh that was already running can predate the move. An unchanged
    // result (including a clean destination) need not emit a path event.
    try {
      await repository.refreshStatusSnapshot({ debounce: true });
    } catch (error) {
      repository.reportBackgroundSnapshotError(error);
    } finally {
      for (const move of moves) this.releaseDestination(move);
    }
  }

  releaseDestination({ state, to, decoration }) {
    if (state.destinations.get(to) === decoration) state.destinations.delete(to);
    if (this.repositoryStates.get(state.repository) !== state) return;
    for (const registration of state.paths.get(to) ?? []) {
      if (registration.arrival !== decoration) continue;
      registration.arrival = null;
      // A second move can already own this row as its source.
      if (!registration.departure) this.refreshRegistration(registration, decoration);
    }
  }

  refreshRegistration(registration, decoration) {
    const wasIgnored = decoration.status === "ignored";
    registration.onSnapshot(registration.repository, { ignoredPathsChanged: false });
    if (wasIgnored !== (registration.model.status === "ignored"))
      this.emitter.emit("did-change-ignored-paths", { repository: registration.repository });
  }

  repositorySnapshotChanged(state, change) {
    if (this.destroyed || this.repositoryStates.get(state.repository) !== state) return;

    let affected;
    if (change) {
      // A missed delta (including a failed callback) needs a full refresh.
      // Keep direct lookups active while notifying listeners synchronously.
      const reset =
        change.reset || (change.generation != null && change.generation !== state.generation + 1);
      state.generation = undefined;
      state.reset ||= reset;
      affected = reset;
      let visibilityChanged = reset;
      // Only a precise path notification can reuse a previous projection.
      // A loaded parent can filter a path owned by another repository, so
      // missing registrations must fall back to checking the full listing.
      let models =
        state.reset || !(change.ignoredFiles.length || change.ignoredDirectories.length)
          ? null
          : new Set();
      const invalidate = (key) => {
        const found = this.queuePath(state, key, undefined, models);
        if (!found) models = null;
        visibilityChanged ||= found;
      };
      if (!state.reset) {
        for (const key of change.files) {
          affected = this.queuePath(state, key, false) || affected;
          affected = this.queueAncestorDirectories(state, key) || affected;
        }
        for (const key of change.directories)
          affected = this.queuePath(state, key, true) || affected;
        for (const key of change.ignoredFiles) {
          invalidate(key);
          affected = this.queueAncestorDirectories(state, key) || affected;
        }
        if (change.ignoredDirectories.length > 0) {
          const roots = new Set(change.ignoredDirectories);
          for (const key of roots) {
            if (!state.paths.has(key)) models = null;
            affected = this.queueAncestorDirectories(state, key) || affected;
          }
          const [first] = change.ignoredDirectories;
          const prefix = first + "/";
          for (const key of state.paths.keys()) {
            const inside =
              roots.size === 1
                ? key === first || key.startsWith(prefix)
                : belowChangedDirectory(key, roots);
            if (inside) invalidate(key);
          }
        }
        affected ||= visibilityChanged;
      }
      // A loaded parent can filter a child owned by another repository.
      // This also covers a root whose model path is a squashed descendant.
      if (!visibilityChanged) {
        const hasLoadedParent = (key) => {
          const parent = key.slice(0, Math.max(0, key.lastIndexOf("/")));
          for (const registration of state.paths.get(parent) ?? []) {
            if (registration.directory) return true;
          }
          return false;
        };
        visibilityChanged =
          change.ignoredFiles.some(hasLoadedParent) ||
          change.ignoredDirectories.some(hasLoadedParent);
      }
      if (visibilityChanged) {
        this.emitter.emit("did-change-ignored-paths", { repository: state.repository, models });
      }
      state.generation = change.generation;
    } else {
      state.reset = true;
      affected = true;
      const signature = ignoredPathsSignature(state.repository);
      if (signature !== state.ignoredSignature) {
        state.ignoredSignature = signature;
        state.legacyIgnoredPathsChanged = true;
      }
    }
    if (!affected) return;
    state.version++;
    if (state.task == null) {
      state.task = {
        kind: "snapshot",
        state,
        entries: [],
        index: 0,
        runVersion: -1,
        routingVersion: -1,
        queued: false,
      };
      this.enqueue(state.task);
    }
  }

  queuePath(state, key, directoriesOnly, models) {
    let affected = false;
    for (const registration of state.paths.get(key) ?? []) {
      if (directoriesOnly === undefined || registration.directory === directoriesOnly) {
        state.pending.add(registration);
        models?.add(registration.model);
        affected = true;
      }
    }
    return affected;
  }

  queueAncestorDirectories(state, key) {
    // A file becoming ignored, conflicted or untracked can also change the
    // directory's unsaved-buffer overlay while its saved aggregate is stable.
    let affected = false;
    for (let parent = key; parent;) {
      const separator = parent.lastIndexOf("/");
      parent = separator === -1 ? "" : parent.slice(0, separator);
      affected = this.queuePath(state, parent, true) || affected;
    }
    return affected;
  }

  repositoriesChanged() {
    if (this.destroyed) return;

    this.routingVersion++;
    this.routingPending = true;
    if (this.routingTask == null) {
      this.routingTask = {
        kind: "routing",
        entries: [],
        index: 0,
        runVersion: -1,
        queued: false,
      };
      this.enqueue(this.routingTask, { priority: true });
    }
  }

  enqueue(task, { priority = false } = {}) {
    if (task.queued || this.destroyed) return;

    task.queued = true;
    if (priority) {
      this.tasks.unshift(task);
    } else {
      this.tasks.push(task);
    }
    this.scheduleNext();
  }

  scheduleNext() {
    if (this.scheduledCancel != null || this.tasks.length === 0 || this.destroyed) return;

    let calledSynchronously = true;
    const cancel = this.schedule(() => {
      calledSynchronously = false;
      this.scheduledCancel = null;
      this.runNextTask();
    });
    if (calledSynchronously)
      this.scheduledCancel = typeof cancel === "function" ? cancel : () => {};
  }

  runNextTask() {
    if (this.destroyed) return;

    const task = this.tasks.shift();
    if (task == null) return;
    task.queued = false;

    const hasMore =
      task.kind === "routing" ? this.runRoutingTask(task) : this.runSnapshotTask(task);
    if (hasMore) this.enqueue(task, { priority: task.kind === "routing" });
    this.scheduleNext();
  }

  runRoutingTask(task) {
    if (task.runVersion !== this.routingVersion) {
      task.entries = Array.from(this.registrations);
      task.index = 0;
      task.runVersion = this.routingVersion;
    }

    this.runBatch(task, (registration) => {
      if (registration.disposed || !this.registrations.has(registration)) return;
      const repository = this.getRepository(registration.model.path);
      if (this.rebind(registration, repository)) registration.onRepositoryChange(repository);
    });

    if (task.index < task.entries.length || task.runVersion !== this.routingVersion) return true;

    this.routingTask = null;
    this.routingPending = false;
    return false;
  }

  runSnapshotTask(task) {
    const { state } = task;
    if (this.repositoryStates.get(state.repository) !== state) {
      state.task = null;
      return false;
    }
    if (this.routingPending) return true;

    if (task.runVersion !== state.version || task.routingVersion !== this.routingVersion) {
      if (state.reset) {
        state.pending = new Set(state.registrations);
        state.reset = false;
      }
      task.entries = Array.from(state.pending, (registration) => ({
        registration,
        version: registration.version,
      }));
      task.index = 0;
      task.runVersion = state.version;
      task.routingVersion = this.routingVersion;
    }

    this.runBatch(task, ({ registration, version }) => {
      if (
        registration.disposed ||
        registration.version !== version ||
        registration.repository !== state.repository ||
        !state.registrations.has(registration)
      ) {
        return;
      }
      state.pending.delete(registration);
      registration.onSnapshot(state.repository, {
        ignoredPathsChanged: state.legacyIgnoredPathsChanged,
      });
    });

    if (
      task.index < task.entries.length ||
      task.runVersion !== state.version ||
      task.routingVersion !== this.routingVersion
    ) {
      return true;
    }

    state.task = null;
    state.reset = false;
    state.pending.clear();
    state.legacyIgnoredPathsChanged = false;
    return false;
  }

  runBatch(task, callback) {
    const startedAt = this.now();
    let processed = 0;
    while (task.index < task.entries.length && processed < this.batchSize) {
      callback(task.entries[task.index++]);
      processed++;
      if (this.now() - startedAt >= this.timeSliceMs) break;
    }
  }

  destroy() {
    if (this.destroyed) return;

    this.destroyed = true;
    this.scheduledCancel?.();
    this.scheduledCancel = null;
    this.tasks = [];
    for (const state of this.repositoryStates.values()) state.subscription?.dispose();
    this.repositoryStates.clear();
    this.emitter.dispose();
    for (const registration of this.registrations) {
      registration.disposed = true;
      registration.repository = null;
      registration.version++;
    }
    this.registrations.clear();
    this.routingTask = null;
    this.routingPending = false;
  }
}

const repositoryStatusObserver = new RepositoryStatusObserver();

module.exports = repositoryStatusObserver;
module.exports.RepositoryStatusObserver = RepositoryStatusObserver;

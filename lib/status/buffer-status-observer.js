const path = require("path");
const { CompositeDisposable, Disposable } = require("lumine");

function pathKey(filePath) {
  if (!filePath) return null;
  const normalized = path.resolve(filePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

// One subscription per project buffer, shared by every loaded tree entry.
// Notify only that file and its ancestors when its persistence state changes;
// typing must not scan or rebuild the entire tree.
class BufferStatusObserver {
  constructor() {
    this.listeners = new Map();
    this.buffers = new Map();
    this.modifiedPaths = new Map();
    this.modifiedDescendants = new Map();
  }

  observe(model, callback) {
    if (!this.subscription) {
      this.subscription = lumine.project.observeBuffers((buffer) => this.observeBuffer(buffer));
    }
    const key = pathKey(model.path);
    let listeners = this.listeners.get(key);
    if (!listeners) this.listeners.set(key, (listeners = new Set()));
    listeners.add(callback);
    return new Disposable(() => {
      listeners.delete(callback);
      if (!listeners.size) this.listeners.delete(key);
      if (!this.listeners.size) this.dispose();
    });
  }

  observeBuffer(buffer) {
    if (this.buffers.has(buffer)) return;
    const state = {
      key: null,
      path: null,
      subscriptions: new CompositeDisposable(),
      pendingSave: null,
    };
    this.buffers.set(buffer, state);
    const update = () => {
      if (this.buffers.get(buffer) === state) this.updateBuffer(buffer, state);
    };
    state.subscriptions.add(
      buffer.onDidChangeFileState((fileState) => {
        if (fileState === "unmodified") {
          // A successful save emits did-save immediately after this event.
          queueMicrotask(update);
        } else update();
      }),
      buffer.onDidSave(() => {
        if (this.buffers.get(buffer) !== state) return;
        const filePath = buffer.getPath();
        const repository = lumine.repositories.getForPath(filePath);
        if (!state.key || !repository?.refreshStatusSnapshot) return;
        const pending = { path: filePath };
        state.pendingSave = pending;
        const finish = () => {
          if (this.buffers.get(buffer) !== state || state.pendingSave !== pending) return;
          state.pendingSave = null;
          update();
        };
        repository.refreshStatusSnapshot().then(finish, finish);
      }),
      buffer.onDidChangePath(() => {
        state.pendingSave = null;
        update();
      }),
      buffer.onDidDestroy(() => {
        if (this.buffers.get(buffer) !== state) return;
        this.buffers.delete(buffer);
        state.subscriptions.dispose();
        this.updateBuffer(buffer, state, true);
      }),
    );
    update();
  }

  updateBuffer(buffer, state, destroyed = false) {
    const fileState = destroyed ? null : buffer.getFileState();
    const currentPath = destroyed ? null : buffer.getPath();
    const filePath =
      fileState === "modified" ||
      fileState === "conflicted" ||
      state.pendingSave?.path === currentPath
        ? (currentPath ?? null)
        : null;
    // Keep the exact spelling for repository queries after a case-only rename.
    if (filePath === state.path) return;
    const key = pathKey(filePath);
    const callbacks = new Set();
    const oldKey = state.key;
    if (oldKey && oldKey !== key) {
      const buffers = this.modifiedPaths.get(oldKey);
      buffers.delete(buffer);
      if (!buffers.size) this.modifiedPaths.delete(oldKey);
      this.updateAncestors(oldKey, buffers, callbacks);
    }
    state.key = key;
    state.path = filePath;
    if (key) {
      let buffers = this.modifiedPaths.get(key);
      if (!buffers) this.modifiedPaths.set(key, (buffers = new Map()));
      buffers.set(buffer, filePath);
      this.updateAncestors(key, buffers, callbacks);
    }
    for (const callback of callbacks) callback();
  }

  // Maintain the directory index during the same walk that collects affected
  // entries. Multiple buffers at one path share a single descendant record.
  updateAncestors(key, buffers, callbacks) {
    for (;;) {
      for (const callback of this.listeners.get(key) ?? []) callbacks.add(callback);
      const parent = path.dirname(key);
      if (parent === key) break;
      let descendants = this.modifiedDescendants.get(parent);
      if (buffers.size) {
        if (!descendants) this.modifiedDescendants.set(parent, (descendants = new Set()));
        descendants.add(buffers);
      } else if (descendants?.delete(buffers) && !descendants.size) {
        this.modifiedDescendants.delete(parent);
      }
      key = parent;
    }
  }

  isModified(filePath) {
    return this.modifiedPaths.has(pathKey(filePath));
  }

  hasModifiedDescendant(directoryPath, owner = lumine.repositories.getForPath(directoryPath)) {
    if (!owner) return false;
    const descendants = this.modifiedDescendants.get(pathKey(directoryPath));
    if (!descendants) return false;
    for (const buffers of descendants) {
      const filePath = buffers.values().next().value;
      const repository = lumine.repositories.getForPath(filePath);
      // A nested checkout belongs to itself, never to its containing project.
      if (repository !== owner) continue;
      const summary = lumine.repositories.getBufferStatusSummary(filePath, {
        repository,
        fileState: "modified",
      });
      if (summary?.bufferModified) return true;
    }
    return false;
  }

  dispose() {
    this.subscription?.dispose();
    this.subscription = null;
    for (const state of this.buffers.values()) state.subscriptions.dispose();
    this.buffers.clear();
    this.modifiedPaths.clear();
    this.modifiedDescendants.clear();
    this.listeners.clear();
  }
}

module.exports = new BufferStatusObserver();
module.exports.BufferStatusObserver = BufferStatusObserver;

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");

const { RepositoryStatusObserver } = require("../../lib/status/repository-status-observer");

function repositoryForTest(name) {
  const callbacks = new Set();
  return {
    name,
    subscriptionCount: 0,
    onDidChangeStatusSnapshot(callback) {
      this.subscriptionCount++;
      callbacks.add(callback);
      return new Disposable(() => callbacks.delete(callback));
    },
    notify() {
      for (const callback of Array.from(callbacks)) callback();
    },
    subscriberCount() {
      return callbacks.size;
    },
  };
}

function schedulerForTest() {
  const callbacks = [];
  return {
    callbacks,
    schedule(callback) {
      callbacks.push(callback);
      return () => {
        const index = callbacks.indexOf(callback);
        if (index !== -1) callbacks.splice(index, 1);
      };
    },
    runNext() {
      callbacks.shift()?.();
    },
    runAll() {
      while (callbacks.length > 0) callbacks.shift()();
    },
  };
}

describe("RepositoryStatusObserver", () => {
  it("bounds reset and rerouting reads and keeps changes arriving between slices", () => {
    const scheduler = schedulerForTest();
    let publish;
    const repository = {
      getStatusPathKey: (file) => file,
      onDidChangeStatusPaths(callback) {
        publish = (files, reset = false) =>
          callback({ files, reset, directories: [], ignoredFiles: [], ignoredDirectories: [] });
        return new Disposable();
      },
    };
    const observer = new RepositoryStatusObserver({
      getRepository: () => repository,
      schedule: (callback) => scheduler.schedule(callback),
      batchSize: 2,
      timeSliceMs: Infinity,
    });
    const updates = [];
    const add = (path, label = path) =>
      observer.observe({ path }, { onSnapshot: () => updates.push(label) });
    const handles = ["a", "b", "c", "d", "e"].map((key) => add(key));
    const state = observer.repositoryStates.get(repository);
    let reads = 0;
    for (const set of [state.registrations, observer.registrations]) {
      const values = set.values.bind(set);
      set.values = set[Symbol.iterator] = function* () {
        for (const registration of values()) {
          reads++;
          yield registration;
        }
      };
    }
    publish([], true);
    scheduler.runNext();
    assert.equal(reads, 2);
    assert.deepEqual(updates, ["a", "b"]);
    handles[2].dispose();
    const replacement = add("c", "new");
    const duplicate = add("d", "pinned");
    publish(["a", "d"]);
    scheduler.runAll();
    assert.deepEqual(updates, ["a", "b", "d", "e", "a", "pinned"]);
    duplicate.dispose();
    updates.length = 0;
    publish(["d", "c"]);
    scheduler.runAll();
    assert.deepEqual(updates, ["d", "new"]);
    reads = 0;
    observer.repositoriesChanged();
    scheduler.runNext();
    assert.equal(reads, 2);
    replacement.dispose();
    for (const handle of handles) handle.dispose();
    scheduler.runAll();
    assert.equal(observer.repositoryStates.size, 0);
    assert.equal(observer.registrations.size, 0);
    observer.destroy();
  });

  it("keeps a replacement subscribed when the last listener disposes reentrantly", () => {
    const scheduler = schedulerForTest();
    const listeners = [];
    const updated = [];
    let replacement;
    const repository = {
      getStatusPathKey: (file) => file,
      onDidChangeStatusPaths(callback) {
        listeners.push(callback);
        return new Disposable(() => {
          if (!replacement) replacement = observe("new");
        });
      },
    };
    const observer = new RepositoryStatusObserver({
      getRepository: () => repository,
      schedule: (callback) => scheduler.schedule(callback),
    });
    const observe = (name) =>
      observer.observe({ path: "a" }, { onSnapshot: () => updated.push(name) });
    const original = observe("old");
    const change = { files: ["a"], directories: [], ignoredFiles: [], ignoredDirectories: [] };
    listeners[0](change);
    const { dispose } = original;
    dispose();
    dispose();
    assert.equal(original.repository, null);
    assert.equal(replacement.repository, repository);
    assert.equal(listeners.length, 2);
    listeners[0](change);
    listeners[1](change);
    scheduler.runAll();
    assert.deepEqual(updated, ["new"]);
    replacement.dispose();
    listeners[1](change);
    scheduler.runAll();
    assert.deepEqual(updated, ["new"]);
    observer.destroy();
  });

  it("does not reattach a disposed model if its old owner retires during a reroute", () => {
    const scheduler = schedulerForTest();
    let handle;
    let repository = { onDidChangeStatusSnapshot: () => new Disposable(() => handle.dispose()) };
    const observer = new RepositoryStatusObserver({
      getRepository: () => repository,
      schedule: (callback) => scheduler.schedule(callback),
    });
    handle = observer.observe({ path: "a" }, { onSnapshot: () => assert.fail("stale update") });
    repository = repositoryForTest("new");
    observer.repositoriesChanged();
    scheduler.runAll();
    assert.equal(handle.repository, null);
    assert.equal(repository.subscriptionCount, 0);
    observer.destroy();
  });

  it("uses only fully applied ignore status for the current path, owner and generation", () => {
    const scheduler = schedulerForTest();
    let generation = 1;
    let fail = false;
    let notify;
    const repository = {
      getStatusSnapshot() {
        if (fail) throw new Error("unavailable");
        return { generation, initialized: true, includesIgnored: true };
      },
      getStatusPathKey: (file) => file,
      onDidChangeStatusPaths(callback) {
        notify = callback;
        return new Disposable();
      },
    };
    const observer = new RepositoryStatusObserver({
      getRepository: () => repository,
      schedule: (callback) => scheduler.schedule(callback),
      batchSize: 1,
    });
    const models = ["a", "b"].map((path) => {
      const model = { path, status: null };
      model.repositoryStatusRegistration = observer.observe(model, {
        onSnapshot: () => {
          model.status = generation === 2 ? "ignored" : null;
        },
      });
      return model;
    });
    const query = () => observer.knownIgnoreStatus(repository, "a", models[0]);
    const publish = (files) =>
      notify({ generation, files, directories: [], ignoredFiles: [], ignoredDirectories: [] });
    assert.equal(query(), false);
    assert.equal(observer.knownIgnoreStatus(repository, "alias", models[0]), undefined);
    assert.equal(observer.knownIgnoreStatus({}, "a", models[0]), undefined);
    fail = true;
    assert.equal(query(), undefined);
    fail = false;
    generation++;
    // The repository publishes the snapshot before the changed paths.
    assert.equal(query(), undefined);
    publish(["a", "b"]);
    scheduler.runNext();
    assert.equal(query(), undefined);
    scheduler.runAll();
    assert.equal(query(), true);
    // A missed change to a must be recovered even when only b is reported.
    generation += 2;
    publish(["b"]);
    assert.equal(query(), undefined);
    scheduler.runAll();
    assert.equal(query(), false);
    observer.repositoriesChanged();
    assert.equal(query(), undefined);
    scheduler.runAll();
    models[0].repositoryStatusRegistration.dispose();
    assert.equal(query(), undefined);
    observer.destroy();
  });

  it("shares one repository subscription and fans snapshots out in bounded batches", () => {
    const repository = repositoryForTest("main");
    const scheduler = schedulerForTest();
    const observer = new RepositoryStatusObserver({
      getRepository: (model) => model.repository,
      schedule: (callback) => scheduler.schedule(callback),
      batchSize: 2,
      timeSliceMs: Infinity,
    });
    const updates = [];
    const registrations = Array.from({ length: 5 }, (_, index) => {
      const model = { path: { repository }, index };
      return observer.observe(model, {
        onSnapshot: (currentRepository) => updates.push([index, currentRepository.name]),
      });
    });

    assert.equal(repository.subscriptionCount, 1);
    assert.equal(repository.subscriberCount(), 1);

    repository.notify();
    assert.deepEqual(updates, []);
    assert.equal(scheduler.callbacks.length, 1);

    scheduler.runNext();
    assert.deepEqual(updates, [
      [0, "main"],
      [1, "main"],
    ]);
    assert.equal(scheduler.callbacks.length, 1);

    scheduler.runNext();
    assert.deepEqual(updates, [
      [0, "main"],
      [1, "main"],
      [2, "main"],
      [3, "main"],
    ]);
    scheduler.runAll();
    assert.deepEqual(updates.at(-1), [4, "main"]);

    for (const registration of registrations) registration.dispose();
    assert.equal(repository.subscriberCount(), 0);
    observer.destroy();
  });

  it("cancels queued work when a model is destroyed or moves to another repository", () => {
    const firstRepository = repositoryForTest("first");
    const secondRepository = repositoryForTest("second");
    const scheduler = schedulerForTest();
    const model = { path: { repository: firstRepository } };
    const updates = [];
    const observer = new RepositoryStatusObserver({
      getRepository: (modelPath) => modelPath.repository,
      schedule: (callback) => scheduler.schedule(callback),
      batchSize: 1,
      timeSliceMs: Infinity,
    });
    const registration = observer.observe(model, {
      onSnapshot: (repository) => updates.push(`snapshot:${repository.name}`),
      onRepositoryChange: (repository) => updates.push(`route:${repository.name}`),
    });

    firstRepository.notify();
    model.path.repository = secondRepository;
    observer.repositoriesChanged();
    scheduler.runAll();

    assert.deepEqual(updates, ["route:second"]);
    assert.equal(firstRepository.subscriberCount(), 0);
    assert.equal(secondRepository.subscriberCount(), 1);

    secondRepository.notify();
    registration.dispose();
    scheduler.runAll();

    assert.deepEqual(updates, ["route:second"]);
    assert.equal(secondRepository.subscriberCount(), 0);
    observer.destroy();
  });

  it("targets changed entries and emits one visibility invalidation before status batches", (t) => {
    const repository = repositoryForTest("main");
    repository.getStatusPathKey = (filePath) => filePath;
    repository.onDidChangeStatusPaths = (callback) => {
      repository.notifyPaths = callback;
      return new Disposable(() => {});
    };
    const scheduler = schedulerForTest();
    const observer = new RepositoryStatusObserver({
      getRepository: () => repository,
      schedule: (callback) => scheduler.schedule(callback),
      batchSize: 1,
    });
    const updates = [];
    for (const [filePath, directory] of [
      ["src/a.js", false],
      ["src/b.js", false],
      ["src", true],
      ["build/deep/a.js", false],
      ["build/deep", true],
      ["build-tools/a.js", false],
    ]) {
      observer.observe({ path: filePath }, { directory, onSnapshot: () => updates.push(filePath) });
    }
    const visibility = t.mock.fn();
    observer.onDidChangeIgnoredPaths(visibility);

    repository.notifyPaths({
      files: ["src/a.js"],
      directories: [],
      ignoredFiles: [],
      ignoredDirectories: [],
    });
    scheduler.runNext();
    repository.notifyPaths({
      files: [],
      directories: [],
      ignoredFiles: [],
      ignoredDirectories: ["build"],
    });
    assert.equal(visibility.mock.callCount(), 1);
    scheduler.runAll();

    assert.deepEqual(updates, ["src/a.js", "src", "build/deep/a.js", "build/deep"]);
    assert.equal(visibility.mock.callCount(), 1);
    observer.destroy();
  });

  it("time-slices repository rerouting and ignores registrations destroyed between slices", () => {
    const repository = repositoryForTest("main");
    const scheduler = schedulerForTest();
    const routes = new Map();
    const observer = new RepositoryStatusObserver({
      getRepository: (modelPath) => routes.get(modelPath) ?? null,
      schedule: (callback) => scheduler.schedule(callback),
      batchSize: 2,
      timeSliceMs: Infinity,
    });
    const changed = [];
    const models = Array.from({ length: 5 }, (_, index) => ({ path: `path-${index}` }));
    const registrations = models.map((model, index) =>
      observer.observe(model, {
        onSnapshot: () => {},
        onRepositoryChange: (currentRepository) =>
          changed.push([index, currentRepository?.name ?? null]),
      }),
    );
    for (const model of models) routes.set(model.path, repository);

    observer.repositoriesChanged();
    scheduler.runNext();
    assert.deepEqual(changed, [
      [0, "main"],
      [1, "main"],
    ]);

    registrations[2].dispose();
    scheduler.runAll();
    assert.deepEqual(changed, [
      [0, "main"],
      [1, "main"],
      [3, "main"],
      [4, "main"],
    ]);
    assert.equal(repository.subscriberCount(), 1);

    for (const registration of registrations) registration.dispose();
    observer.destroy();
  });
});

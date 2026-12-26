const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const FileOperationEvents = require("../../lib/file-operation-events");

describe("tree-view.file-operations", () => {
  function stage(t) {
    return {
      commit: t.mock.fn(async () => true),
      dispose: t.mock.fn(),
    };
  }

  it("collects preparations before committing once in order", async (t) => {
    const events = new FileOperationEvents();
    const first = stage(t);
    const second = stage(t);
    const seen = [];
    first.commit.mock.mockImplementation(({ isCurrent }) => {
      assert.equal(isCurrent(), true);
      seen.push("first");
      return true;
    });
    second.commit.mock.mockImplementation(() => seen.push("second"));
    events.on("willRename", () => first);
    events.on("willRename", () => second);

    const preparation = await events.will("willRename", { files: [] });

    assert.deepEqual(seen, []);
    const committed = preparation.commit({ isCurrent: () => true });
    assert.equal(preparation.commit(), committed);
    assert.equal(await committed, true);
    assert.deepEqual(seen, ["first", "second"]);
    await preparation.dispose();
    await preparation.dispose();
    assert.equal(first.dispose.mock.callCount(), 1);
    assert.equal(second.dispose.mock.callCount(), 1);
  });

  it("disposes collected preparations when a later listener vetoes", async (t) => {
    const events = new FileOperationEvents();
    const preparation = stage(t);
    events.on("willRename", () => preparation);
    events.on("willRename", () => false);

    assert.equal(await events.will("willRename", { files: [] }), false);

    assert.equal(preparation.commit.mock.callCount(), 0);
    assert.equal(preparation.dispose.mock.callCount(), 1);
  });

  it("cancels an uncooperative pending listener and disposes its late preparation", async (t) => {
    const events = new FileOperationEvents();
    const controller = new AbortController();
    const preparation = stage(t);
    let resolve;
    events.on("willRename", () => new Promise((done) => (resolve = done)));
    const later = t.mock.fn();
    events.on("willRename", later);

    const pending = events.will("willRename", { files: [], signal: controller.signal });
    controller.abort();
    assert.equal(await pending, false);
    resolve(preparation);
    await conditionPromise(() => preparation.dispose.mock.callCount() === 1);

    assert.equal(later.mock.callCount(), 0);
    assert.equal(preparation.commit.mock.callCount(), 0);
  });

  it("passes a live guard into preparation commits and refuses stale work", async (t) => {
    const events = new FileOperationEvents();
    let finish;
    let current = true;
    const gate = new Promise((resolve) => (finish = resolve));
    const mutate = t.mock.fn();
    const preparation = stage(t);
    preparation.commit.mock.mockImplementation(async ({ isCurrent }) => {
      await gate;
      if (!isCurrent()) return false;
      mutate();
      return true;
    });
    events.on("willCreate", () => preparation);
    const collected = await events.will("willCreate", { paths: [] });

    const pending = collected.commit({ isCurrent: () => current });
    current = false;
    finish();

    assert.equal(await pending, false);
    assert.equal(mutate.mock.callCount(), 0);
    await collected.dispose();
  });

  it("awaits will listeners in order and lets one cancel", async () => {
    const events = new FileOperationEvents();
    const seen = [];
    events.on("willRename", async ({ files }) => {
      await Promise.resolve();
      seen.push(files[0].oldPath);
      return true;
    });
    events.on("willRename", () => {
      seen.push("cancel");
      return false;
    });
    events.on("willRename", () => seen.push("too late"));

    assert.equal(
      await events.will("willRename", { files: [{ oldPath: "before", newPath: "after" }] }),
      false,
    );
    assert.deepEqual(seen, ["before", "cancel"]);
  });

  it("exposes disposable registrations for all six events", async () => {
    const events = new FileOperationEvents();
    const service = events.service();
    const calls = [];
    const registration = service.onDidCreateFiles(({ paths }) => calls.push(paths));

    await events.did("didCreate", { paths: ["first"] });
    registration.dispose();
    await events.did("didCreate", { paths: ["second"] });

    assert.deepEqual(calls, [["first"]]);
    assert.deepEqual(Object.keys(service).sort(), [
      "onDidCreateFiles",
      "onDidDeleteFiles",
      "onDidRenameFiles",
      "onWillCreateFiles",
      "onWillDeleteFiles",
      "onWillRenameFiles",
      "supportsStagedPreparations",
    ]);
    assert.equal(service.supportsStagedPreparations(), true);
  });

  it("turns a rejected will listener into a controlled veto", async (t) => {
    const events = new FileOperationEvents();
    t.mock.method(console, "error", () => {});
    events.on("willDelete", () => Promise.reject(new Error("unavailable")));

    assert.equal(await events.will("willDelete", { paths: ["file"] }), false);
    assert.ok(console.error.mock.callCount() > 0);
  });

  it("invokes every did listener synchronously and logs synchronous and asynchronous failures", async (t) => {
    const events = new FileOperationEvents();
    const seen = [];
    const synchronous = new Error("synchronous listener failure");
    const asynchronous = new Error("asynchronous listener failure");
    t.mock.method(console, "error", () => {});
    events.on("didRename", () => {
      seen.push("first");
      throw synchronous;
    });
    events.on("didRename", () => {
      seen.push("second");
      return Promise.reject(asynchronous);
    });
    events.on("didRename", ({ files }) => seen.push(files[0].newPath));

    const notification = events.did("didRename", {
      files: [{ oldPath: "before", newPath: "after" }],
    });

    assert.deepEqual(seen, ["first", "second", "after"]);
    await assert.doesNotReject(notification);
    assert.ok(
      console.error.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "tree-view file operation listener failed",
          synchronous,
        ]),
      ),
    );
    assert.ok(
      console.error.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "tree-view file operation listener failed",
          asynchronous,
        ]),
      ),
    );
  });
});

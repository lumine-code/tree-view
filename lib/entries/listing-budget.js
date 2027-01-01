// All readers and model builders in this renderer share the same turn.
// Giving every root (and every stat worker) its own deadline would still
// let a large group of ready promises monopolize a frame.
const SLICE_MS = 4;
const INTERACTIVE_MS = 2;
const WAIT_LIMIT_MS = 32;
let deadline;
let pending;

function inputWindow() {
  const doc =
    globalThis.lumine?.workspace?.getFocusedWindow?.()?.getDocument() ?? globalThis.document;
  return doc?.body?.hasAttribute("data-lumine-input-active") ? doc.defaultView : null;
}

function nextTurn(done) {
  const scheduler = inputWindow()?.scheduler;
  if (!scheduler?.postTask) {
    setImmediate(done);
    return;
  }
  // Give input and paint priority while a document is active. A continuous
  // drag or a closing window can starve a background task, so bound the wait.
  let timer = setTimeout(resume, WAIT_LIMIT_MS);
  function resume() {
    if (timer == null) return;
    clearTimeout(timer);
    timer = null;
    done();
  }
  try {
    scheduler.postTask(resume, { priority: "background" }).catch(() => setImmediate(resume));
  } catch {
    setImmediate(resume);
  }
}

function pauseIfNeeded() {
  if (pending) return pending;
  const now = performance.now();
  deadline ??= now + (inputWindow() ? INTERACTIVE_MS : SLICE_MS);
  if (now < deadline) return null;
  pending = new Promise((resolve) => {
    nextTurn(() => {
      pending = null;
      deadline = performance.now() + (inputWindow() ? INTERACTIVE_MS : SLICE_MS);
      resolve();
    });
  });
  return pending;
}

module.exports = { pauseIfNeeded, hasPendingWork: () => pending != null, LARGE_LISTING_SIZE: 512 };

// All readers and model builders in this renderer share the same turn.
// Giving every root (and every stat worker) its own deadline would still
// let a large group of ready promises monopolize a frame.
const SLICE_MS = 4;
let deadline;
let pending;

function pauseIfNeeded() {
  if (pending) return pending;
  const now = performance.now();
  deadline ??= now + SLICE_MS;
  if (now < deadline) return null;
  pending = new Promise((resolve) => {
    setImmediate(() => {
      pending = null;
      deadline = performance.now() + SLICE_MS;
      resolve();
    });
  });
  return pending;
}

module.exports = { pauseIfNeeded, hasPendingWork: () => pending != null, LARGE_LISTING_SIZE: 512 };

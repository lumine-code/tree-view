const { it } = require("node:test");
const assert = require("node:assert/strict");
const budget = require("../../lib/entries/listing-budget");

function interactiveClock(t, scheduler) {
  const body = document.createElement("body");
  body.setAttribute("data-lumine-input-active", "");
  const focused = { getDocument: () => ({ body, defaultView: { scheduler } }) };
  const focus = t.mock.method(lumine.workspace, "getFocusedWindow", () => focused);
  let time = performance.now() + 100;
  const clock = t.mock.method(performance, "now", () => time);
  return {
    advance(ms) {
      time += ms;
    },
    restore() {
      clock.mock.restore();
      focus.mock.restore();
    },
  };
}

for (const method of ["throws", "rejects"]) {
  it(`keeps yielding if the scheduler in a closing window ${method}`, async (t) => {
    let attempts = 0;
    const scheduler = {
      postTask() {
        attempts++;
        const error = new Error("Window closed");
        if (method === "throws") throw error;
        return Promise.reject(error);
      },
    };
    const clock = interactiveClock(t, scheduler);
    await budget.pauseIfNeeded();
    attempts = 0;
    clock.advance(10);
    const first = budget.pauseIfNeeded();
    assert.ok(first && first === budget.pauseIfNeeded());
    assert.equal(attempts, 1);
    await first;
    assert.equal(budget.hasPendingWork(), false);
    clock.advance(3);
    const second = budget.pauseIfNeeded();
    assert.ok(second && second !== first);
    assert.equal(attempts, 2);
    clock.restore();
    await second;
  });
}

it("shares an interactive slice and ignores a late task from the previous yield", async (t) => {
  const jobs = [];
  const scheduler = {
    postTask(callback, options) {
      jobs.push({ callback, options });
      return Promise.resolve();
    },
  };
  const clock = interactiveClock(t, scheduler);
  try {
    budget.pauseIfNeeded();
    clock.advance(10);
    const first = budget.pauseIfNeeded();
    assert.ok(first && first === budget.pauseIfNeeded());
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].options.priority, "background");
    // Let the real fallback timer deliver the first slice.
    await first;
    assert.equal(budget.hasPendingWork(), false);
    assert.equal(budget.pauseIfNeeded(), null);
    clock.advance(3);
    const second = budget.pauseIfNeeded();
    assert.ok(second && second !== first);
    assert.equal(jobs.length, 2);
    jobs[0].callback();
    assert.ok(second === budget.pauseIfNeeded(), "late task released the next group of readers");
    clock.restore();
    jobs[1].callback();
    await second;
    assert.equal(budget.hasPendingWork(), false);
  } finally {
    for (const job of jobs) job.callback();
  }
});

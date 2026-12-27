const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");
const Dialog = require("../../lib/dialogs/dialog");

describe("Tree dialog path budget", () => {
  let dialog;
  beforeEach(() => {
    dialog = new Dialog({ initialPath: "file.txt", select: true });
  });
  afterEach(() => dialog.close());
  it("rejects giant path confirmation and name selection without reading or discarding the draft", async (t) => {
    let source = TextBuffer.createTextSnapshot("x".repeat(32768));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    dialog.miniEditor.getBuffer().setText(source);
    const originalGetText = dialog.miniEditor.getText;
    const read = t.mock.method(dialog.miniEditor, "getText", () => {
      throw new Error("must not read giant path");
    });
    dialog.onConfirm = t.mock.fn();
    dialog.selectName();
    assert.equal(await dialog.confirm(), false);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(dialog.onConfirm.mock.callCount(), 0);
    assert.equal(dialog.miniEditor.getBuffer().getTextSnapshot().equals(source), true);
    read.mock.mockImplementation(originalGetText);
    dialog.miniEditor.setText("small.txt");
    await dialog.confirm();
    assert.ok(dialog.onConfirm.mock.callCount() > 0);
  });
  it("checks pending preparation freshness by revision without another string read", async (t) => {
    let finish;
    dialog.miniEditor.setText("small.txt");
    dialog.onConfirm = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = dialog.confirm();
    const originalGetText = dialog.miniEditor.getText;
    const read = t.mock.method(dialog.miniEditor, "getText", () => {
      throw new Error("freshness must use revision");
    });
    assert.equal(dialog.preparationIsCurrent(dialog.confirmController.signal), true);
    read.mock.mockImplementation(originalGetText);
    dialog.miniEditor.getBuffer().append("x");
    read.mock.resetCalls();
    read.mock.mockImplementation(() => {
      throw new Error("freshness must use revision");
    });
    assert.equal(dialog.preparationIsCurrent(dialog.confirmController.signal), false);
    assert.equal(read.mock.callCount(), 0);
    finish();
    await pending;
  });
});

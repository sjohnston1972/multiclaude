import assert from "node:assert/strict";
import { trackTerminalBell } from "../server/terminalBell.js";

const bell = trackTerminalBell();
assert.equal(bell("\x1b"), false);
assert.equal(bell("]0;title"), false);
assert.equal(bell("\x07"), false);
assert.equal(bell("\x07"), true);
assert.equal(bell("\x1b]0;title\x1b"), false);
assert.equal(bell("\\\x07"), true);
assert.equal(bell("\x1b]0;title\x07\x07"), true);
assert.equal(bell("\x9d0;title\x9c"), false);
console.log("PASS: standalone bells and split OSC sequences");

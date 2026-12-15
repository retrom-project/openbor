import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
const contexts = [];
const Module = {canvas: {getContext(kind, attributes) {contexts.push([kind, attributes]); return {};}}};
runInNewContext(await readFile(new URL('../../engine/web/host-pre.js', import.meta.url), 'utf8'), {Module});
Module.canvas.getContext('webgl', {alpha: false, preserveDrawingBuffer: false});
assert.equal(contexts[0][1].preserveDrawingBuffer, true);
assert.equal(contexts[0][1].alpha, false);
Module.canvas.getContext('2d', {alpha: true});
assert.deepEqual(contexts[1], ['2d', {alpha: true}]);
await Module.retromSetPaused(true);
assert.equal(Module.retromPaused, true);
const calls = [];
Module.SDL2 = {audioContext: {suspend: async () => calls.push('suspend'), resume: async () => calls.push('resume')}};
await Module.retromSetPaused(false);
await Module.retromSetPaused(true);
assert.deepEqual(calls, ['resume', 'suspend']);
let woke = false;
Module.retromWake = () => {woke = true;};
Module.retromKeys = [4];
Module.retromStop();
assert.equal(woke, true);
assert.equal(Module.retromStopped, true);
assert.equal(Module.retromKeys.length, 0);
let closed = false;
Module.SDL2.audioContext.close = async () => {closed = true;};
await Module.retromDispose();
assert.equal(closed, true);
assert.equal(Module.retromContentIOAsyncify(), undefined);
await Module.retromWhenAsyncifyDone();

const source = await readFile(new URL('../../engine/web/host-pre.js', import.meta.url), 'utf8');
let callerPreInitRan = false;
const memory = {buffer: new ArrayBuffer(256)};
const State = {Normal: 0, Unwinding: 1, Rewinding: 2, Disabled: 3};
let pendingDone = null;
const ctx = {
  Module: {preInit: () => {callerPreInitRan = true;}},
  wasmMemory: memory,
  HEAP8: new Int8Array(memory.buffer),
  HEAPU32: new Uint32Array(memory.buffer),
  updateMemoryViews() {
    ctx.HEAP8 = new Int8Array(ctx.wasmMemory.buffer);
    ctx.HEAPU32 = new Uint32Array(ctx.wasmMemory.buffer);
  },
  Asyncify: {
    State,
    state: State.Normal,
    currData: null,
    whenDone() {return new Promise(resolve => {pendingDone = resolve;});},
  },
  doReadv: () => {throw new Error('original doReadv should be replaced');},
  FS: {read: null},
};
runInNewContext(source, ctx);
assert.equal(ctx.Module.retromContentIOAsyncify(), ctx.Asyncify);
await ctx.Module.retromWhenAsyncifyDone();
ctx.Asyncify.currData = 1234;
let doneResolved = false;
const donePromise = ctx.Module.retromWhenAsyncifyDone().then(() => {doneResolved = true;});
await Promise.resolve();
assert.equal(doneResolved, false);
pendingDone();
await donePromise;
assert.equal(doneResolved, true);
ctx.Asyncify.currData = null;

for (const fn of ctx.Module.preInit) fn();
assert.equal(callerPreInitRan, true);

// Test 1: iov[0] sync (4 B), iov[1] unwinds with stale handleSleep return value corrupting stream.position,
// then rewinds cleanly after memory growth (detached old buffer -> updateMemoryViews refreshes HEAP8/HEAPU32).
ctx.HEAPU32[0] = 64; ctx.HEAPU32[1] = 4;
ctx.HEAPU32[2] = 80; ctx.HEAPU32[3] = 8;
const stream = {position: 100};
const seenCalls = [];
ctx.FS.read = (s, buf, ptr, len, off) => {
  seenCalls.push({ptr, len, off, pos: s.position, liveBuf: buf.buffer === ctx.wasmMemory.buffer});
  if (seenCalls.length === 1) {
    s.position += 4;
    return 4;
  }
  if (seenCalls.length === 2) {
    // Simulate Asyncify unwinding with stale previous handleSleepReturnValue (99) corrupting stream.position.
    ctx.Asyncify.state = State.Unwinding;
    s.position += 99;
    return 99;
  }
  // Rewind consumes saved return value (8) and returns to Normal.
  ctx.Asyncify.state = State.Normal;
  s.position += 8;
  return 8;
};
assert.equal(ctx.doReadv(stream, 0, 2), 0);
assert.equal(stream.position, 104);
// Simulate wasmMemory.grow() detaching old buffer before rewind.
const grown = new ArrayBuffer(512);
new Uint8Array(grown).set(new Uint8Array(memory.buffer));
ctx.wasmMemory.buffer = grown;
ctx.Asyncify.state = State.Rewinding;
assert.equal(ctx.doReadv(stream, 0, 2), 12);
assert.equal(stream.position, 112);
assert.equal(seenCalls.length, 3);
assert.equal(seenCalls[2].ptr, 80);
assert.equal(seenCalls[2].len, 8);
assert.equal(seenCalls[2].pos, 104);
assert.equal(seenCalls[2].liveBuf, true);

// Test 2: Back-to-back async suspensions on both iov[0] and iov[1] with explicit offset.
const stream2 = {position: 500};
const seen2 = [];
ctx.FS.read = (s, _buf, ptr, len, off) => {
  seen2.push({ptr, len, off});
  if (seen2.length === 1 || seen2.length === 3) {
    ctx.Asyncify.state = State.Unwinding;
    return 77;
  }
  ctx.Asyncify.state = State.Normal;
  return len;
};
assert.equal(ctx.doReadv(stream2, 0, 2, 1000), 0);
assert.equal(stream2.position, 500);
ctx.Asyncify.state = State.Rewinding;
assert.equal(ctx.doReadv(stream2, 0, 2, 1000), 0);
assert.equal(stream2.position, 500);
ctx.Asyncify.state = State.Rewinding;
assert.equal(ctx.doReadv(stream2, 0, 2, 1000), 12);
assert.equal(stream2.position, 500);
assert.deepEqual(seen2, [
  {ptr: 64, len: 4, off: 1000},
  {ptr: 64, len: 4, off: 1000},
  {ptr: 80, len: 8, off: 1004},
  {ptr: 80, len: 8, off: 1004},
]);

// Test 3: Negative error on rewind restores stream.position and returns -1.
const stream3 = {position: 200};
let errCall = 0;
ctx.FS.read = (s) => {
  errCall++;
  if (errCall === 1) {ctx.Asyncify.state = State.Unwinding; s.position += 10; return 10;}
  ctx.Asyncify.state = State.Normal;
  s.position -= 1;
  return -1;
};
assert.equal(ctx.doReadv(stream3, 0, 1), 0);
assert.equal(stream3.position, 200);
ctx.Asyncify.state = State.Rewinding;
assert.equal(ctx.doReadv(stream3, 0, 1), -1);
assert.equal(stream3.position, 200);

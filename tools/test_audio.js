// Listen (src/audio.js): the packet parser and the sharing of one capture. No phone needed.
//   node tools/test_audio.js
'use strict';
const assert = require('assert');
const { listen, wantsAudio, parser, MAX_QUEUED } = require('../src/audio');

const rec = (flags, body) => {
  const h = Buffer.alloc(12); h[0] = flags; h.writeUInt32BE(body.length, 8);
  return Buffer.concat([h, Buffer.from(body)]);
};
const wire = Buffer.concat([Buffer.from([0]), Buffer.from('opus'), rec(0x40, 'OpusHead'), rec(0x20, 'one'), rec(0, 'two')]);

for (const step of [1, 7, wire.length]) {          // however TCP cuts it
  let started = 0; const got = [];
  const feed = parser(() => started++, (p) => got.push(String(p)));
  for (let i = 0; i < wire.length; i += step) feed(wire.subarray(i, i + step));
  assert.strictEqual(started, 1);
  assert.deepStrictEqual(got, ['one', 'two']);      // the codec config is not sent on
}
assert.throws(() => parser(() => {}, () => {})(Buffer.from([0, 0, 0, 0, 0])), /Android 11/);
assert.throws(() => parser(() => {}, () => {})(Buffer.from([0, 0, 0, 0, 1])), /encoder/);

assert(wantsAudio('action=audio'));
assert(!wantsAudio('action=proxy-adb&udid=x') && !wantsAudio(undefined));

class Sock {
  constructor(state) { this.readyState = state; this.bufferedAmount = 0; this.sent = []; this.on = {}; }
  addEventListener(n, f) { (this.on[n] = this.on[n] || []).push(f); }
  fire(n) { (this.on[n] || []).forEach((f) => f()); }
  send(d) { this.sent.push(String(d)); }
  close() { if (this.readyState !== 3) { this.readyState = 3; this.fire('close'); } }
}
let starts = 0, stops = 0, cb = null;
const fake = (adb, serial, cbs) => { starts++; cb = cbs; return { stop() { stops++; cbs.onEnd(''); } }; };
const core = { adbPath: 'adb', emit() {} };

const a = new Sock(0), b = new Sock(1);
listen(core, 'S1', a, fake);
assert.strictEqual(starts, 0);                      // nothing on the phone before the tunnel is open
a.readyState = 1; a.fire('open');
cb.onStart(); cb.onPacket('p1');
listen(core, 'S1', b, fake);
assert.strictEqual(starts, 1);                      // the second listener shares the capture
a.bufferedAmount = MAX_QUEUED;                      // a slow line loses sound, the other one does not
cb.onPacket('p2');
assert.deepStrictEqual(a.sent, ['{"ok":true}', 'p1']);
assert.deepStrictEqual(b.sent, ['{"ok":true}', 'p2']);
a.close(); assert.strictEqual(stops, 0);
b.close(); assert.strictEqual(stops, 1);            // the last one out gives the speaker back
assert.strictEqual(core._listening.size, 0);

const d = new Sock(1);
listen(core, 'S1', d, fake);
assert.strictEqual(starts, 2);
cb.onEnd('the sound stopped');                      // unplugged: the browser is told and closed
assert.strictEqual(d.sent.pop(), '{"error":"the sound stopped"}');
assert.strictEqual(d.readyState, 3);
console.log('test_audio: ALL PASSED');

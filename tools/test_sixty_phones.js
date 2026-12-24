// v0.5.27: 60 phones on one computer. No phone needed.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AgentCore } = require('../src/core.js');

(async () => {
  assert.match(fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8'), /maxDevices: 60,/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd60-'));
  const core = new AgentCore({ backend: 'http://x', tokenFile: path.join(dir, 'agent.json'), maxDevices: 60 });
  core.startWsScrcpy = () => {};
  core.connectHome = () => {};
  core._deviceInfo = () => ({ name: 'P' });
  core.pair = async () => ({ device_token: 't' });
  core._deviceCache = Array.from({ length: 61 }, (_, i) => ({ serial: `SER${100 + i}`, state: 'ready' }));
  for (let i = 0; i < 60; i++) await core.addPhone('1');
  assert.strictEqual(core.status().pairedCount, 60);
  await assert.rejects(core.addPhone('1'), /60-phone limit/);
  fs.rmSync(dir, { recursive: true });

  // 60 phones at once: never more than 8 running, all of them finish, a failure frees its place
  let now = 0, peak = 0;
  const r = await Promise.allSettled(Array.from({ length: 60 }, (_, i) => core._inTurn(async () => {
    peak = Math.max(peak, ++now);
    await new Promise((f) => setTimeout(f, 5));
    now--;
    if (i % 7 === 0) throw new Error('no answer');
    return i;
  })));
  assert.strictEqual(peak, 8);
  assert.strictEqual(r.filter((x) => x.status === 'fulfilled').length, 51);
  assert.strictEqual(core._turns.running, 0);

  // a line about one phone goes to that phone; general lines and lines about a gone phone go to all
  const sent = [];
  for (const s of ['AAA1', 'BBB2', 'CCC3']) core.devices[s] = { ws: { readyState: s === 'CCC3' ? 3 : 1, send: () => sent.push(s) } };
  const to = (line) => { sent.length = 0; core.forwardLog(line); return sent.join(); };
  assert.strictEqual(to('AAA1: hello'), 'AAA1');
  assert.strictEqual(to('general'), 'AAA1,BBB2');
  assert.strictEqual(to('CCC3: dropping'), 'AAA1,BBB2');
  console.log('all checks passed');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });

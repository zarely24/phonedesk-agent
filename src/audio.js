// "Listen" on the website (v0.5.29): a phone's sound goes to the browser and NOT to its own speaker.
//
// The bundled scrcpy 5.0.1 server runs with video and control off and audio_source=output. Android then
// routes the whole sound output to us and keeps the speaker silent until we stop (Android 11+). The
// microphone is never used. Wire format, read in DesktopConnection.java / Streamer.java at v5.0.1:
//   [1 dummy byte][u32 codec id; 0 = the phone cannot, 1 = config error]
//   then packets: u64 ptsAndFlags (bit 62 = codec config) | u32 size | payload
// To the browser: text {"ok":true} or {"error":"..."}, then one Opus packet per binary message.
//
// Android allows ONE such capture per phone, so every listener of a phone shares it.
'use strict';
const net = require('net');
const { spawn, execFile } = require('child_process');
const { bundledJar, SERVER_VERSION } = require('./scrcpy-capture');

// Its own path: the scrcpy server deletes its jar when it starts, which must not hit the WebRTC one.
const REMOTE_JAR = '/data/local/tmp/scrcpy-server-pd5-audio.jar';
const OPUS = 0x6f707573;
const BIT_RATE = 64000;       // the farm's upload line is the scarce thing; plenty for phone sound
const MAX_QUEUED = 16000;     // bytes waiting on a slow line (~2 s): drop sound rather than fall behind
const CONNECT_TRIES = 40;     // x 250 ms

/** Incremental parser of the audio socket. Returns feed(chunk); throws when there is no sound to come. */
function parser(onStart, onPacket) {
  let buf = Buffer.alloc(0), started = false;
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (!started) {
      if (buf.length < 5) return;
      const id = buf.readUInt32BE(1);
      if (id === 0) throw new Error('this phone cannot share its sound (it needs Android 11 or newer)');
      if (id !== OPUS) throw new Error('the phone could not start its sound encoder');
      buf = buf.subarray(5); started = true; onStart();
    }
    while (buf.length >= 12) {
      const len = buf.readUInt32BE(8);
      if (buf.length < 12 + len) break;
      if (!(buf[0] & 0x40)) onPacket(Buffer.from(buf.subarray(12, 12 + len)));   // skip the codec config
      buf = buf.subarray(12 + len);
    }
  };
}

function capture(adbPath, serial, { onStart, onPacket, onEnd, log }) {
  const scid = Math.floor(Math.random() * 0x7fffffff).toString(16).padStart(8, '0');
  let proc = null, sock = null, port = 0, closed = false, timer = null;
  const adb = (args, cb) => execFile(adbPath, ['-s', serial, ...args], { timeout: 20000 }, cb);
  const stop = (why) => {
    if (closed) return;
    closed = true; clearTimeout(timer);
    if (sock) sock.destroy();             // the server ends on its next write, and the speaker is back
    if (proc) { try { proc.kill(); } catch {} }
    if (port) adb(['forward', '--remove', 'tcp:' + port], () => {});
    onEnd(why || '');
  };
  const connect = (tries) => {
    if (closed) return;
    let got = false;
    const feed = parser(onStart, onPacket);
    // adb accepts before the server listens and then hangs up: no byte yet = try again
    const s = sock = net.connect(port, '127.0.0.1');
    s.on('data', (d) => { got = true; try { feed(d); } catch (e) { stop(e.message); } });
    s.on('error', () => {});
    s.on('close', () => {
      if (closed) return;
      if (got || tries <= 1) return stop(got ? 'the sound stopped' : 'the phone did not answer');
      timer = setTimeout(() => connect(tries - 1), 250);
    });
  };
  adb(['push', bundledJar(), REMOTE_JAR], (e1) => {
    if (closed) return;
    if (e1) return stop('could not copy the sound helper to the phone');
    proc = spawn(adbPath, ['-s', serial, 'shell', 'CLASSPATH=' + REMOTE_JAR, 'app_process', '/',
      'com.genymobile.scrcpy.Server', SERVER_VERSION, 'scid=' + scid, 'log_level=warn', 'tunnel_forward=true',
      'video=false', 'control=false', 'audio=true', 'audio_source=output', 'audio_codec=opus',
      'audio_bit_rate=' + BIT_RATE, 'send_device_meta=false', 'power_on=false']);
    proc.stdout.on('data', (d) => log(String(d).trim().slice(0, 200)));
    proc.stderr.on('data', (d) => log(String(d).trim().slice(0, 200)));
    proc.on('error', () => stop('could not start the sound helper'));
    proc.on('exit', () => stop('the sound helper on the phone stopped'));
    adb(['forward', 'tcp:0', 'localabstract:scrcpy_' + scid], (e2, out) => {
      port = parseInt(out, 10) || 0;
      if (closed) { if (port) adb(['forward', '--remove', 'tcp:' + port], () => {}); return; }
      if (e2 || !port) return stop('could not connect to the phone');
      connect(CONNECT_TRIES);
    });
  });
  return { stop };
}

const wantsAudio = (query) => new URLSearchParams(query || '').get('action') === 'audio';

/** Add one listener (its open or opening tunnel socket) to a phone; the last one to leave stops it. */
function listen(core, serial, tunnel, start = capture) {
  const all = core._listening = core._listening || new Map();
  const send = (data) => { try { tunnel.send(data); } catch {} };
  const join = () => {
    if (tunnel.readyState !== 1) return;
    let c = all.get(serial);
    if (!c) {
      c = { sinks: new Set(), started: false };
      all.set(serial, c);
      const log = (m) => core.emit('log', `[listen] ${serial}: ${m}`);
      c.cap = start(core.adbPath, serial, {
        log,
        onStart: () => { c.started = true; log('on'); for (const s of c.sinks) s.send('{"ok":true}'); },
        onPacket: (p) => { for (const s of c.sinks) if (s.tunnel.bufferedAmount < MAX_QUEUED) s.send(p); },
        onEnd: (why) => {
          if (all.get(serial) === c) all.delete(serial);
          log('off' + (why ? ': ' + why : ''));
          for (const s of c.sinks) { s.send(JSON.stringify({ error: why })); try { s.tunnel.close(); } catch {} }
        },
      });
    }
    const sink = { tunnel, send };
    c.sinks.add(sink);
    if (c.started) send('{"ok":true}');
    const leave = () => { if (c.sinks.delete(sink) && !c.sinks.size) c.cap.stop(); };
    tunnel.addEventListener('close', leave); tunnel.addEventListener('error', leave);
  };
  if (tunnel.readyState === 1) join(); else tunnel.addEventListener('open', join);
}

module.exports = { listen, wantsAudio, parser, MAX_QUEUED };

'use strict';
/*
 * AgentCore - the engine. Manages UP TO N phones on one computer:
 *   detect phones (adb) -> ONE shared ws-scrcpy -> pair each (one code per phone)
 *   -> a phone-home socket + token PER phone -> tunnel streams.
 * Auto-reconnects paired phones that are plugged in; drops ones that get unplugged.
 * Emits: 'status' ({serial, state}), 'log'.
 */
const { EventEmitter } = require('events');
const { execFile, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const instagram = require('./instagram');   // Instagram account-status classifier (pure/testable)
const audio = require('./audio');   // v0.5.29: Listen (phone sound to the browser, speaker silent)
const congestion = require('./congestion'); // v0.5.8: per-tunnel queue watchdog (drop stale video, force a keyframe)
const igpost = require('./igpost');         // v0.5.9: post a reel / read the username on the phone itself (pure, data-driven steps)
const igstats = require('./igstats');       // v0.5.12: followers / dashboard views / reel plays in the same whoami visit (pure)
const pngscan = require('./pngscan');       // v0.5.18: Instagram's blue button off a screenshot when the screen cannot be read
const recovery = require('./recovery');     // v0.5.19: phones that fall off adb are tried again by themselves
const igcheck = require('./igcheck');       // v0.5.15: the daily account check - what each screen is, the numbers, Insights (pure)
const igengage = require('./igengage');     // v0.5.22: one USA target visit - follow, like a recent post (pure)
const igcreate = require('./igcreate');     // v0.5.23: the signup / creator / photo walks for the backend's account-creation runner
const thlogin = require('./thlogin');       // v0.5.24: the Threads "Continue as @user" login walk (pure)
// The version this file ships in, for replies that say which agent read a profile. The Electron app
// passes its own (opts.appVersion); `node agent.js` and the tests fall back to package.json.
const AGENT_VERSION = (() => { try { return require('../package.json').version; } catch { return ''; } })();

// Electron's main process (Node 20) has no global WebSocket; fall back to the `ws` package.
const WebSocket = globalThis.WebSocket || require('ws');
// Setup wizards that _prepProfile disables in SECONDARY profiles only (Pixel/Google, AOSP, Samsung, Xiaomi).
const SETUP_WIZARD_PKGS = ['com.google.android.setupwizard', 'com.android.provision', 'com.sec.android.app.SecSetupWizard', 'com.android.provision.xiaomi'];
const SCREEN_OFF_TIMEOUT_MS = 30 * 60 * 1000;   // per-profile screen timeout set after a profile switch
// The airplane cycle of a profile switch (v0.5.10): how long one airplane command may take before it
// counts as failed, how many verified attempts it gets, how long after a switch the watchdog waits
// before it judges a phone, how often the watchdog looks, and the window in which a repeat of a
// switch that passed is a no-op.
const AIRPLANE_CMD_MS = 15000;
const AIRPLANE_ATTEMPTS = 3;
const SWITCH_SETTLE_MS = 30000;
const AIRPLANE_WATCHDOG_MS = 45000;
const SWITCH_REPEAT_WINDOW_MS = 60000;
const http = require('http');
const https = require('https');

// POST JSON via Node's http(s) module - reliable in the Electron MAIN process (global fetch can hang).
function postJson(url, bodyObj, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const data = JSON.stringify(bodyObj);
    const req = lib.request(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let chunks = '';
      res.on('data', (c) => (chunks += c));
      res.on('end', () => resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        json: () => { try { return JSON.parse(chunks); } catch { return {}; } },
        text: chunks,
      }));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('request timed out - is the backend reachable?')));
    req.write(data);
    req.end();
  });
}

// POST raw bytes. Used only by the uplink probe, which needs to push a burst and be told how long
// the SERVER took to receive it - so the body is bytes, not JSON, and the reply carries the verdict.
function postBytes(url, buf, headers, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length, ...headers },
    }, (res) => {
      let chunks = '';
      res.on('data', (c) => (chunks += c));
      res.on('end', () => { try { resolve(JSON.parse(chunks)); } catch { resolve({}); } });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('uplink probe timed out')));
    req.write(buf);
    req.end();
  });
}

/** adb install-multiple limit. A fresh 110 MB install takes ~45 s on the farm, but re-installing over a
    copy the phone already had took 8-13 min on two Pixel 6a; 10 min (v0.5.6) cut the first one off. */
const PHONES_AT_ONCE = 8;   // phones read over adb at the same moment by the connect wave and the heartbeats (v0.5.27)
const INSTALL_LIMIT_MS = 25 * 60 * 1000;

class AgentCore extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.backend = opts.backend || 'http://localhost:8080';
    this.appVersion = opts.appVersion || '';   // reported in every meta beat so the dashboard knows who still runs an old agent
    this.wsBase = this.backend.replace(/^http/, 'ws');
    this.adbPath = opts.adbPath || 'adb';
    this.wsScrcpyDist = opts.wsScrcpyDist;
    this.wsScrcpyPort = opts.wsScrcpyPort || 8000;
    this.tokenFile = opts.tokenFile;
    this.nodeBin = opts.nodeBin || process.execPath;
    this.runAsNodeEnv = opts.runAsNodeEnv || {};
    this.maxDevices = opts.maxDevices || 5;
    // Battery charge limiting. `suPrefix` is how we run a root shell on the phone (GrapheneOS is
    // not rooted by default; on a rooted phone this is `su -c`). `chargeNodes` are the sysfs
    // paths we write — Pixel/Tensor expose the firmware hysteresis levels (preferred: the
    // embedded controller enforces them and the USB-C data link stays alive); `gates` are
    // generic charging-FET switches used by the poll-loop fallback. All overridable per SoC.
    this.suPrefix = opts.suPrefix != null ? opts.suPrefix : 'su -c';
    this.chargeNodes = opts.chargeNodes || {
      stopLevel: '/sys/devices/platform/google,charger/charge_stop_level',
      startLevel: '/sys/devices/platform/google,charger/charge_start_level',
      gates: [
        '/sys/class/power_supply/battery/charging_enabled',
        '/sys/class/power_supply/battery/input_suspend',
        '/sys/class/power_supply/battery/charge_control_limit',
      ],
    };
    this.devices = {};        // serial -> { token, ws, hb, backoff, online, chargePolicy, chargeTimer }
    this._wsProc = null;
    this._wsStarted = false;
    this._wsBackoff = 1000;   // respawn backoff for the shared ws-scrcpy (mirrors the phone-home backoff)
    this._wsRespawnTimer = null;
    this._chargeProbe = {};   // serial -> { rooted, nodes }: what the phone's sysfs offers, probed ONCE (v0.5.4)
    this._stopped = false;    // set on shutdown() so ws-scrcpy isn't resurrected as the app quits
    this._switches = {};      // serial -> { running, next, last }: one profile switch at a time per phone (v0.5.10)
    this._airplaneWatchdogTimer = null;
    // v0.5.19 self-recovery (src/recovery.js): the agent setting lives next to agent.json.
    this.settingsFile = opts.settingsFile || (this.tokenFile ? path.join(path.dirname(this.tokenFile), 'agent-settings.json') : null);
    this._recovery = null;
    this._recoveryOutbox = [];
  }

  /** Tear down ONE device: stop its timers, close its socket, forget it. Used everywhere we drop a
      phone (unplug, refresh, reset, unpair, shutdown) so the cleanup never drifts out of sync. */
  _dropDevice(serial) {
    const dev = this.devices[serial];
    if (!dev) return;
    dev.token = null;
    try { clearTimeout(dev.hbStart); } catch {}
    try { clearInterval(dev.hb); } catch {}
    try { clearInterval(dev.ping); } catch {}
    try { clearInterval(dev.chargeTimer); } catch {}
    try { clearTimeout(dev.reconnectTimer); } catch {}
    try { dev.ws && dev.ws.close(); } catch {}
    delete this.devices[serial];
  }

  /** Forward one log line to the backend (for the admin live-log view) over every open phone-home
      socket. Best-effort and SILENT - it must never emit a log itself or it would feed back on itself. */
  forwardLog(line) {
    const msg = JSON.stringify({ op: 'log', line: String(line).slice(0, 2000) });
    // v0.5.27: a line about one phone goes to that phone's log only. Every line on every socket is
    // phones x phones messages when a whole computer reconnects (60 x 60). General lines, and lines
    // about a phone whose own socket is gone, still go to all.
    const all = Object.keys(this.devices);
    const own = all.filter((s) => String(line).includes(s) && this.devices[s].ws && this.devices[s].ws.readyState === 1);
    (own.length ? own : all).forEach((serial) => {
      const ws = this.devices[serial].ws;
      if (ws && ws.readyState === 1) { try { ws.send(msg); } catch {} }
    });
  }

  // adb hangs (USB hiccups, busy phone) must NOT block the Electron main thread - it's where the
  // phone-home heartbeats, the reconnect loop, and the UI all run. A hung adb call with no timeout
  // freezes the whole app and the backend then drops the socket. timeout: kill it and let the caller
  // (all wrapped in try/catch) treat it as a transient miss.
  _adb(args) { return execFileSync(this.adbPath, args, { encoding: 'utf8', timeout: 8000 }).trim(); }
  /** Async twin of _adb, and the one anything on a timer MUST use.
      THIS PROCESS IS ALSO THE VIDEO RELAY (see openTunnel): frames from ws-scrcpy are pumped to the
      backend on this same single event loop. So every synchronous adb call freezes EVERY phone's
      stream for as long as adb takes - 100-600ms on a loaded USB tree. With 18 phones on one computer
      the polling alone was ~190 blocking calls a minute; measured at the server that showed up as
      video stalls of 178-672ms in the data arriving from this agent, which is exactly the stutter the
      VAs report. One-off calls triggered by a human action may stay synchronous; recurring ones cannot. */
  _adbAsync(args, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      execFile(this.adbPath, args, { encoding: 'utf8', timeout: timeoutMs }, (err, stdout, stderr) => {
        if (!err) return resolve(String(stdout || '').trim());
        // v0.5.21: say WHY. Node's own message is "Command failed: <the whole adb command line>", which
        // told nobody anything (2026-11-16: phone 32's screenshot "failed" with just that, and it was a
        // timeout). err keeps its own fields (killed, code, signal); only the words get better.
        try { err.stderr = String(stderr || '').trim(); err.message = AgentCore._adbErrText(err, stderr, timeoutMs); } catch {}
        reject(err);
      });
    });
  }
  /** v0.5.27: run fn when fewer than PHONES_AT_ONCE others are running, in order of arrival. With 60
      phones on one computer the connect wave would start hundreds of adb processes in one second, run
      into the 8 s timeout and report healthy phones as "not answering". The timeout only starts
      when adb does, so waiting here costs nothing. For the periodic / on-connect reads, never for
      something a person is waiting on. */
  _inTurn(fn) {
    const q = this._turns || (this._turns = { running: 0, waiting: [] });
    return new Promise((resolve, reject) => {
      const run = () => {
        q.running++;
        Promise.resolve().then(fn).then(resolve, reject).finally(() => {
          q.running--;
          const next = q.waiting.shift();
          if (next) next();
        });
      };
      if (q.running < PHONES_AT_ONCE) run(); else q.waiting.push(run);
    });
  }
  /** One line about a failed adb call: adb's own complaint, or that the phone never answered. Pure. */
  static _adbErrText(err, stderr, timeoutMs) {
    if (err && (err.killed || err.signal === 'SIGTERM')) {
      return `the phone did not answer in ${Math.round((timeoutMs || 0) / 1000)} s (adb timed out) - it is on USB but not responding`;
    }
    const lines = String(stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length) return 'adb: ' + lines[lines.length - 1].slice(0, 240);
    const msg = String((err && err.message) || err || '').split(/\r?\n/).map((l) => l.trim())
      .filter((l) => l && !/^Command failed:/.test(l));
    if (msg.length) return 'adb: ' + msg[msg.length - 1].slice(0, 240);
    return `adb failed (exit code ${err && err.code != null ? err.code : '?'})`;
  }
  /** v0.5.21: is the phone actually answering? A phone can sit in `adb devices` as "device" while every
      command on it hangs or fails (the 2026-11-16 phone 32 case: "Online" on the website, black screen).
      The heartbeat's own adb calls are the probe - no extra adb traffic. Two failed beats in a row
      (~30-60 s) = "unresponsive"; one good answer clears it. */
  _noteAdb(serial, ok, err) {
    const dev = this.devices[serial];
    if (!dev) return;
    if (ok) {
      if (dev.adbHealth && dev.adbHealth.fails >= 2) this.emit('log', `${serial}: answering again`);
      dev.adbHealth = null;
      return;
    }
    const h = dev.adbHealth || (dev.adbHealth = { fails: 0, since: Date.now(), error: '' });
    h.fails++;
    h.error = String((err && err.message) || err || '').slice(0, 240);
    if (h.fails === 2) this.emit('log', `${serial}: on adb but not answering (${h.error})`);
  }
  _adbState(serial) {
    const h = this.devices[serial] && this.devices[serial].adbHealth;
    if (h && h.fails >= 2) return { state: 'unresponsive', since: h.since, error: h.error, fails: h.fails };
    return { state: 'ready' };
  }
  /** A real command on the phone (recovery checks it after a try): true when it answers. */
  async _probe(serial) {
    try {
      const out = await this._adbAsync(['-s', serial, 'shell', 'echo', 'pd-ok'], 8000);
      const ok = /pd-ok/.test(out);
      this._noteAdb(serial, ok, ok ? null : 'unexpected answer');
      return ok;
    } catch (e) { this._noteAdb(serial, false, e); return false; }
  }
  /** The phone's own profile ceiling (v0.5.11): `pm get-max-users` ("Maximum supported users: 32")
      counts the owner too. Set by the OS build (stock Pixel 4; GrapheneOS raises it) or a system
      property; it only changes with an OS update or reboot, so it is read once per phone and cached.
      `pm get-max-running-users` (Android 11+) is how many profiles may RUN at once; the rest are
      stopped in the background, which is fine for a farm that switches to one profile at a time. */
  async _userLimitsAsync(serial) {
    const dev = this.devices[serial];
    if (dev && dev._userLimits) return dev._userLimits;
    const num = (out) => { const m = /(\d+)\s*$/.exec(String(out || '').trim()); return m ? parseInt(m[1], 10) : null; };
    let max = null, running = null;
    try { max = num(await this._adbAsync(['-s', serial, 'shell', 'pm', 'get-max-users'])); } catch {}
    try { running = num(await this._adbAsync(['-s', serial, 'shell', 'pm', 'get-max-running-users'])); } catch {}
    const lim = { max_users: max, max_running_users: running };
    if (dev && max) dev._userLimits = lim;
    return lim;
  }
  async _batteryAndChargingAsync(serial) {
    try {
      const out = await this._adbAsync(['-s', serial, 'shell', 'dumpsys', 'battery']);
      const lvl = /level:\s*(\d+)/.exec(out);
      const status = /status:\s*(\d+)/.exec(out);
      const powered = [/AC powered:\s*true/i, /USB powered:\s*true/i, /Wireless powered:\s*true/i]
        .some((re) => re.test(out));
      this._noteAdb(serial, true);
      return { battery: lvl ? parseInt(lvl[1], 10) : null, charging: status ? status[1] === '2' : powered };
    } catch (e) { this._noteAdb(serial, false, e); return { battery: null, charging: null }; }
  }
  async _listUsersAsync(serial) {
    const users = [];
    try {
      const out = await this._adbAsync(['-s', serial, 'shell', 'pm', 'list', 'users']);
      out.split('\n').forEach((l) => {
        const m = /UserInfo\{(\d+):([^:]*):/.exec(l);
        if (m) users.push({ id: parseInt(m[1], 10), name: (m[2] || ('Profile ' + m[1])).trim() });
      });
    } catch { return []; }
    const ov = (this._loadTokens()[serial] || {}).profiles || {};
    users.forEach((u) => { if (ov[u.id]) u.name = ov[u.id]; });
    return users;
  }
  async _currentUserAsync(serial) {
    try {
      const v = parseInt(await this._adbAsync(['-s', serial, 'shell', 'am', 'get-current-user']), 10);
      return isNaN(v) ? null : v;
    } catch { return null; }
  }
  /** Async twin of _metaPayload, used by the heartbeat. Same caching rule: the profile list barely
      ever changes, so only a `full` beat re-reads it. */
  async _metaPayloadAsync(serial, full = true) {
    const dev = this.devices[serial];
    const bc = await this._batteryAndChargingAsync(serial);
    const cs = dev && dev.chargeStatus;
    // The last profile switch's verdict and the airplane watchdog's last action ride along (v0.5.10).
    const sw = { switch_status: (dev && dev.switchStatus) || null, airplane_watchdog: (dev && dev.airplaneWatchdog) || null };
    // v0.5.21: `adb` = is the phone answering? {state: 'ready'} or {state: 'unresponsive', since, error}.
    const adb = this._adbState(serial);
    if (!full && dev && dev._metaCache) {
      return { battery: bc.battery, charging: bc.charging, charge_status: cs, host: this._hostStats(), agent_version: this.appVersion, adb, ...sw, ...dev._metaCache };
    }
    // A phone that does not answer would spend 3 more timeouts here for nothing: keep the last list.
    if (adb.state === 'unresponsive' && dev && dev._metaCache) {
      return { battery: bc.battery, charging: bc.charging, charge_status: cs, host: this._hostStats(), agent_version: this.appVersion, adb, ...sw, ...dev._metaCache };
    }
    const cache = { users: await this._listUsersAsync(serial), current_user: await this._currentUserAsync(serial),
                    ...(await this._userLimitsAsync(serial)), profiles_job: (dev && dev.profilesJob) || null };
    if (dev) dev._metaCache = cache;
    return { battery: bc.battery, charging: bc.charging, charge_status: cs, host: this._hostStats(), agent_version: this.appVersion, adb, ...sw, ...cache };
  }
  /** Health of the computer the phones are plugged into.
      Reported on every heartbeat so we can see the machine instead of guessing about it. Free to
      collect: os.cpus() and process.cpuUsage() are in-process counters, no shell-out, no adb -
      which matters, because this runs on the same event loop that relays the video.
      busiestCore is the number that counts. ws-scrcpy relays all 18 phones on ONE Node thread and
      this agent is a second one, so the ceiling is a single core, not the CPU as a whole: 100% on
      one core with the average at 15% means saturated, however idle the machine looks. */
  _hostStats() {
    const now = Date.now();
    // Shared across all phones on this computer. Without this cache each of the 18 heartbeats would
    // recompute the delta against the previous phone's reading milliseconds earlier, and every CPU
    // number would be noise measured over a near-zero window.
    if (this._hostCache && now - this._hostCacheAt < 10000) return this._hostCache;
    const cpus = os.cpus();
    const cur = cpus.map((c) => {
      const t = c.times;
      return { idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq };
    });
    let perCore = [];
    if (this._cpuPrev && this._cpuPrev.length === cur.length) {
      perCore = cur.map((c, i) => {
        const dTotal = c.total - this._cpuPrev[i].total;
        const dIdle = c.idle - this._cpuPrev[i].idle;
        return dTotal > 0 ? Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100))) : 0;
      });
    }
    this._cpuPrev = cur;

    // This process's own share, as a percentage of ONE core (so >100 is impossible here).
    let agentPct = null;
    const cu = process.cpuUsage();
    if (this._cpuUsagePrev && this._cpuStamp) {
      const usedMs = (cu.user - this._cpuUsagePrev.user + cu.system - this._cpuUsagePrev.system) / 1000;
      const wallMs = now - this._cpuStamp;
      if (wallMs > 0) agentPct = Math.max(0, Math.min(100, Math.round((usedMs / wallMs) * 100)));
    }
    this._cpuUsagePrev = cu;
    this._cpuStamp = now;

    const totalMem = os.totalmem();
    const stats = {
      // A stable, non-identifying id instead of the hostname: machines are often named after the
      // person who owns them, and that name has no business appearing on the dashboard. The hash is
      // only used to group the phones that share a computer.
      id: crypto.createHash('sha256').update(os.hostname()).digest('hex').slice(0, 8),
      cores: cpus.length,
      cpu_model: (cpus[0] && cpus[0].model) ? cpus[0].model.trim() : '',
      cpu_avg: perCore.length ? Math.round(perCore.reduce((a, b) => a + b, 0) / perCore.length) : null,
      cpu_busiest_core: perCore.length ? Math.max(...perCore) : null,
      cpu_per_core: perCore,
      agent_cpu: agentPct,
      mem_used_gb: Math.round((totalMem - os.freemem()) / 1073741824 * 10) / 10,
      mem_total_gb: Math.round(totalMem / 1073741824 * 10) / 10,
      phones_connected: Object.keys(this.devices || {}).length,
      streams_open: this._openTunnels || 0,
      // Last measured upload speed for this computer, so the dashboard can show the farm's real
      // bandwidth next to its CPU. The backend records probes itself; this is only for display.
      uplink_bps: (this._lastUplink || {}).bps || null,
      uplink_at: (this._lastUplink || {}).at || null,
      // v0.5.8: is this computer's upload keeping up with what its phones send? Counts of tunnels
      // currently holding their picture still, congestion events in the last 5 min, the deepest
      // queue seen and the ws pong lag (kernel buffer) - the dashboard shows these next to `uplink`.
      congestion: this._congestionStats(now),
      // v0.5.19: is self-recovery on here, is the USB reset usable, how many phones are stuck right now
      recovery: this._recovery ? this._recovery.status() : { on: !!this.recoverySettings().self_recovery, usb_reset: false, usb_note: '', stuck: 0 },
      uptime_h: Math.round(os.uptime() / 360) / 10,
    };
    this._hostCache = stats;
    this._hostCacheAt = now;
    return stats;
  }
  /** Cached `adb devices`. This used to shell out on the 2s reconcile timer - another blocking call
      every two seconds. _refreshDevices() keeps the cache warm off the event loop; the very first
      read falls back to the blocking call so startup behaviour is unchanged. */
  detectAll() {
    if (!this._deviceCache) this._deviceCache = this._detectAllBlocking();
    return this._deviceCache;
  }
  _rowsToDevices(out) {
    return out.split('\n').slice(1).map((l) => l.trim()).filter(Boolean).map((l) => l.split('\t'))
      .filter((p) => p[1] === 'device' || p[1] === 'unauthorized' || p[1] === 'offline')
      .map((p) => ({ serial: p[0], state: p[1] === 'device' ? 'ready' : p[1] }));   // 'offline' = USB there, adb lost it
  }
  _detectAllBlocking() {
    try { return this._rowsToDevices(this._adb(['devices'])); } catch { return []; }
  }
  _refreshDevices() {
    return this._adbAsync(['devices'])
      .then((out) => { this._deviceCache = this._rowsToDevices(out); })
      .catch(() => {});
  }
  _getprop(serial, key) { try { return this._adb(['-s', serial, 'shell', 'getprop', key]); } catch { return ''; } }
  // ---- charge limiting: write the phone's sysfs charge-control nodes (best-effort, needs root)
  // All async since v0.5.4. This runs on every socket open (saved policy) and again when the backend
  // re-pushes the policy on connect, i.e. on EVERY reconnect of EVERY phone. It used to be ~5
  // execFileSync calls per run (~1.1 s) and the backend's push ran it again plus a synchronous
  // _metaPayload (~1.7 s): one flapping phone froze every stream on the computer several times a
  // minute. See README, Gotchas.
  /** One `adb shell` on the phone, wrapped in su when a prefix is configured. */
  _shellAsync(serial, inner) {
    return this._adbAsync(['-s', serial, 'shell', this.suPrefix ? `${this.suPrefix} '${inner}'` : inner]);
  }
  _writeNodeAsync(serial, node, value) { return this._shellAsync(serial, `echo ${value} > ${node}`); }
  /** true / false, or null when adb itself failed (phone busy or offline) so nobody caches a miss. */
  async _nodeExistsAsync(serial, node) {
    try { return /yes/.test(await this._shellAsync(serial, `test -e ${node} && echo yes`)); }
    catch { return null; }
  }
  /** Open/close the charging FET on a generic gate node (semantics differ per node name). */
  async _setGate(serial, gate, allow) {
    let val;
    if (/input_suspend/.test(gate)) val = allow ? 0 : 1;            // 1 = suspend input (stop)
    else if (/charge_control_limit/.test(gate)) val = allow ? 100 : 0;
    else val = allow ? 1 : 0;                                       // charging_enabled style
    try { await this._writeNodeAsync(serial, gate, val); }
    catch (e) { this.emit('log', `${serial}: charge gate write failed: ${(e && e.message) || e}`); }
  }
  /** Is `su` usable on this phone (rooted)? Cached per SERIAL in this._chargeProbe, which survives
      _dropDevice. The old cache lived on the device object, which every reconnect threw away, so
      every reconnect probed root again. */
  async _hasRootAsync(serial) {
    const c = this._chargeProbe[serial] = this._chargeProbe[serial] || {};
    if (c.rooted != null) return c.rooted;
    try { c.rooted = /uid=0/.test(await this._shellAsync(serial, 'id')); }
    catch { return false; }   // adb failed: answer "no" for now, do not cache it
    return c.rooted;
  }
  /** Which charge-control mechanism this phone has: { firmware: bool, gate: string|null }. Probed
      once per serial (sysfs does not change while the phone stays plugged in) and cached only when
      every probe got an answer from the phone, so a busy adb cannot pin a wrong result. Concurrent
      callers (the saved policy on open + the backend's push a moment later) share one probe. */
  _probeChargeNodes(serial) {
    const c = this._chargeProbe[serial] = this._chargeProbe[serial] || {};
    if (c.nodes) return Promise.resolve(c.nodes);
    if (c.probing) return c.probing;
    const N = this.chargeNodes;
    c.probing = (async () => {
      let complete = true;
      const has = async (node) => { const r = await this._nodeExistsAsync(serial, node); if (r == null) complete = false; return !!r; };
      const firmware = (await has(N.stopLevel)) && (await has(N.startLevel));
      let gate = null;
      if (!firmware) { for (const g of N.gates) { if (await has(g)) { gate = g; break; } } }
      const nodes = { firmware, gate };
      if (complete) c.nodes = nodes;
      return nodes;
    })();
    c.probing.finally(() => { c.probing = null; }).catch(() => {});
    return c.probing;
  }
  /** Apply the device's stored charge policy. Prefer the Pixel firmware hysteresis (no polling,
      keeps USB data alive); fall back to a slow poll loop toggling a charging-FET gate. Sets
      dev.chargeStatus to a human string that's reported up to the dashboard so the operator can
      SEE on a real phone whether limiting is active, polling, or unavailable (no root / no node).
      dev.chargeApplied records the policy actually in force so a repeat push can be skipped. */
  async _applyChargePolicy(serial) {
    const dev = this.devices[serial];
    if (!dev) return;
    try { clearInterval(dev.chargeTimer); } catch {} dev.chargeTimer = null;
    const pol = dev.chargePolicy;
    if (!pol || !pol.enabled) { await this._restoreCharging(serial); return; }
    const { stop, resume } = pol;
    const N = this.chargeNodes;
    const nodes = await this._probeChargeNodes(serial);
    if (this.devices[serial] !== dev) return;   // dropped / reconnected while we were probing
    if (nodes.firmware) {
      try {
        await this._writeNodeAsync(serial, N.startLevel, resume);
        await this._writeNodeAsync(serial, N.stopLevel, stop);
        dev.chargeMethod = 'firmware'; dev.chargeStatus = `firmware (stop ${stop} / resume ${resume})`;
        dev.chargeApplied = pol;
        this.emit('log', `${serial}: charge limit via firmware (start ${resume} / stop ${stop})`);
        return;
      } catch (e) { this.emit('log', `${serial}: firmware charge nodes failed: ${(e && e.message) || e}`); }
    }
    const gate = nodes.gate;
    if (!gate) {
      const rooted = await this._hasRootAsync(serial);
      if (this.devices[serial] !== dev) return;
      dev.chargeMethod = 'none';
      dev.chargeStatus = rooted ? 'unavailable (no charge-control node on this device)'
                                : 'unavailable (phone is not rooted)';
      dev.chargeApplied = pol;
      this.emit('log', `${serial}: charge limiting ${dev.chargeStatus}`);
      return;
    }
    dev.chargeGate = gate; dev.chargeMethod = 'poll:' + gate;
    dev.chargeStatus = `poll ${gate.split('/').pop()} (stop ${stop} / resume ${resume})`;
    dev.chargeApplied = pol;
    this.emit('log', `${serial}: charge limit via ${gate} poll loop (stop ${stop} / resume ${resume})`);
    // Once a minute for EVERY phone, so it must stay off the event loop like the heartbeat.
    const tick = () => {
      this._batteryAndChargingAsync(serial).then(({ battery: b }) => {
        if (b == null) return;
        if (b >= stop) return this._setGate(serial, gate, false);
        if (b <= resume) return this._setGate(serial, gate, true);
      }).catch(() => {});
    };
    tick();
    dev.chargeTimer = setInterval(tick, 60000);
  }
  /** Undo any charge gating so the phone charges normally again (policy disabled / unpaired). */
  async _restoreCharging(serial) {
    const dev = this.devices[serial];
    if (!dev) return;
    try { clearInterval(dev.chargeTimer); } catch {} dev.chargeTimer = null;
    const N = this.chargeNodes;
    try {
      const nodes = await this._probeChargeNodes(serial);
      if (nodes.firmware) {
        await this._writeNodeAsync(serial, N.stopLevel, 100);
        await this._writeNodeAsync(serial, N.startLevel, 0);
      }
      if (dev.chargeGate) await this._setGate(serial, dev.chargeGate, true);
    } catch {}
    dev.chargeMethod = null; dev.chargeGate = null; dev.chargeStatus = 'off';
    dev.chargeApplied = { enabled: false };
  }
  /** Two policies mean the same thing on the phone? (a disabled policy's numbers are irrelevant) */
  _samePolicy(a, b) {
    return !!a && !!b && !!a.enabled === !!b.enabled && (!a.enabled || (a.stop === b.stop && a.resume === b.resume));
  }
  /** Handle the backend's set_charge_policy op: validate, persist, apply, reflect in the dashboard.
      The backend re-pushes the stored policy on EVERY connect; when it equals what this phone is
      already running, nothing is probed or written - only the dashboard meta is refreshed. */
  setChargePolicy(serial, policy, ws) {
    if (!serial || !this.devices[serial]) return;
    const enabled = policy.enabled !== false;
    const stop = parseInt(policy.stop, 10);
    const resume = parseInt(policy.resume, 10);
    if (enabled && !(resume > 0 && resume < stop && stop <= 100)) {
      this.emit('log', `${serial}: ignoring invalid charge policy (resume ${resume}, stop ${stop})`);
      return;
    }
    const pol = { enabled, stop, resume };
    const dev = this.devices[serial];
    dev.chargePolicy = pol;
    const tokens = this._loadTokens();
    if (tokens[serial] && !this._samePolicy(tokens[serial].chargePolicy, pol)) { tokens[serial].chargePolicy = pol; this._saveTokens(tokens); }
    if (this._samePolicy(dev.chargeApplied, pol)) {
      this.emit('log', `set_charge_policy (${serial}) unchanged (${JSON.stringify(pol)}) - already applied, not re-probing`);
      this._sendMeta(serial, ws);
      return;
    }
    this.emit('log', `set_charge_policy (${serial}) -> ${JSON.stringify(pol)}`);
    this._inTurn(() => this._applyChargePolicy(serial)).catch(() => {}).then(() => this._sendMeta(serial, ws));
  }
  /** Reply with a fresh meta payload on the given socket. Always the async reader: the blocking
      _metaPayload (3 execFileSync calls) was what every profile switch / rename / policy push paid. */
  _sendMeta(serial, ws) {
    this._metaPayloadAsync(serial, true)
      .then((data) => { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ op: 'meta', data })); } catch {} })
      .catch(() => {});
  }
  /** Handle create_profiles (rewritten v0.5.11): bulk `pm create-user`, mark setup complete, clone
      the chosen apps into each new profile, and REPORT what happened (op create_profiles_result).
      - Async adb only. The old loop ran ~5 blocking adb calls per profile on the event loop that also
        relays every phone's video; 30 profiles froze every stream on this computer for minutes.
      - Never exceeds the phone's own limit (`pm get-max-users`, owner included): stops early with
        the reason instead of firing create-user calls Android will refuse.
      - Never touches an existing profile: it only adds. Names continue after the highest number in
        use ("Profile 12" exists -> the next is "Profile 13").
      No root: create-user / start-user / settings --user / install-existing all run as adb shell. */
  async createProfiles(serial, count, pkg, prefix, ws, packages) {
    count = parseInt(count, 10);
    if (!serial || !this.devices[serial] || !(count >= 1)) return;
    const dev = this.devices[serial];
    if (dev.profilesJob && dev.profilesJob.state === 'running') { this.emit('log', `create_profiles (${serial}): already running`); return; }
    prefix = (String(prefix || 'Profile').replace(/[^\w .\-]/g, ' ').replace(/\s+/g, ' ').trim() || 'Profile').slice(0, 24);
    const PKG = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
    const apps = [...new Set([...(Array.isArray(packages) ? packages : []), ...String(pkg || '').split(/[\s,]+/)]
      .map((x) => String(x || '').trim()).filter((x) => PKG.test(x)))].slice(0, 20);
    const sh = (args, t) => this._adbAsync(['-s', serial, 'shell', ...args], t);
    const job = { state: 'running', requested: count, created: [], failed: [], apps, stopped: '', started_at: Date.now(), finished_at: null };
    dev.profilesJob = job;
    const report = () => { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ op: 'create_profiles_result', data: job })); } catch {} };
    report();
    this.emit('log', `create_profiles (${serial}) -> count=${count} apps=${apps.join(',') || '-'} prefix='${prefix}'`);
    try {
      dev._userLimits = null;                                    // re-read: an OS update may have changed it
      const { max_users: maxUsers } = await this._userLimitsAsync(serial);
      job.max_users = maxUsers;
      // the highest "<prefix> N" in use, so names never repeat
      const nameNum = (users) => users.reduce((hi, u) => {
        const m = new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s+(\\d+)$').exec(u.name || '');
        return m ? Math.max(hi, parseInt(m[1], 10)) : hi;
      }, 0);
      let users = await this._listUsersAsync(serial);
      let next = Math.max(nameNum(users), users.length - 1) + 1;
      for (let i = 0; i < count; i++) {
        if (maxUsers && users.length >= maxUsers) {
          job.stopped = `the phone's limit is ${maxUsers} profiles including the owner (pm get-max-users); it has ${users.length}`;
          break;
        }
        const name = `${prefix} ${next++}`;
        let out = '';
        try { out = await sh(['pm', 'create-user', `'${name}'`], 60000); }
        catch (e) { out = String((e && (e.stdout || e.message)) || e); }
        const m = /created user id\s+(\d+)/i.exec(out) || /id\s+(\d+)/i.exec(out);
        if (!m) {
          job.failed.push({ name, error: out.slice(0, 200) || 'no answer from pm create-user' });
          this.emit('log', `create-user failed: ${out}`);
          if (/max|limit|maximum/i.test(out)) { job.stopped = 'Android refused: ' + out.slice(0, 160); break; }
          continue;
        }
        const id = parseInt(m[1], 10);
        const made = { id, name, apps: [], setup: false };
        // Usable headlessly: setup marked complete so a switch lands on the home screen, not the
        // first-run wizard. (settings/am run under shell with WRITE_SECURE_SETTINGS - no root.)
        try {
          await sh(['am', 'start-user', String(id)], 30000);
          await sh(['settings', 'put', '--user', String(id), 'secure', 'user_setup_complete', '1']);
          await sh(['settings', 'put', '--user', String(id), 'secure', 'tv_user_setup_complete', '1']);
          made.setup = true;
        } catch (e) { this.emit('log', `setup-skip user ${id}: ${(e && e.message) || e}`); }
        try {
          const prep = await this._prepProfile(serial, id, (x) => this.emit('log', `create_profiles (${serial}): ${x}`));
          made.wizard_off = prep.wizard_off; made.lock = prep.lock;
        } catch {}
        for (const a of apps) {
          try { await sh(['pm', 'install-existing', '--user', String(id), a], 60000); } catch {}
        }
        if (apps.length) {
          // verify from Android's own list, not from install-existing's wording
          let have = {};
          try { have = AgentCore._parsePackagesU(await sh(['pm', 'list', 'packages', '-U', '--user', String(id)], 20000), id, apps); } catch {}
          apps.forEach((a) => made.apps.push(have[a] && have[a].installed && have[a].owned ? a : a + ' (failed)'));
        }
        try { made.serial = (AgentCore._parseDumpsysUser(await sh(['dumpsys', 'user'], 20000))[id] || {}).serial || null; } catch {}
        // stop it again: only the profile on screen needs to run, and Android caps running users
        try { await sh(['am', 'stop-user', String(id)], 30000); } catch {}
        job.created.push(made);
        users = await this._listUsersAsync(serial);
        report();
      }
    } catch (e) {
      job.stopped = 'error: ' + ((e && e.message) || e);
    }
    job.state = 'done';
    job.finished_at = Date.now();
    this.emit('log', `create_profiles done: ${job.created.length}/${count} created${job.stopped ? ' (' + job.stopped + ')' : ''}`);
    try { dev._metaCache = null; } catch {}   // force a fresh user list next meta
    report();
    this._sendMeta(serial, ws);
  }
  /** Handle upload_media: fetch each file from the backend and push it into the gallery.
      Files land in /sdcard/DCIM/Camera of the ACTIVE profile, at full original quality (adb push
      is a byte-for-byte copy - nothing is recompressed), then a media scan makes them appear. */
  async uploadMedia(serial, m, ws) {
    const dev = this.devices[serial];
    const transferId = m && m.transfer_id;
    const files = (m && Array.isArray(m.files)) ? m.files : [];
    if (!serial || !dev || !transferId || !files.length) return;
    const token = (this._loadTokens()[serial] || {}).device_token || dev.token || '';
    // Which profile's gallery? user 0 (or unset) = the primary profile, reachable via /sdcard.
    // A secondary profile has its own storage at /storage/emulated/<userId>. adb runs as the
    // "shell" user which can reach the primary always; secondary profiles may need root.
    const uid = (m.user_id === 0 || m.user_id > 0) ? m.user_id : null;
    this.emit('log', `upload_media (${serial}) -> ${files.length} file(s), profile=${uid == null ? 'main' : uid}, transfer=${transferId}`);
    const results = [];
    for (const f of files) {
      const name = String((f && f.name) || 'file').replace(/[\/\\\0]/g, '_');
      const tmp = path.join(os.tmpdir(), `pd_${transferId}_${f.idx}_${name}`);
      try {
        const url = `${this.backend}/api/devices/media/${transferId}/${f.idx}?token=${encodeURIComponent(token)}`;
        await this._download(url, tmp);
        const landed = await this._pushToGallery(serial, tmp, name, uid);
        results.push({ name, ok: true });
        this.emit('log', `pushed ${name} -> ${landed}`);
      } catch (e) {
        const err = (e && e.message) || String(e);
        results.push({ name, ok: false, error: err });
        this.emit('log', `upload ${name} failed: ${err}`);
      } finally {
        try { fs.unlinkSync(tmp); } catch {}
      }
    }
    try { ws && ws.send(JSON.stringify({ op: 'upload_result', transfer_id: transferId, results })); } catch {}
  }
  /** Stream a URL to a local file (Node http/https; no fetch in the Electron main process). */
  _download(url, dest, ms) {
    return new Promise((resolve, reject) => {
      let u; try { u = new URL(url); } catch (e) { return reject(e); }
      const lib = u.protocol === 'https:' ? https : http;
      const file = fs.createWriteStream(dest);
      const req = lib.get(u, (res) => {
        if (res.statusCode !== 200) {
          res.resume(); try { file.close(); } catch {}
          return reject(new Error('download HTTP ' + res.statusCode));
        }
        res.pipe(file);
        file.on('finish', () => file.close((err) => err ? reject(err) : resolve()));
      });
      req.on('error', reject);
      req.setTimeout(ms || 120000, () => req.destroy(new Error('download timed out')));
    });
  }
  /** adb push with NO 8s cap (unlike _adb) - a large video can take a while over USB. */
  // ---- Fleet apps (v0.5.6) -------------------------------------------------------------------
  // Install / remove an app on this phone, in EVERY profile, driven from the dashboard. The APK set
  // (base + split APKs) lives on the backend: either exported from a phone that already has the app
  // (`export_app`, below) or uploaded by the admin. Everything here is ASYNC (`_adbLong`, spawn) -
  // this process is also the video relay, so nothing may block the event loop (README, first section).
  // Installs on one computer run ONE AT A TIME (`_fleetQueue`): 18 phones share one USB tree and one
  // CPU, and `adb install-multiple` of a 150 MB app is the heaviest thing we ever push over it.

  /** Which third-party apps each profile has: { uid: [pkg, ...] }. Used by the per-phone
      "Add apps to profiles" picker (list_apps) and as the fleet source-app picker. */
  async _thirdPartyByUser(serial) {
    const users = await this._listUsersAsync(serial);
    const by = {};
    for (const u of users) {
      try {
        const out = await this._adbLong(serial, ['shell', 'pm', 'list', 'packages', '-3', '--user', String(u.id)], 15000);
        by[u.id] = out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('package:')).map((l) => l.slice(8)).sort();
      } catch { by[u.id] = []; }
    }
    return by;
  }
  static _validPkg(p) { return typeof p === 'string' && /^[A-Za-z0-9_.]{3,200}$/.test(p); }

  // ---- Per-profile status (v0.5.11) --------------------------------------------------------------
  // A read-only "check setup" for every profile, all through adb shell (no root):
  //   identity  = user id + Android's serial number (dumpsys user). Android never reuses a serial, so
  //               the pair tells a recreated profile from the one it replaced even if the id repeats.
  //   type      = from the UserInfo flags: full / guest / ephemeral / managed / restricted / ...
  //   running   = dumpsys user's State (RUNNING_UNLOCKED, ...) or "stopped"
  //   setup     = settings secure user_setup_complete for that user
  //   apps      = for each watched package: installed or not, and whether its uid belongs to THIS
  //               profile (uid / 100000 == user id): `pm list packages -U --user N`
  // The flag bits and the uid rule follow Android's UserInfo / UserHandle definitions.
  static _parseUserList(out) {
    const users = [];
    String(out || '').split('\n').forEach((l) => {
      const m = /UserInfo\{(\d+):(.*):([0-9a-fA-F]+)\}(.*)$/.exec(l.trim());
      if (m) users.push({ id: parseInt(m[1], 10), name: m[2].trim(), flags: parseInt(m[3], 16), running_flag: /running/i.test(m[4] || '') });
    });
    return users;
  }
  static _userType(flags) {
    const F = { PRIMARY: 0x1, ADMIN: 0x2, GUEST: 0x4, RESTRICTED: 0x8, MANAGED: 0x20, DEMO: 0x200, EPHEMERAL: 0x100, FULL: 0x400, PROFILE: 0x1000 };
    if (flags & F.GUEST) return 'guest';
    if (flags & F.EPHEMERAL) return 'ephemeral';
    if (flags & F.PROFILE || flags & F.MANAGED) return 'work profile';
    if (flags & F.RESTRICTED) return 'restricted';
    if (flags & F.DEMO) return 'demo';
    if (flags & F.FULL) return flags & F.PRIMARY ? 'owner' : 'full';
    return 'other';
  }
  // dumpsys user: "UserInfo{10:Profile 1:410} serialNo=12 ..." then "State: RUNNING_UNLOCKED" per user
  static _parseDumpsysUser(out) {
    const by = {};
    let cur = null;
    String(out || '').split('\n').forEach((l) => {
      const u = /UserInfo\{(\d+):/.exec(l);
      if (u) {
        cur = parseInt(u[1], 10);
        by[cur] = by[cur] || {};
        const sn = /serialNo=(\d+)/.exec(l);
        if (sn) by[cur].serial = parseInt(sn[1], 10);
        return;
      }
      if (cur == null) return;
      const st = /^\s*State:\s*([A-Z_]+)/.exec(l);
      if (st && !by[cur].state) by[cur].state = st[1];
      const ct = /Created:\s*(.+)$/.exec(l);
      if (ct && !by[cur].created) by[cur].created = ct[1].trim();
    });
    return by;
  }
  // pm list packages -U --user N: "package:com.x uid:1010123" -> {pkg: {installed, uid, owned}}
  static _parsePackagesU(out, userId, watch) {
    const res = {};
    watch.forEach((p) => { res[p] = { installed: false, uid: null, owned: false }; });
    String(out || '').split('\n').forEach((l) => {
      const m = /^package:(\S+)\s+uid:(\d+)/.exec(l.trim());
      if (!m || !(m[1] in res)) return;
      const uid = parseInt(m[2], 10);
      res[m[1]] = { installed: true, uid, owned: Math.floor(uid / 100000) === userId };
    });
    return res;
  }
  async profileStatus(serial, m, ws) {
    const watch = [...new Set([...(Array.isArray(m.packages) ? m.packages : []), 'com.instagram.android', 'com.google.android.gms', 'com.android.vending']
      .filter((p) => AgentCore._validPkg(p)))].slice(0, 20);
    const only = m.user_id != null && /^\d+$/.test(String(m.user_id)) ? parseInt(m.user_id, 10) : null;
    try {
      const list = AgentCore._parseUserList(await this._adbLong(serial, ['shell', 'pm', 'list', 'users'], 15000));
      let dump = {};
      try { dump = AgentCore._parseDumpsysUser(await this._adbLong(serial, ['shell', 'dumpsys', 'user'], 20000)); } catch {}
      let current = null;
      try { current = parseInt((await this._adbLong(serial, ['shell', 'am', 'get-current-user'], 6000)).trim(), 10); } catch {}
      const lim = await this._userLimitsAsync(serial);
      const profiles = [];
      for (const u of list) {
        if (only != null && u.id !== only) continue;
        const d = dump[u.id] || {};
        const row = { id: u.id, name: u.name, serial: d.serial == null ? null : d.serial, type: AgentCore._userType(u.flags),
                      flags: '0x' + u.flags.toString(16), current: u.id === current,
                      state: d.state || (u.running_flag ? 'RUNNING' : 'stopped'), created: d.created || null,
                      setup_complete: null, apps: {}, third_party: null, problems: [] };
        try {
          const v = (await this._adbLong(serial, ['shell', 'settings', 'get', '--user', String(u.id), 'secure', 'user_setup_complete'], 8000)).trim();
          row.setup_complete = v === '1';
        } catch {}
        try {
          const out = await this._adbLong(serial, ['shell', 'pm', 'list', 'packages', '-U', '--user', String(u.id)], 15000);
          row.apps = AgentCore._parsePackagesU(out, u.id, watch);
          const tp = await this._adbLong(serial, ['shell', 'pm', 'list', 'packages', '-3', '--user', String(u.id)], 15000);
          row.third_party = tp.split('\n').filter((l) => l.trim().startsWith('package:')).length;
        } catch (e) { row.problems.push('could not list apps'); }
        if (u.id !== 0 && row.type !== 'full') row.problems.push(`not a full profile (${row.type})`);
        if (row.setup_complete === false && u.id !== 0) row.problems.push('setup not marked complete: a switch may land on the first-run wizard');
        Object.entries(row.apps).forEach(([pkg, a]) => { if (a.installed && !a.owned) row.problems.push(`${pkg}: uid ${a.uid} is not this profile's`); });
        profiles.push(row);
      }
      this._rpcReply(ws, m, { ok: true, profiles, current_user: current, watched: watch, ...lim, count: list.length });
    } catch (e) {
      this._rpcReply(ws, m, { ok: false, state: 'error', error: String((e && e.message) || e) });
    }
  }

  async listApps(serial, m, ws) {
    try { this._rpcReply(ws, m, { ok: true, by_user: await this._thirdPartyByUser(serial) }); }
    catch (e) { this._rpcReply(ws, m, { ok: false, state: 'error', error: String((e && e.message) || e) }); }
  }

  /** install_apps: clone apps already on the phone into the given profiles (pm install-existing). */
  async installApps(serial, m, ws) {
    const uids = (Array.isArray(m.user_ids) ? m.user_ids : []).map((u) => parseInt(u, 10)).filter((u) => u >= 0);
    const pkgs = (Array.isArray(m.packages) ? m.packages : []).filter((p) => AgentCore._validPkg(p));
    const results = [];
    try {
      for (const uid of uids) {
        const exists = await this._userExists(serial, uid);
        for (const pkg of pkgs) {
          if (!exists) { results.push({ uid, package: pkg, ok: false, error: 'PROFILE_NOT_FOUND' }); continue; }
          try {
            const out = await this._adbLong(serial, ['shell', 'pm', 'install-existing', '--user', String(uid), pkg], 30000);
            const ok = /installed for user/i.test(out) || await this._pkgInstalledForUser(serial, uid, pkg);
            results.push({ uid, package: pkg, ok, error: ok ? undefined : (out || 'unknown').split('\n').pop() });
          } catch (e) { results.push({ uid, package: pkg, ok: false, error: String((e && e.message) || e).split('\n').pop() }); }
        }
      }
      try { this.devices[serial]._metaCache = null; } catch {}
      this._rpcReply(ws, m, { ok: true, results, by_user: await this._thirdPartyByUser(serial) });
    } catch (e) { this._rpcReply(ws, m, { ok: false, state: 'error', error: String((e && e.message) || e), results }); }
  }

  /** `pm path <pkg>` -> the APK files that make up the app (base + splits), or []. */
  async _apkPaths(serial, pkg) {
    try {
      const out = await this._adbLong(serial, ['shell', 'pm', 'path', pkg], 15000);
      return out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('package:')).map((l) => l.slice(8));
    } catch { return []; }
  }
  async _pkgVersion(serial, pkg) {
    try {
      const out = await this._adbLong(serial, ['shell', 'dumpsys', 'package', pkg], 20000);
      const vn = /versionName=(\S+)/.exec(out), vc = /versionCode=(\d+)/.exec(out);
      return { version_name: vn ? vn[1] : '', version_code: vc ? parseInt(vc[1], 10) : 0 };
    } catch { return { version_name: '', version_code: 0 }; }
  }
  /** adb pull with no 8s cap: a base APK can be 100+ MB. */
  _adbPull(serial, remote, local) {
    return new Promise((resolve, reject) => {
      const p = spawn(this.adbPath, ['-s', serial, 'pull', remote, local], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      if (p.stderr) p.stderr.on('data', (d) => { err += d.toString(); });
      p.on('error', reject);
      p.on('close', (code) => code === 0 ? resolve() : reject(new Error('adb pull exit ' + code + (err ? ': ' + err.trim() : ''))));
    });
  }
  /** PUT one local file to the backend (raw body). Node http/https, same as _download. */
  _upload(url, file, headers) {
    return new Promise((resolve, reject) => {
      let u; try { u = new URL(url); } catch (e) { return reject(e); }
      const size = fs.statSync(file).size;
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request(u, { method: 'PUT', headers: Object.assign({ 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': size }, headers || {}) }, (res) => {
        let body = ''; res.on('data', (c) => { body += c; });
        res.on('end', () => res.statusCode === 200 ? resolve(body) : reject(new Error('upload HTTP ' + res.statusCode + ' ' + body.slice(0, 200))));
      });
      req.on('error', reject);
      req.setTimeout(10 * 60 * 1000, () => req.destroy(new Error('upload timed out')));
      fs.createReadStream(file).pipe(req);
    });
  }

  /** export_app: pull an installed app's APK set off THIS phone and hand it to the backend, which
      stores it as a fleet app. {package, app_id}. Reply: files [{idx,name,size}] + version. */
  async exportApp(serial, m, ws) {
    const dev = this.devices[serial];
    const pkg = m && m.package, appId = m && String(m.app_id || '');
    if (!AgentCore._validPkg(pkg) || !/^[A-Za-z0-9_-]{6,80}$/.test(appId)) return this._rpcReply(ws, m, { ok: false, state: 'bad_request', error: 'package/app_id' });
    const tmp = path.join(os.tmpdir(), `pd_export_${appId}`);
    try {
      const paths = await this._apkPaths(serial, pkg);
      if (!paths.length) return this._rpcReply(ws, m, { ok: false, state: 'not_installed', error: `${pkg} is not on this phone` });
      fs.mkdirSync(tmp, { recursive: true });
      const token = dev && dev.token || (this._loadTokens()[serial] || {}).device_token || '';
      const files = [];
      this.emit('log', `export_app (${serial}) ${pkg}: ${paths.length} file(s)`);
      for (let idx = 0; idx < paths.length; idx++) {
        const name = path.basename(paths[idx]).replace(/[^\w.\-]/g, '_');
        const local = path.join(tmp, `${idx}_${name}`);
        await this._adbPull(serial, paths[idx], local);
        const size = fs.statSync(local).size;
        await this._upload(`${this.backend}/api/fleet-apps/${appId}/files/${idx}?token=${encodeURIComponent(token)}`, local, { 'X-File-Name': name });
        files.push({ idx, name, size });
        this.emit('log', `export_app ${pkg}: uploaded ${name} (${Math.round(size / 1048576)} MB)`);
      }
      const ver = await this._pkgVersion(serial, pkg);
      this._rpcReply(ws, m, { ok: true, files, ...ver });
    } catch (e) {
      this.emit('log', `export_app ${pkg} failed: ${(e && e.message) || e}`);
      this._rpcReply(ws, m, { ok: false, state: 'error', error: String((e && e.message) || e) });
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
  }

  /** The APK set for one fleet app, fetched ONCE per computer and shared by every phone on it
      (18 phones must not download the same 150 MB eighteen times). Files are checked by size. */
  async _fleetFiles(appId, files, token) {
    const dir = path.join(os.tmpdir(), `pd_fleet_${appId}`);
    fs.mkdirSync(dir, { recursive: true });
    const out = [];
    for (const f of files) {
      const local = path.join(dir, `${f.idx}_${String(f.name || 'part.apk').replace(/[^\w.\-]/g, '_')}`);
      let have = false; try { have = fs.statSync(local).size === f.size; } catch {}
      if (!have) await this._download(`${this.backend}/api/fleet-apps/${appId}/files/${f.idx}?token=${encodeURIComponent(token)}`, local, 15 * 60 * 1000);
      out.push(local);
    }
    try { fs.utimesSync(dir, new Date(), new Date()); } catch {}
    this._pruneFleetCache();
    return out;
  }
  _pruneFleetCache() {
    try {
      const t = os.tmpdir(), cutoff = Date.now() - 24 * 3600 * 1000;
      for (const n of fs.readdirSync(t)) {
        if (!n.startsWith('pd_fleet_')) continue;
        const p = path.join(t, n);
        try { if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true }); } catch {}
      }
    } catch {}
  }
  /** Serialise the heavy fleet jobs on this computer. */
  _fleetSerial(fn) {
    const run = (this._fleetQueue || Promise.resolve()).then(fn, fn);
    this._fleetQueue = run.catch(() => {});
    return run;
  }
  /** Is the app installed for every profile? -> { per_user: {uid: bool}, missing: [uid] } */
  async _installedPerUser(serial, pkg) {
    const users = await this._listUsersAsync(serial);
    const per_user = {}, missing = [];
    for (const u of users) {
      const ok = await this._pkgInstalledForUser(serial, u.id, pkg);
      per_user[u.id] = ok; if (!ok) missing.push(u.id);
    }
    return { per_user, missing };
  }

  /** install_app: {app_id, package, files:[{idx,name,size}]}. Download the APK set (once per PC),
      `adb install-multiple -r` (no --user => every existing profile), then verify each profile and
      `pm install-existing` any that was missed. Reply: state installed | partial | failed. */
  installApp(serial, m, ws) {
    return this._fleetSerial(() => this._installAppNow(serial, m, ws));
  }
  async _installAppNow(serial, m, ws) {
    const dev = this.devices[serial];
    const pkg = m && m.package, appId = m && String(m.app_id || '');
    const files = (m && Array.isArray(m.files)) ? m.files : [];
    const want = parseInt(m && m.version_code, 10) || 0;
    if (!AgentCore._validPkg(pkg) || !/^[A-Za-z0-9_-]{6,80}$/.test(appId) || !files.length) return this._rpcReply(ws, m, { ok: false, state: 'bad_request', error: 'package/app_id/files' });
    if (!dev) return this._rpcReply(ws, m, { ok: false, state: 'failed', error: 'phone not connected' });
    const token = dev.token || (this._loadTokens()[serial] || {}).device_token || '';
    const t0 = Date.now();
    const secs = () => Math.round((Date.now() - t0) / 1000);
    const finish = async (already) => {
      // Belt and braces: Android installs for all users without --user, but verify and repair.
      let { per_user, missing } = await this._installedPerUser(serial, pkg);
      for (const uid of missing) {
        try { await this._adbLong(serial, ['shell', 'pm', 'install-existing', '--user', String(uid), pkg], 30000); } catch {}
      }
      if (missing.length) ({ per_user, missing } = await this._installedPerUser(serial, pkg));
      try { dev._metaCache = null; } catch {}
      const ver = await this._pkgVersion(serial, pkg);
      const state = missing.length ? 'partial' : 'installed';
      this.emit('log', `install_app ${pkg}: ${state}${already ? ' (already had this version)' : ''} on ${Object.values(per_user).filter(Boolean).length}/${Object.keys(per_user).length} profiles in ${secs()}s`);
      this._rpcReply(ws, m, { ok: !missing.length, state, per_user, missing, ...ver, already: !!already, seconds: secs() });
    };
    try {
      // The phone already has exactly this version (the phone the app was copied from, a re-run after
      // a new profile was created, a VA who installed it by hand): no 110 MB push over a slow USB
      // tree, just make sure every profile has it. Seconds instead of minutes.
      if (want && (await this._pkgVersion(serial, pkg)).version_code === want) {
        this.emit('log', `install_app (${serial}) ${pkg}: already at version ${want}, checking profiles only`);
        return await finish(true);
      }
      const local = await this._fleetFiles(appId, files, token);
      this.emit('log', `install_app (${serial}) ${pkg}: ${local.length} file(s), installing`);
      // 25 min: ~45 s for a fresh install, but 8-13 min was seen when re-installing over an existing copy.
      const r = await this._adbLong(serial, ['install-multiple', '-r', ...local], INSTALL_LIMIT_MS).then((out) => ({ out }), (e) => ({ e }));
      if (r.e || !/Success/.test(r.out)) {
        const why = r.e ? AgentCore._adbWhy(r.e, INSTALL_LIMIT_MS) : AgentCore._adbWhy(new Error(r.out), 0);
        this.emit('log', `install_app ${pkg} FAILED after ${secs()}s: ${why}`);
        return this._rpcReply(ws, m, { ok: false, state: 'failed', error: why.slice(0, 300), seconds: secs() });
      }
      await finish(false);
    } catch (e) {
      this.emit('log', `install_app ${pkg} error: ${(e && e.message) || e}`);
      this._rpcReply(ws, m, { ok: false, state: 'failed', error: AgentCore._adbWhy(e, 0).slice(0, 300), seconds: secs() });
    }
  }

  /** uninstall_app: {package}. `pm uninstall` without --user removes it for every profile. */
  uninstallApp(serial, m, ws) {
    return this._fleetSerial(() => this._uninstallAppNow(serial, m, ws));
  }
  async _uninstallAppNow(serial, m, ws) {
    const pkg = m && m.package;
    if (!AgentCore._validPkg(pkg)) return this._rpcReply(ws, m, { ok: false, state: 'bad_request', error: 'package' });
    try {
      if (!(await this._apkPaths(serial, pkg)).length) return this._rpcReply(ws, m, { ok: true, state: 'absent' });
      const out = await this._adbLong(serial, ['shell', 'pm', 'uninstall', pkg], 120000).catch((e) => String((e && e.message) || e));
      const gone = !(await this._apkPaths(serial, pkg)).length;
      try { this.devices[serial]._metaCache = null; } catch {}
      this.emit('log', `uninstall_app (${serial}) ${pkg}: ${gone ? 'removed' : 'FAILED ' + out}`);
      this._rpcReply(ws, m, gone ? { ok: true, state: 'removed' } : { ok: false, state: 'failed', error: String(out || 'uninstall failed').split('\n').pop().slice(0, 300) });
    } catch (e) { this._rpcReply(ws, m, { ok: false, state: 'failed', error: String((e && e.message) || e).slice(0, 300) }); }
  }

  /** update_now: the dashboard asks this computer to install a downloaded agent update (restart) or,
      if none is downloaded yet, to check for one right now instead of at the next 30-minute tick.
      The decision lives in main.js (it owns electron-updater); core only relays. */
  updateNow(serial, m, ws) {
    let answered = false;
    const reply = (r) => { if (!answered) { answered = true; this._rpcReply(ws, m, r); } };
    if (this.listenerCount('update_now') === 0) return reply({ ok: false, state: 'unsupported', version: this.appVersion || '' });
    this.emit('update_now', { reply, version: this.appVersion || '' });
    setTimeout(() => reply({ ok: false, state: 'no_answer', version: this.appVersion || '' }), 15000);
  }

  _adbPush(serial, local, remote) {
    return new Promise((resolve, reject) => {
      const p = spawn(this.adbPath, ['-s', serial, 'push', local, remote], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      if (p.stderr) p.stderr.on('data', (d) => { err += d.toString(); });
      p.on('error', reject);
      p.on('close', (code) => code === 0 ? resolve()
        : reject(new Error('adb push exit ' + code + (err ? ': ' + err.trim() : ''))));
    });
  }
  /** Land one file in DCIM/Camera of the target profile at full quality, then make it visible.
      The method depends on which Android user owns that gallery:
        - main / user 0: adb's shell already lives in that user, so a direct push + media scan works.
        - a secondary profile: /storage/emulated/<uid> is a per-user mount the shell cannot reach - a
          direct push dies with "stat failed: Permission denied". With root we cp in as su (root sees
          every user's mount); without root we go through that user's MediaStore via `content`, which
          IS permitted cross-user for the shell uid. Returns a short location string for logging. */
  async _pushToGallery(serial, local, name, uid) {
    if (!uid || uid === 0) {
      const dest = '/sdcard/DCIM/Camera';
      try { await this._adbAsync(['-s', serial, 'shell', 'mkdir', '-p', dest]); } catch {}
      await this._adbPush(serial, local, `${dest}/${name}`);
      try {
        await this._adbAsync(['-s', serial, 'shell', 'am', 'broadcast',
          '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${dest}/${name}`]);
      } catch {}
      return `${dest}/${name}`;
    }
    try { await this._adbAsync(['-s', serial, 'shell', 'am', 'start-user', String(uid)]); } catch {}   // provider must be up
    return (await this._hasRootAsync(serial))
      ? this._pushToGalleryRoot(serial, local, name, uid)
      : this._pushToGalleryMediaStore(serial, local, name, uid);
  }
  /** Rooted path: stage in a shell-writable dir, su-cp into the secondary user's DCIM (FUSE synthesizes
      app-readable ownership on the copy), then scan it into that user's MediaStore. */
  async _pushToGalleryRoot(serial, local, name, uid) {
    const dest = `/storage/emulated/${uid}/DCIM/Camera`;
    const staged = `/data/local/tmp/pd_${uid}_${name.replace(/[^\w.\-]/g, '_')}`;
    await this._adbPush(serial, local, staged);
    try {
      const inner = `mkdir -p '${dest}' && cp '${staged}' '${dest}/${name}'`;
      await this._adbAsync(['-s', serial, 'shell', `${this.suPrefix} "${inner}"`]);
      try { await this._adbAsync(['-s', serial, 'shell', `${this.suPrefix} "cmd media scan '${dest}/${name}'"`]); }
      catch {
        try { await this._adbAsync(['-s', serial, 'shell', 'am', 'broadcast', '--user', String(uid),
          '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${dest}/${name}`]); } catch {}
      }
    } finally {
      try { await this._adbAsync(['-s', serial, 'shell', 'rm', '-f', staged]); } catch {}
    }
    return `${dest}/${name} (user ${uid}, root)`;
  }
  /** Non-root path: create a row in the secondary user's MediaStore and stream the bytes into it. The
      byte redirect runs on-device (from a staged tmp file) so the adb-shell PTY can't corrupt binary
      data, and the write uses the uncapped shell since a large video can exceed the 8s _adb timeout. */
  async _pushToGalleryMediaStore(serial, local, name, uid) {
    const isVideo = /\.(mp4|mov|m4v|3gp|mkv|webm|avi)$/i.test(name);
    const coll = isVideo ? 'content://media/external/video/media'
                         : 'content://media/external/images/media';
    const staged = `/data/local/tmp/pd_${uid}_${name.replace(/[^\w.\-]/g, '_')}`;
    await this._adbPush(serial, local, staged);
    try {
      // Build ONE remote command string with each value wrapped in device-shell single quotes.
      // adb shell concatenates argv into a string the phone's /system/bin/sh re-parses, which
      // strips bare quotes and splits on spaces - so a filename with a space, or the SQL literal
      // in the query below, arrives mangled unless we quote it for that shell ourselves.
      const insertCmd = `content insert --user ${uid} --uri ${coll}`
        + ` --bind ${this._shq('_display_name:s:' + name)}`
        + ` --bind ${this._shq('mime_type:s:' + this._mimeFor(name, isVideo))}`
        + ` --bind ${this._shq('relative_path:s:DCIM/Camera/')}`;
      await this._adbAsync(['-s', serial, 'shell', insertCmd]);
      const id = await this._mediaStoreId(serial, coll, name, uid);
      if (id == null) throw new Error('MediaStore row not found after insert');
      await this._adbShellLong(serial, `content write --user ${uid} --uri ${coll}/${id} < '${staged}'`);
      return `${coll}/${id} (user ${uid}, mediastore)`;
    } finally {
      try { await this._adbAsync(['-s', serial, 'shell', 'rm', '-f', staged]); } catch {}
    }
  }
  /** Single-quote a value for the phone's /system/bin/sh. adb shell joins argv into one string
      that the device shell re-parses, so any value carrying a space or an SQL quote must be quoted
      for THAT shell or it gets split / stripped before `content` ever sees it. */
  _shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
  /** Newest MediaStore _id for a display name in a given user - the row we just inserted (sort DESC,
      first row wins). Returns null if the query finds nothing.

      The --where value is an SQL string literal (its own single quotes), and it must survive the
      phone's shell intact - the earlier version passed it unquoted, the device shell dropped the
      quotes, and `content` got `_display_name=NAME.jpeg` (a bare token, not a string), matched
      nothing, and every secondary-profile upload failed with "row not found after insert". */
  async _mediaStoreId(serial, coll, name, uid) {
    const where = `_display_name='${String(name).replace(/'/g, "''")}'`;
    try {
      const cmd = `content query --user ${uid} --uri ${coll} --projection _id`
        + ` --where ${this._shq(where)} --sort ${this._shq('_id DESC')}`;
      const out = await this._adbAsync(['-s', serial, 'shell', cmd]);
      const m = /_id=(\d+)/.exec(out);
      return m ? m[1] : null;
    } catch { return null; }
  }
  _mimeFor(name, isVideo) {
    const ext = (String(name).split('.').pop() || '').toLowerCase();
    const map = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
      webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
      mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/mp4', '3gp': 'video/3gpp',
      mkv: 'video/x-matroska', webm: 'video/webm', avi: 'video/x-msvideo' };
    return map[ext] || (isVideo ? 'video/mp4' : 'image/jpeg');
  }
  /** adb shell for one command string with no 8s cap (mirrors _adbPush's spawn). */
  _adbShellLong(serial, cmd) {
    return new Promise((resolve, reject) => {
      const p = spawn(this.adbPath, ['-s', serial, 'shell', cmd], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      if (p.stderr) p.stderr.on('data', (d) => { err += d.toString(); });
      p.on('error', reject);
      p.on('close', (code) => code === 0 ? resolve()
        : reject(new Error('adb shell exit ' + code + (err ? ': ' + err.trim() : ''))));
    });
  }
  /** Raw `pm list users` parse (no rename overlay) - used to verify on-phone renames. */
  _parseUsers(serial) {
    try {
      const out = this._adb(['-s', serial, 'shell', 'pm', 'list', 'users']);
      const users = [];
      out.split('\n').forEach((l) => { const m = /UserInfo\{(\d+):([^:]*):/.exec(l); if (m) users.push({ id: parseInt(m[1], 10), name: (m[2] || ('Profile ' + m[1])).trim() }); });
      return users;
    } catch { return []; }
  }
  // ---- token store: agent.json = { devices: { serial: { device_token, name } } }
  _loadTokens() {
    let raw; try { raw = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8')); } catch { return {}; }
    if (raw && raw.devices) return raw.devices;
    if (raw && raw.device_token) {   // migrate old single-device format -> assign to the first ready phone
      const r = this.detectAll().find((d) => d.state === 'ready');
      if (r) { const m = { [r.serial]: { device_token: raw.device_token, name: 'Phone' } }; this._saveTokens(m); return m; }
    }
    return {};
  }
  _saveTokens(map) { try { fs.writeFileSync(this.tokenFile, JSON.stringify({ devices: map }, null, 2)); } catch (e) { this.emit('log', 'token save failed: ' + e); } }

  // ---- detection (fast: one `adb devices` call; getprop only when pairing)
  _deviceInfo(serial) {
    const model = this._getprop(serial, 'ro.product.model');
    return { brand: this._getprop(serial, 'ro.product.brand'), model, android: this._getprop(serial, 'ro.build.version.release'), name: model || 'Phone' };
  }
  firstUnpairedReady() { const t = this._loadTokens(); return this.detectAll().find((d) => d.state === 'ready' && !t[d.serial]) || null; }

  /** Persist the dashboard-assigned name + list position the backend pushed down, so the owner's
      app shows the SAME label and order the manager sees - making each physical phone identifiable.
      The 2s status poll redraws the wizard, so no explicit UI nudge is needed. */
  setLabel(serial, m) {
    const tokens = this._loadTokens();
    const entry = tokens[serial];
    if (!entry) return;   // not a phone this computer owns
    if (typeof m.name === 'string' && m.name.trim()) entry.name = m.name.trim().slice(0, 40);
    if (Number.isFinite(m.position)) entry.position = m.position;
    this._saveTokens(tokens);
    this.emit('log', `label set for ${serial}: "${entry.name}"${Number.isFinite(entry.position) ? ' pos ' + entry.position : ''}`);
  }

  /** Snapshot for the wizard: phones (plugged + paired) with paired/online flags + counts,
      ordered by the manager's dashboard position (unset positions sink to the bottom). */
  status() {
    const tokens = this._loadTokens();
    const seen = {};
    const phones = this.detectAll().map((d) => {
      seen[d.serial] = true;
      const t = tokens[d.serial] || {};
      return { serial: d.serial, state: d.state, name: t.name || 'Phone', position: t.position,
        paired: !!tokens[d.serial], online: !!(this.devices[d.serial] && this.devices[d.serial].online) };
    });
    Object.keys(tokens).forEach((serial) => {   // paired but not currently plugged in
      if (!seen[serial]) phones.push({ serial, state: 'absent', name: tokens[serial].name || 'Phone',
        position: tokens[serial].position, paired: true,
        online: !!(this.devices[serial] && this.devices[serial].online) });
    });
    const pos = (p) => (Number.isFinite(p.position) ? p.position : 1e9);
    phones.sort((a, b) => pos(a) - pos(b) || String(a.name).localeCompare(String(b.name)));
    return { phones, pairedCount: Object.keys(tokens).length, max: this.maxDevices };
  }

  // ---- shared ws-scrcpy (ONE process serves every phone)
  /** Respawn ws-scrcpy after a crash/error, with exponential backoff so a crash-looping process
      can't peg the CPU (or re-run the pkill sweep) every 2s. Both the 'exit' and 'error' handlers
      funnel here; `gone` guards against them both firing for the same process (double-respawn). */
  _respawnWsScrcpy() {
    this._wsStarted = false; this._wsProc = null;
    if (this._stopped) return;        // app is quitting - don't bring it back
    const delay = this._wsBackoff;
    this._wsBackoff = Math.min(this._wsBackoff * 2, 30000);
    this.emit('log', `ws-scrcpy down; respawning in ${delay}ms`);
    this._wsRespawnTimer = setTimeout(() => this.startWsScrcpy(), delay);
  }
  startWsScrcpy() {
    if (this._stopped) return;
    if (this._wsStarted && this._wsProc) return;
    this._wsStarted = true;
    // clear orphaned scrcpy-server on each plugged phone (else its socket stays bound -> no video).
    // Fire-and-forget (NOT execFileSync) so a slow/hung adb here can't freeze the main thread on every
    // respawn; ws-scrcpy tolerates a still-bound socket briefly and the next cycle clears it.
    this.detectAll().forEach((d) => {
      try {
        const p = spawn(this.adbPath, ['-s', d.serial, 'shell', 'pkill', '-f', 'scrcpy'], { stdio: 'ignore' });
        p.on('error', () => {});   // an unhandled spawn 'error' would otherwise throw
      } catch {}
    });
    const adbDir = path.dirname(this.adbPath);
    const env = { ...process.env, ...this.runAsNodeEnv, WS_SCRCPY_PATHNAME: '/stream/', ADB_PATH: this.adbPath };
    const existingPath = env.PATH || env.Path || ''; delete env.PATH; delete env.Path;
    env.PATH = adbDir + path.delimiter + existingPath;
    const proc = spawn(this.nodeBin, ['index.js'], { cwd: this.wsScrcpyDist, env });
    this._wsProc = proc;
    let gone = false;                  // ensure exit/error trigger at most one respawn
    let stableTimer = null;
    const pipe = (s) => s && s.on('data', (d) => this.emit('log', '[ws-scrcpy] ' + String(d).trimEnd()));
    pipe(proc.stdout); pipe(proc.stderr);
    // If it stays up for 30s, treat the launch as healthy and reset the backoff to 1s.
    stableTimer = setTimeout(() => { this._wsBackoff = 1000; }, 30000);
    proc.on('error', (e) => {
      if (gone) return; gone = true; clearTimeout(stableTimer);
      this.emit('log', `ws-scrcpy spawn error: ${(e && e.message) || e}`);
      this._respawnWsScrcpy();
    });
    proc.on('exit', (c) => {
      if (gone) return; gone = true; clearTimeout(stableTimer);
      this.emit('log', `ws-scrcpy exited (${c})`);
      this._respawnWsScrcpy();
    });
    this.emit('log', `ws-scrcpy launched on :${this.wsScrcpyPort} (adbDir=${adbDir})`);
  }

  async pair(code, info) {
    this.emit('log', `pairing (code ${code}) at ${this.backend} ...`);
    const r = await postJson(`${this.backend}/api/devices/pair`, { code, ...info });
    if (!r.ok) throw new Error(`Pairing failed (${r.status}). Check the code and try again.`);
    this.emit('log', 'paired OK');
    return r.json();
  }

  /** Keep connections in sync with what's plugged in: connect plugged+paired phones, drop unplugged ones. */
  reconcile() {
    this._refreshDevices();   // async; detectAll() below reads the cache it keeps warm
    this.startWsScrcpy();
    this._startUplinkProbes();
    this._startAirplaneWatchdog();
    const tokens = this._loadTokens();
    const plugged = {}; this.detectAll().forEach((d) => { if (d.state === 'ready') plugged[d.serial] = true; });
    Object.keys(tokens).forEach((serial) => {
      const dev = this.devices[serial];
      const connected = dev && dev.ws && dev.ws.readyState <= 1;   // CONNECTING(0) or OPEN(1)
      if (plugged[serial] && !connected) this.connectHome(serial, tokens[serial].device_token);
    });
    // Unplugged -> stop reconnecting + go offline. Debounced (v0.5.4): a phone must be missing from
    // TWO consecutive scans (>= 4 s) before it is dropped. A USB hiccup makes a Pixel vanish from
    // `adb devices` (or show "offline") for a single scan; dropping it on that costs a full
    // reconnect, which the dashboard shows as a disconnect and which re-applies the charge policy.
    Object.keys(this.devices).forEach((serial) => {
      const dev = this.devices[serial];
      if (plugged[serial]) { dev.missedScans = 0; return; }
      dev.missedScans = (dev.missedScans || 0) + 1;
      if (dev.missedScans < 2) return;
      const row = this.detectAll().find((d) => d.serial === serial);
      this.emit('log', `${serial}: ${row ? 'adb reports it "' + row.state + '"' : 'gone from adb devices'} for ${dev.missedScans} scans - dropping (USB cable/hub?)`);
      this._dropDevice(serial);
    });
    // v0.5.19: a known phone that is stuck (offline / unauthorized / gone) is tried again by itself.
    // observe() is bookkeeping on the cached scan; tick() starts at most one async, time-limited try.
    // v0.5.21: a phone adb lists as "device" that does not answer counts as stuck too ('unresponsive').
    try {
      const rows = this.detectAll().map((d) => (d.state === 'ready' && this._adbState(d.serial).state === 'unresponsive'
        ? { serial: d.serial, state: 'unresponsive' } : d));
      const r = this._recoveryMgr(); r.observe(rows); r.tick();
    } catch (e) { this.emit('log', 'self-recovery: ' + ((e && e.message) || e)); }
  }

  // ---- self-recovery of stuck phones (v0.5.19, src/recovery.js) -----------------------------------
  recoverySettings() {
    const now = Date.now();
    if (!this._recSettings || now - this._recSettingsAt > 10000) {
      this._recSettings = recovery.loadSettings(this.settingsFile);
      this._recSettingsAt = now;
    }
    return this._recSettings;
  }
  /** The owner's app ticks / unticks the two switches (main.js IPC). Returns the settings now in force. */
  setRecoverySettings(s) {
    const cur = recovery.loadSettings(this.settingsFile, {});
    const next = { self_recovery: s && typeof s.self_recovery === 'boolean' ? s.self_recovery : cur.self_recovery,
                   usb_reset: s && typeof s.usb_reset === 'boolean' ? s.usb_reset : cur.usb_reset };
    if (this.settingsFile) { try { recovery.saveSettings(this.settingsFile, next); } catch (e) { this.emit('log', 'settings save failed: ' + e); } }
    this._recSettings = null;
    this._hostCache = null;
    this.emit('log', `self-recovery settings: recovery ${next.self_recovery ? 'on' : 'off'}, USB reset ${next.usb_reset ? 'on' : 'off'}`);
    return this.recoverySettings();
  }
  _jobsRunning() {
    if (this._posting && this._posting.size) return true;
    if (this._checking && this._checking.size) return true;
    return Object.values(this._switches || {}).some((st) => st && (st.running || st.next));
  }
  _recoveryMgr() {
    if (this._recovery) return this._recovery;
    const self = this;
    this._recovery = new recovery.Recovery({
      adb: (args, t) => self._adbAsync(args, t),
      scan: () => self._adbAsync(['devices']).then((out) => { const rows = self._rowsToDevices(out); self._deviceCache = rows; return rows; }),
      paired: () => Object.keys(self._loadTokens()),
      streamsOpen: () => self._openTunnels || 0,
      jobsRunning: () => self._jobsRunning(),
      settings: () => self.recoverySettings(),
      report: (e) => self._reportRecovery(e),
      log: (line) => self.emit('log', line),
      afterKill: () => { self._killWsScrcpy(); self.startWsScrcpy(); },   // its adb client died with the server
      run: (cmd, args, t) => new Promise((resolve) => {
        try {
          execFile(cmd, args, { encoding: 'utf8', timeout: t, windowsHide: true }, (err, so, se) => {
            resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: String(so || '') + String(se || '') });
          });
        } catch (e) { resolve({ code: -1, out: String((e && e.message) || e) }); }
      }),
      now: () => Date.now(),
      platform: process.platform,
      probe: (serial) => self._probe(serial),                         // v0.5.21: does a real command answer?
      uhubctl: () => recovery.findUhubctl(),                           // v0.5.21: Mac / Linux USB power cycle
    });
    return this._recovery;
  }
  /** v0.5.21, the website's "Power-cycle USB" button. It may arrive over ANY phone of this computer (the
      stuck phone's own socket can be gone), so it names the phone by serial - only a phone paired with
      THIS computer is ever touched. */
  async usbPowerCycle(serial, m, ws) {
    const target = String((m && m.serial) || serial || '');
    if (!target || !this._loadTokens()[target]) {
      return this._rpcReply(ws, m, { ok: false, state: 'unknown_phone', error: 'that phone is not paired with this computer' });
    }
    this.emit('log', `USB power cycle (${target}) asked from the website`);
    const r = await this._recoveryMgr().manualUsbReset(target);
    this.emit('log', `USB power cycle (${target}): ${r.ok ? 'back' : r.state} - ${r.detail}`);
    this._rpcReply(ws, m, { ok: !!r.ok, state: r.state, detail: r.detail, error: r.ok ? '' : r.detail });
  }
  /** A recovery report goes to the server as {op: 'recovery'} over ANY open phone-home socket of this
      computer (the stuck phone's own socket is gone). With none open (every phone down) the reports
      wait - at most 50 - and go out with the first socket that opens. */
  _reportRecovery(e) {
    const name = ((this._loadTokens()[e.serial] || {}).name) || '';
    this._recoveryOutbox.push({ ...e, name });
    if (this._recoveryOutbox.length > 50) this._recoveryOutbox.splice(0, this._recoveryOutbox.length - 50);
    this._flushRecovery();
  }
  _flushRecovery() {
    const box = this._recoveryOutbox || [];
    if (!box.length) return;
    const dev = Object.values(this.devices || {}).find((d) => d && d.ws && d.ws.readyState === 1);
    if (!dev) return;
    while (box.length) {
      try { dev.ws.send(JSON.stringify({ op: 'recovery', data: box[0] })); } catch { return; }
      box.shift();
    }
  }

  /** Pair the first plugged-in UNPAIRED phone with a code, then bring it online. */
  async addPhone(code) {
    this.startWsScrcpy();
    const tokens = this._loadTokens();
    if (Object.keys(tokens).length >= this.maxDevices) throw new Error(`You've reached the ${this.maxDevices}-phone limit.`);
    const d = this.firstUnpairedReady();
    if (!d) throw new Error('No new phone detected. Plug it in and tap "Allow" on the phone.');
    const info = this._deviceInfo(d.serial);
    const res = await this.pair(code, {
      serial: d.serial, brand: info.brand, model: info.model, android_version: info.android, name: info.name,
      os: process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux',
    });
    tokens[d.serial] = { device_token: res.device_token, name: info.name };
    this._saveTokens(tokens);
    this.connectHome(d.serial, res.device_token);
    return { serial: d.serial, name: info.name };
  }

  connectHome(serial, token) {
    const dev = this.devices[serial] = this.devices[serial] || { backoff: 1000 };
    // One phone-home socket per phone. Cancel any pending reconnect (the close handler and the 2s
    // reconcile() both try to reconnect a dropped phone - without this they race and we end up with
    // two live sockets + an orphaned heartbeat interval that never gets cleared).
    clearTimeout(dev.reconnectTimer); dev.reconnectTimer = null;
    if (dev.ws && dev.ws.readyState <= 1 && dev.token === token) return;   // already connecting/open
    // Re-pairing a phone whose socket is still live (token changed): tear the old one down first, else
    // it leaks - the stale socket lingers and its heartbeat/ping intervals get orphaned (overwritten
    // by the new socket's 'open' handler) and run forever.
    if (dev.ws) { try { clearTimeout(dev.hbStart); } catch {} try { clearInterval(dev.hb); } catch {} try { clearInterval(dev.ping); } catch {} try { dev.ws.close(); } catch {} }
    dev.token = token;
    const ws = new WebSocket(`${this.wsBase}/ws/agent?token=${encodeURIComponent(token)}`);
    dev.ws = ws;
    ws.addEventListener('open', () => {
      dev.backoff = 1000; dev.online = true;
      this.emit('status', { serial, state: 'online' });
      const sendMeta = (full) => {
        // Async: _metaPayload's synchronous adb calls used to stall every phone's video (see _adbAsync).
        this._inTurn(() => (ws.readyState === 1 ? this._metaPayloadAsync(serial, full) : null))
          .then((data) => { try { if (data) ws.send(JSON.stringify({ op: 'meta', data })); } catch {} })
          .catch(() => {});
      };
      sendMeta(true);                       // first beat: full (battery + fresh user list)
      this._flushRecovery();                // v0.5.19: recovery reports that waited for an open socket
      // Re-apply any saved charge limit (the backend also re-pushes set_charge_policy on connect;
      // doing it here too means the limit holds even if that message is missed).
      try {
        const saved = (this._loadTokens()[serial] || {}).chargePolicy;
        if (saved) { dev.chargePolicy = saved; this._inTurn(() => this._applyChargePolicy(serial)).catch(() => {}); }
      } catch {}
      let beat = 0;
      // Battery every 30s (it is a dashboard number, not telemetry), full profile list every 60s.
      // The random offset matters: all 18 phones connect within a second of each other at startup, so
      // without it every poll lands in the same instant and they queue behind one another on the USB
      // tree. Spreading them turns one big periodic hit into a thin trickle.
      const HB_MS = 30000;
      dev.hbStart = setTimeout(() => {
        sendMeta(false);
        dev.hb = setInterval(() => { beat = (beat + 1) % 2; sendMeta(beat === 0); }, HB_MS);
      }, Math.floor(Math.random() * HB_MS));
      // Liveness watchdog. A half-open link (router/NAT drop, wifi blip) leaves a ZOMBIE socket: the
      // agent keeps "sending" into a dead pipe, the dashboard still shows the phone ONLINE, and the OS
      // doesn't surface the dead socket for ~15 min (TCP's default give-up). Ping every 15s and treat
      // ANY inbound frame (pong or a real message) as proof of life; after ~45s of total silence,
      // recycle the socket now and let the close handler reconnect. The pings also keep NAT mappings
      // warm, which prevents many of these drops in the first place. (Only the `ws` package exposes
      // control frames; the browser/undici WebSocket doesn't, so we feature-detect.)
      if (typeof ws.ping === 'function') {
        dev.alive = true; let gotPong = false, missed = 0;
        ws.on('pong', () => { gotPong = true; dev.alive = true; });   // server replied -> it speaks ping/pong
        ws.addEventListener('message', () => { dev.alive = true; });  // any real frame also proves life
        dev.ping = setInterval(() => {
          if (dev.alive) { dev.alive = false; missed = 0; }
          // Only recycle on silence once we KNOW this server answers pings (avoids a reconnect storm if
          // it never does); short-circuit keeps `missed` at 0 until then.
          else if (gotPong && ++missed >= 3) {                        // ~45s of total silence -> dead
            this.emit('log', `${serial}: no reply for ~45s, recycling dead socket`);
            try { ws.terminate ? ws.terminate() : ws.close(); } catch {}
            return;
          }
          try { ws.ping(); } catch {}
        }, 15000);
      }
    });
    ws.addEventListener('message', (e) => {
      let m = {}; try { m = JSON.parse(typeof e.data === 'string' ? e.data : ''); } catch {}
      if (m.op === 'open_stream') this.openTunnel(serial, token, m.stream_id, m.query, m.watch === false);
      else if (m.op === 'switch_user') this.switchUser(serial, m.user_id, ws);
      else if (m.op === 'rename_user') this.renameUser(serial, m.user_id, m.name, ws);
      else if (m.op === 'unpair') this.unpair(serial);
      else if (m.op === 'refresh') this.refreshOne(serial);   // VA pressed "Refresh phone" on ONE phone's row
      else if (m.op === 'usb_power_cycle') this.usbPowerCycle(serial, m, ws).catch(() => {});   // v0.5.21: website button
      else if (m.op === 'set_charge_policy') this.setChargePolicy(serial, m, ws);   // battery charge limit
      else if (m.op === 'create_profiles') this.createProfiles(serial, m.count, m.package, m.name_prefix, ws, m.packages);
      else if (m.op === 'upload_media') this.uploadMedia(serial, m, ws);   // push photos/videos to the gallery
      else if (m.op === 'set_label') this.setLabel(serial, m);   // dashboard name/order -> owner app
      // Fleet apps (v0.5.6): install/remove an app in every profile, driven from the dashboard.
      else if (m.op === 'list_apps') this.listApps(serial, m, ws);
      else if (m.op === 'profile_status') this.profileStatus(serial, m, ws);   // v0.5.11 read-only per-profile check
      else if (m.op === 'install_apps') this.installApps(serial, m, ws);
      else if (m.op === 'export_app') this.exportApp(serial, m, ws);
      else if (m.op === 'install_app') this.installApp(serial, m, ws);
      else if (m.op === 'uninstall_app') this.uninstallApp(serial, m, ws);
      else if (m.op === 'update_now') this.updateNow(serial, m, ws);
      // Account monitoring + shortcuts (request/response over this same socket; reply carries request_id).
      else if (m.op === 'check_apps_installed') this.checkAppsInstalled(serial, m, ws);
      else if (m.op === 'launch_app') this.launchApp(serial, m, ws);
      else if (m.op === 'open_url') this.openUrl(serial, m, ws);
      else if (m.op === 'check_account_status') this.checkAccountStatus(serial, m, ws);
      else if (m.op === 'ig_diagnostic') this.igDiagnostic(serial, m, ws);   // Phase-1 remote diagnostic
      // Scheduled posting (v0.5.9): the backend's planner sends one post at a time per phone.
      else if (m.op === 'ig_post') this.igPost(serial, m, ws);              // switch profile, drop the clip in, share it
      else if (m.op === 'ig_whoami') this.igWhoami(serial, m, ws);          // which account is logged in, in this profile
      else if (m.op === 'ig_check') this.igCheck(serial, m, ws);            // v0.5.15: the daily account check of one profile (accounts, numbers, Insights)
      else if (m.op === 'ig_engage') this.igEngage(serial, m, ws);          // v0.5.22: the engagement runner - one USA target visit (follow, like)
      // Account creation (v0.5.23): the backend's igcreate runner sends ONE phase at a time -
      // start (phone number), finish (code/password/name/username), creator, photo.
      else if (m.op === 'ig_signup_start') this.igSignupPhase(serial, m, ws, 'start');
      else if (m.op === 'ig_signup_finish') this.igSignupPhase(serial, m, ws, 'finish');
      else if (m.op === 'ig_signup_creator') this.igSignupPhase(serial, m, ws, 'creator');
      else if (m.op === 'ig_signup_photo') this.igSignupPhase(serial, m, ws, 'photo');
      // Threads setup (v0.5.24): the backend's thlogin runner sends one op per profile.
      else if (m.op === 'th_login') this.thLogin(serial, m, ws);
      // Physical device controls (real, deterministic: PhoneDesk button -> here -> adb -> phone).
      else if (m.op === 'input_key') this.inputKey(serial, m, ws);        // Power/Vol/Back/Home/Recent...
      else if (m.op === 'input_text') this.inputText(serial, m, ws);      // keyboard text into the focused field
      else if (m.op === 'screenshot') this.screenshot(serial, m, ws);     // adb screencap -> PNG back to the VA
      else if (m.op === 'ui_dump') this.uiDumpOp(serial, m, ws);          // v0.5.14: the screen's elements (CLI/MCP read_screen)
      else if (m.op === 'input_tap') this.inputTap(serial, m, ws);        // tap at device coords (WebRTC video)
      else if (m.op === 'input_swipe') this.inputSwipe(serial, m, ws);    // swipe/drag/scroll at device coords
      // WebRTC video (POC, per-device flag on the backend). Signaling only rides this socket; SRTP
      // media goes agent <-> (coturn) <-> browser directly. See src/webrtc.js.
      else if (m.op === 'open_webrtc' || m.op === 'rtc_answer' || m.op === 'rtc_ice' || m.op === 'close_webrtc') {
        // Isolated: any error loading/handling WebRTC stays here — never breaks the agent, other
        // phones, or legacy streaming (spec §5). WebRTC is off by default; this only runs for the
        // opt-in test device the backend allows.
        try {
          const wrtc = require('./webrtc');
          if (m.op === 'open_webrtc') wrtc.open(this, ws, serial, m);
          else if (m.op === 'rtc_answer') wrtc.answer(this, m);
          else if (m.op === 'rtc_ice') wrtc.ice(this, m);
          else wrtc.close(this, m);
        } catch (e) { this.emit('log', '[webrtc] dispatch error (isolated): ' + (e && e.message)); }
      }
    });
    ws.addEventListener('close', (e) => {
      clearTimeout(dev.hbStart); clearInterval(dev.hb); clearInterval(dev.ping); dev.online = false;
      if (e && e.code === 4401) {            // token revoked (phone deleted on the website) - forget it
        this.emit('log', `token rejected for ${serial}; unpairing locally`);
        this.unpair(serial);
        return;
      }
      dev.backoff = Math.min((dev.backoff || 1000) * 2, 30000);
      const owned = this.devices[serial] === dev;   // false after _dropDevice: reconcile() decides, not this timer
      this.emit('log', `${serial}: phone-home socket closed (code ${(e && e.code) || '?'}) - ${owned ? 'reconnecting in ' + dev.backoff + ' ms' : 'dropped by this app (unplug/refresh/unpair)'}`);
      this.emit('status', { serial, state: 'reconnecting' });
      dev.reconnectTimer = setTimeout(() => { if (this.devices[serial] && this.devices[serial].token === token) this.connectHome(serial, token); }, dev.backoff);
    });
    ws.addEventListener('error', () => { try { ws.close(); } catch {} });
  }

  /** Manual refresh of ONE phone (the row the VA clicked on the website): reconnect just that
      phone so the rest of the fleet stays live. reconcile() reconnects the dropped phone and
      leaves already-connected phones untouched, and it won't restart the shared ws-scrcpy or the
      adb server (those are fleet-wide - killing them is what used to disconnect every phone). */
  refreshOne(serial) {
    if (!serial || !this.devices[serial]) return;
    this.emit('log', `manual refresh (${serial}): reconnecting this phone only`);
    this._dropDevice(serial);
    this.reconcile();
  }

  /** Manual refresh: drop every connection, restart adb + ws-scrcpy, reconnect from scratch.
      Fixes the "phone just won't connect" moods without restarting the whole app. */
  refreshAll() {
    this.emit('log', 'manual refresh: restarting adb + ws-scrcpy and reconnecting everything');
    Object.keys(this.devices).forEach((serial) => this._dropDevice(serial));   // close handler can't reconnect a deleted entry
    this._killWsScrcpy();
    try { this._adb(['kill-server']); } catch {}   // next adb call auto-starts a fresh daemon
    this.reconcile();
  }

  /** Kill the shared ws-scrcpy without triggering its respawn (we either restart it ourselves or quit). */
  _killWsScrcpy() {
    try { clearTimeout(this._wsRespawnTimer); } catch {}
    this._wsRespawnTimer = null;
    try {
      if (this._wsProc) { this._wsProc.removeAllListeners('exit'); this._wsProc.removeAllListeners('error'); this._wsProc.kill(); }
    } catch {}
    this._wsProc = null; this._wsStarted = false; this._wsBackoff = 1000;
  }

  /** App is quitting: stop every phone-home socket + its timers and kill ws-scrcpy, so we don't leave
      orphan node/adb children (and a scrcpy-server bound on the phone) behind across auto-update restarts. */
  shutdown() {
    this.emit('log', 'shutdown: closing sockets and killing ws-scrcpy');
    this._stopped = true;             // block any pending/future respawn
    try { clearInterval(this._uplinkTimer); } catch {}
    this._uplinkTimer = null;
    try { clearInterval(this._airplaneWatchdogTimer); } catch {}
    this._airplaneWatchdogTimer = null;
    Object.keys(this.devices).forEach((serial) => this._dropDevice(serial));
    this._killWsScrcpy();
  }

  /** Reset: forget EVERY pairing on this computer (deletes the saved token file). The escape hatch
      when a phone is stuck after being removed on the website - phones then show as new and can be
      re-added with a fresh code. */
  resetPairings() {
    this.emit('log', 'reset: clearing all local pairings (agent.json)');
    Object.keys(this.devices).forEach((serial) => this._dropDevice(serial));
    try { fs.unlinkSync(this.tokenFile); } catch (e) { this.emit('log', 'reset unlink: ' + ((e && e.message) || e)); }
    this.reconcile();
  }

  /** The server removed this phone: forget its token, stop reconnecting (frees a pairing slot). */
  unpair(serial) {
    const tokens = this._loadTokens();
    if (tokens[serial]) { delete tokens[serial]; this._saveTokens(tokens); }
    this._restoreCharging(serial).catch(() => {}).then(() => { delete this._chargeProbe[serial]; });   // stop limiting before we forget the phone
    this._dropDevice(serial);
    this.emit('log', `unpaired ${serial} (removed on the website)`);
    this.emit('status', { serial, state: 'unpaired' });
  }

  /** Measure this computer's REAL upload speed, by pushing a burst at the backend and letting it
      time the arrival.

      Why here and not a speedtest website: this is the exact leg that carries the video - this
      computer to the PhoneDesk server, same protocol, same host. A speedtest to a nearby ISP mirror
      can read fine while this path does not, and it is this path the VAs actually watch through.

      Why only when nothing is streaming: the burst would otherwise compete with a VA's video, and
      then neither number means anything - the probe reads low because video is using the line, and
      the video stutters because the probe is. On a 0.79 Mbit/s line that is not a subtle effect.

      Deliberately small (256 KB, ~2.6s at 0.79 Mbit/s): big enough to get past TCP slow-start,
      small enough that it is not itself an outage. */
  async _uplinkProbe() {
    if ((this._openTunnels || 0) > 0) return;               // someone is watching; don't fight them
    const tokens = this._loadTokens();
    const serial = Object.keys(tokens)[0];
    const token = serial && (tokens[serial] || {}).device_token;
    if (!token) return;                                      // nothing paired yet, nothing to measure
    const SIZE = 256 * 1024;
    // Random bytes, not zeroes: a run of zeroes is trivially compressible and any transparent proxy
    // or middlebox on the path could squeeze it, which would read as a line far faster than it is.
    const buf = crypto.randomBytes(SIZE);
    try {
      const r = await postBytes(`${this.backend}/api/uplink-probe`, buf, { 'x-device-token': token });
      if (r && r.bps) {
        this._lastUplink = { bps: r.bps, at: Date.now() };
        this.emit('log', `uplink probe: ${(r.bps / 1e6).toFixed(2)} Mbit/s up ` +
                         `(${SIZE / 1024}KB in ${r.seconds}s) -> budget ${(r.budget_bps / 1e6).toFixed(2)} Mbit/s, ` +
                         `about ${r.max_viewers} viewer(s) at once`);
      } else if (r && r.why) {
        this.emit('log', `uplink probe inconclusive: ${r.why}`);
      }
    } catch (e) {
      this.emit('log', `uplink probe failed: ${(e && e.message) || e}`);
    }
  }

  /** Run the probe on a timer. Started from reconcile() so it begins once something is paired, and
      guarded so repeated reconciles do not stack up timers. The first run is delayed and the
      interval jittered: every agent in the fleet starts within seconds of a power cut, and 18 of
      them probing in lockstep would measure nothing but each other. */
  _startUplinkProbes() {
    if (this._uplinkTimer) return;
    const EVERY = 20 * 60 * 1000;
    const jitter = () => EVERY + Math.floor(Math.random() * 5 * 60 * 1000);
    setTimeout(() => this._uplinkProbe(), 30000 + Math.floor(Math.random() * 60000));
    this._uplinkTimer = setInterval(() => this._uplinkProbe(), jitter());
  }

  /** `person` (v0.5.16) is true when the backend says this stream is a PERSON looking at the phone
      (`watch: false` on open_stream): not a Multiview tile (`watch: true`), and not a backend from
      before 2026-11-10, which says nothing - then nobody is counted, exactly as before. */
  openTunnel(serial, token, streamId, query, person) {
    if (!streamId) { this.emit('log', `open_stream ignored (${serial}): missing stream_id`); return; }
    // Count live streams, so CPU can be read against how many VAs are actually watching.
    this._openTunnels = (this._openTunnels || 0) + 1;
    let counted = true;
    const uncount = () => { if (counted) { counted = false; this._openTunnels = Math.max(0, (this._openTunnels || 1) - 1); } };
    const tunnel = new WebSocket(`${this.wsBase}/ws/agent-stream?token=${encodeURIComponent(token)}&stream_id=${encodeURIComponent(streamId)}`);
    if (audio.wantsAudio(query)) {                          // v0.5.29: sound only, see src/audio.js
      tunnel.addEventListener('close', uncount); tunnel.addEventListener('error', uncount);
      audio.listen(this, serial, tunnel);
      return;
    }
    // The viewer's query selects the ws-scrcpy endpoint: device list = `action=multiplex`; live video =
    // `action=proxy-adb&remote=...&udid=<serial>`. The udid in the query targets THIS phone, so one
    // shared ws-scrcpy serves all of them. Forwarded verbatim through the per-phone tunnel.
    const q = (query && query.length) ? query : 'action=multiplex';
    const local = new WebSocket(`ws://127.0.0.1:${this.wsScrcpyPort}/stream/?${q}`);
    tunnel.binaryType = 'arraybuffer'; local.binaryType = 'arraybuffer';
    const tBuf = [], lBuf = [];
    // buf only holds frames during the brief window before `to` opens. If `to` never opens (or stalls
    // in CLOSING/CLOSED), don't let high-bitrate video pile up unbounded in memory - tear the tunnel down.
    const MAX_BUF = 1024;
    // `filter(data, buffering)` -> false means "do not forward this message". While `to` is still
    // opening the message is buffered instead, and the filter is told so (`buffering` = true): the
    // viewer's FIRST settings command usually arrives in that window and must still be captured.
    const link = (from, to, buf, filter) => {
      from.addEventListener('message', (e) => {
        if (to.readyState === 1) { if (!filter || filter(e.data, false)) to.send(e.data); }
        else if (buf.length < MAX_BUF) { if (!filter || filter(e.data, true)) buf.push(e.data); }
        else { try { from.close(); } catch {} try { to.close(); } catch {} }
      });
      from.addEventListener('close', () => { try { to.close(); } catch {} });
      from.addEventListener('error', () => { try { to.close(); } catch {} });
    };
    tunnel.addEventListener('close', uncount); tunnel.addEventListener('error', uncount);
    // v0.5.16 - who is watching: a person's live VIDEO on this phone (the device-list socket of the
    // same viewer carries no screen and is not counted). See _scrcpyRunning.
    if (AgentCore._countsAsPerson(person, q)) this._trackPerson(serial, tunnel);

    // ---- v0.5.8: the congestion valve. See src/congestion.js for the why. ------------------------
    // Viewer -> phone: remember the viewer's stream-settings command so we can replay it (bitrate
    // nudged by 1 bit/s) to make the encoder restart on a keyframe when we need one.
    const gov = new congestion.TunnelGovernor();
    this._governors = this._governors || new Set();
    this._governors.add(gov);
    let settingsFrame = null;
    const sid = streamId.slice(0, 8);
    link(tunnel, local, lBuf, (data) => {
      const f = congestion.captureSettingsFrame(data);
      if (f) settingsFrame = f;
      return true;
    });
    // Phone -> viewer: every video frame passes the governor; device messages and text never wait.
    link(local, tunnel, tBuf, (data, buffering) => {
      if (buffering) return true;                          // tunnel not open yet: nothing queued, nothing to judge
      const u8 = congestion.toU8(data);
      if (!u8 || !congestion.isVideoFrame(u8)) return true;
      const now = Date.now();
      const r = gov.onVideo(u8.byteLength, tunnel.bufferedAmount, () => congestion.isResyncFrame(u8), now);
      if (r.entered) {
        this._noteCongestion(serial, sid, gov, now);
      }
      if (r.force) {
        const msg = congestion.forceKeyframeMessage(settingsFrame, gov.forces - 1);   // 1st force: -1, 2nd: -2, ...
        if (msg && local.readyState === 1) { try { local.send(msg); } catch {} }
        else if (!settingsFrame) this.emit('log', `stream ${sid} (${serial}): congested and no settings frame seen yet - waiting for the phone's next natural keyframe`);
      }
      if (r.left) {
        const s = gov.stats(now);
        this.emit('log', `stream ${sid} (${serial}): video resumed after ${now - gov.enteredAt} ms congestion ` +
                         `(dropped ${s.dropped_frames} frames / ${Math.round(s.dropped_bytes / 1024)} KB total, peak queue ${s.max_queue_ms} ms)`);
      }
      return r.send;
    });
    // ws ping/pong on the tunnel (only the `ws` package has it; Electron's main process does): a pong
    // waits behind everything queued in the kernel, which bufferedAmount cannot see.
    let pingTimer = null;
    if (typeof tunnel.ping === 'function' && typeof tunnel.on === 'function') {
      tunnel.on('pong', () => gov.onPong(Date.now()));
      pingTimer = setInterval(() => {
        if (tunnel.readyState !== 1) return;
        if (!gov.pingDue()) return;                        // the previous one has not come back yet
        try { gov.onPingSent(Date.now()); tunnel.ping(); } catch {}
      }, 1000);
    }
    const cleanup = () => { if (pingTimer) { clearInterval(pingTimer); pingTimer = null; } this._governors.delete(gov); };
    tunnel.addEventListener('close', cleanup); tunnel.addEventListener('error', cleanup);
    local.addEventListener('close', cleanup);
    // ------------------------------------------------------------------------------------------------

    local.addEventListener('open', () => { while (lBuf.length) local.send(lBuf.shift()); });
    tunnel.addEventListener('open', () => { while (tBuf.length) tunnel.send(tBuf.shift()); });
    this.emit('log', `stream ${streamId.slice(0, 8)} (${serial}) -> ?${q.slice(0, 56)}`);
  }

  /** A tunnel just started dropping video because its queue to the backend filled up. Log it (at
      most once per 5 s per computer, or a busy shift would drown the log) and tell the backend, which
      owns the bitrate: it lowers this computer's budget so the pages ask the phones for less. */
  _noteCongestion(serial, sid, gov, now) {
    this._congestionEvents = (this._congestionEvents || []).filter((t) => now - t < 5 * 60 * 1000);
    this._congestionEvents.push(now);
    const s = gov.stats(now);
    if (!this._lastCongestionLogAt || now - this._lastCongestionLogAt >= 5000) {
      this._lastCongestionLogAt = now;
      this.emit('log', `stream ${sid} (${serial}): uplink congested - holding the picture still until the queue drains ` +
                       `(queue ${s.max_queue_ms} ms, pong lag ${s.pong_lag_ms} ms, ${this._congestionEvents.length} event(s) in 5 min)`);
    }
    if (!this._lastCongestionReportAt || now - this._lastCongestionReportAt >= 5000) {
      this._lastCongestionReportAt = now;
      const dev = this.devices[serial];
      const ws = dev && dev.ws;
      if (ws && ws.readyState === 1) {
        try {
          ws.send(JSON.stringify({ op: 'congestion', stream_id: sid, queue_ms: s.max_queue_ms, pong_lag_ms: s.pong_lag_ms,
                                   rate_bps: Math.round(gov.rateBps(now) * 8), streams_open: this._openTunnels || 0,
                                   events_5m: this._congestionEvents.length }));
        } catch {}
      }
    }
  }

  /** Aggregate of the live tunnels' governors, for the host block of every meta beat. */
  _congestionStats(now) {
    const govs = this._governors ? Array.from(this._governors) : [];
    const events5m = (this._congestionEvents || []).filter((t) => now - t < 5 * 60 * 1000).length;
    let dropping = 0, maxQueue = 0, pongLag = 0, rtt = null, dropped = 0;
    for (const g of govs) {
      const s = g.stats(now);
      if (s.dropping) dropping++;
      if (s.max_queue_ms > maxQueue) maxQueue = s.max_queue_ms;
      if (s.pong_lag_ms > pongLag) pongLag = s.pong_lag_ms;
      if (s.rtt_ms !== null && (rtt === null || s.rtt_ms < rtt)) rtt = s.rtt_ms;
      dropped += s.dropped_frames;
    }
    return { streams: govs.length, dropping_streams: dropping, events_5m: events5m, max_queue_ms: maxQueue,
             pong_lag_ms: pongLag, rtt_ms: rtt, dropped_frames: dropped };
  }

  /** Switch the phone's active Android user (profile), then VERIFY each step of the airplane cycle
      that gives the profile a fresh mobile IP (v0.5.2). Everything here is ASYNC (`_adbLong`) so the
      single-event-loop video relay is never frozen — a slow/failing phone can't stall the others, and
      the whole thing is wrapped so one phone's error is isolated. Honest PASS/FAIL logs; the airplane
      cycle is SKIPPED if the profile switch itself didn't take. No IPs or network details are logged.

      v0.5.10 — ONE SWITCH AT A TIME PER PHONE. A switch that arrives while one is running waits for
      it, and only the LAST request made while waiting is run: a VA who clicked three profiles in a
      row gets the third, not three airplane cycles fighting each other (one of them turning airplane
      ON after another turned it OFF was one way a phone got left in airplane mode). A repeat of a
      switch that fully passed less than a minute ago is a no-op. Every switch ends with a verdict
      (`switch_status` in the next meta beat: ok / which step failed) that the device page shows. */
  switchUser(serial, userId, ws) {
    const id = parseInt(userId, 10);
    if (isNaN(id) || !serial) return Promise.resolve();
    const st = this._switchState(serial);
    st.next = { id, ws };
    if (st.running) return st.running;
    st.running = (async () => {
      while (st.next) {
        const n = st.next; st.next = null;
        try { await this._switchUserNow(serial, n.id, n.ws); } catch {}
      }
    })().finally(() => { st.running = null; });
    return st.running;
  }
  _switchState(serial) {
    if (!this._switches) this._switches = {};
    return this._switches[serial] || (this._switches[serial] = { running: null, next: null, last: null });
  }
  /** Is this phone mid-switch, just out of one, or inside an unattended job that cycles airplane
      itself? The airplane watchdog keeps its hands off such a phone. */
  _switchBusy(serial) {
    const st = this._switches && this._switches[serial];
    if (st && (st.running || st.next)) return true;
    if (st && st.last && Date.now() - st.last.at < SWITCH_SETTLE_MS) return true;   // radios still settling
    if (this._posting && this._posting.has(serial)) return true;
    if (this._igDiag && this._igDiag.has(serial)) return true;
    return false;
  }
  async _switchUserNow(serial, id, ws) {
    const st = this._switchState(serial);
    const dev = this.devices && this.devices[serial];
    const log = (m) => this.emit('log', `[switch ${serial}->${id}] ${m}`);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const R = { user_switch: false, airplane_on: null, airplane_off: false, network: false, screen: null };
    const t0 = Date.now();
    if (st.last && st.last.id === id && st.last.ok && t0 - st.last.at < SWITCH_REPEAT_WINDOW_MS) {
      log(`already on profile ${id} (switched ${Math.round((t0 - st.last.at) / 1000)} s ago, every step passed) - nothing to do`);
      this._sendMeta(serial, ws);
      return;
    }
    try {
      // 1) Switch the Android user, then confirm it actually took (a busy phone can need more than
      //    the 2.5 s the first read allows, so a miss gets one more look before it counts as FAIL).
      await this._adbLong(serial, ['shell', 'am', 'switch-user', String(id)], 12000).catch(() => {});
      await wait(2500);
      let cur = (await this._adbLong(serial, ['shell', 'am', 'get-current-user'], 6000).catch(() => '')).trim();
      if (cur !== String(id)) {
        await wait(3000);
        cur = (await this._adbLong(serial, ['shell', 'am', 'get-current-user'], 6000).catch(() => '')).trim();
      }
      R.user_switch = cur === String(id);
      log(`Profile switch: ${R.user_switch ? 'PASS' : 'FAIL'}`);
      if (R.user_switch) {
        // No setup wizard / "Set a PIN" on a new profile; if the wizard was on screen, go home.
        const prep = await this._prepProfile(serial, id, log);
        if (prep.wizard_off.length) await this._adbLong(serial, ['shell', 'input', 'keyevent', '3'], 5000).catch(() => {});
      }
      if (!R.user_switch) {
        // Do NOT toggle airplane mode if the profile switch failed — that would drop the network for
        // no reason on a phone that's still on the wrong profile.
        log('Airplane cycle: SKIPPED (profile switch did not complete)');
      } else {
        // 2) Airplane ON, verified (retried inside _setAirplane).
        R.airplane_on = await this._setAirplane(serial, true);
        log(`Airplane ON: ${R.airplane_on ? 'PASS' : 'FAIL'}`);
        await wait(4000);
        // 3) Airplane OFF, verified, and re-enable mobile data. OFF is sent even when ON could not be
        //    confirmed: the ON command may well have landed without our seeing it.
        R.airplane_off = await this._setAirplane(serial, false);
        log(`Airplane OFF: ${R.airplane_off ? 'PASS' : 'FAIL'}`);
        await this._adbLong(serial, ['shell', 'svc', 'data', 'enable'], 6000).catch(() => {});
        // 4) Wait for the mobile network to actually come back (a reachability probe, no IP logged).
        R.network = await this._waitForNetwork(serial, 14000);
        if (!R.network) {
          // Not back after 14 s. A Pixel 8 can take longer to re-register, so look again - and if
          // the phone still reads airplane ON, turn it off once more first (the earlier OFF may have
          // landed on a phone that was still busy with the user switch).
          if ((await this._airplaneOn(serial)) !== false) {
            log('Airplane still ON after the cycle - turning it off again');
            R.airplane_off = await this._setAirplane(serial, false);
            await this._adbLong(serial, ['shell', 'svc', 'data', 'enable'], 6000).catch(() => {});
          }
          R.network = await this._waitForNetwork(serial, 16000);
        }
        log(`Mobile network recovery: ${R.network ? 'PASS (' + R.network + ')' : 'FAIL'}`);
        // 5) The new profile's screen timeout + stay awake while plugged in (see _keepScreenOn).
        R.screen = await this._keepScreenOn(serial, id);
        log(`Keep screen on: ${R.screen ? 'PASS' : 'FAIL'}`);
      }
    } catch (e) {
      log(`switch_user isolated error: ${(e && e.message) || e}`);
    }
    // The verdict. "ok" means the VA has the profile they asked for, airplane mode is OFF and mobile
    // data is back - the three things a switch is for. Everything else is a problem in plain words.
    const ok = R.user_switch && R.airplane_off && !!R.network;
    const problem = !R.user_switch ? 'the profile switch did not complete'
      : !R.airplane_off ? 'airplane mode would not turn off'
        : !R.network ? 'mobile data did not come back' : '';
    const seconds = Math.round((Date.now() - t0) / 1000);
    st.last = { id, ok, at: Date.now() };
    if (dev) dev.switchStatus = { user: id, ok, problem, seconds, at: Math.floor(Date.now() / 1000), steps: R };
    log(ok ? `Switch done in ${seconds} s` : `Switch FAILED after ${seconds} s: ${problem}`);
    this._sendMeta(serial, ws);
  }
  /** Make a secondary profile skip the first-run setup and its "Set a PIN" step (v0.5.13).
      A profile made by `pm create-user` still has the setup wizard ENABLED for that user. Marking
      user_setup_complete=1 (done since v0.5.11) is a hint the wizard usually honours, but not always:
      its HOME activity can still win the first switch and walk the VA into "Protect your phone / Set a
      PIN". So for every profile except the owner (uid 0), idempotently:
        1. user_setup_complete / tv_user_setup_complete = 1 (again: an older agent may have missed it)
        2. disable the setup-wizard packages FOR THAT USER ONLY (pm disable-user --user N) - the
           owner's wizard is never touched, and the launcher becomes the home screen
        3. lock screen = None (`locksettings set-disabled true`) so the profile never shows a keyguard.
           Android refuses this when someone already set a PIN on that profile - then it stays (we
           cannot and should not remove a real PIN without knowing it) and the log says so.
      Returns { wizard_off: [pkgs disabled now], lock: 'none'|'pin set'|'?' }. Best-effort: a failure
      here never fails a switch or a create. Remembered per phone+profile for this agent run. */
  async _prepProfile(serial, uid, log) {
    const out = { wizard_off: [], lock: '?' };
    uid = parseInt(uid, 10);
    if (!(uid > 0)) return out;
    const dev = this.devices && this.devices[serial];
    if (dev) { dev._preppedUsers = dev._preppedUsers || new Set(); if (dev._preppedUsers.has(uid)) return out; }
    const sh = (args, t) => this._adbLong(serial, ['shell', ...args], t || 8000)
      .catch((e) => 'error: ' + ((e && e.killed) ? 'timed out' : ((e && e.message) || 'adb failed')));
    const u = String(uid);
    await sh(['settings', 'put', '--user', u, 'secure', 'user_setup_complete', '1']);
    await sh(['settings', 'put', '--user', u, 'secure', 'tv_user_setup_complete', '1']);
    const enabled = await sh(['pm', 'list', 'packages', '-e', '--user', u], 15000);
    for (const pkg of SETUP_WIZARD_PKGS) {
      if (!String(enabled).split('\n').some((l) => l.trim() === 'package:' + pkg)) continue;   // exact line, not a substring
      const r = await sh(['pm', 'disable-user', '--user', u, pkg], 15000);
      if (/disabled/i.test(r) && !/error/i.test(r)) out.wizard_off.push(pkg);
      else if (log) log(`setup wizard ${pkg} for profile ${uid} not disabled: ${String(r).trim().slice(0, 120)}`);
    }
    const lk = await sh(['locksettings', 'set-disabled', '--user', u, 'true']);
    out.lock = /error|fail|exception|credential|verif|match/i.test(lk) ? 'pin set' : 'none';
    if (log) log(`profile ${uid} prep: wizard ${out.wizard_off.length ? 'disabled (' + out.wizard_off.join(', ') + ')' : 'already off'}, lock screen ${out.lock === 'none' ? 'none' : 'NOT removed - a PIN is set on this profile'}`);
    if (dev && !/^error: timed out/.test(lk)) dev._preppedUsers.add(uid);
    return out;
  }
  /** Keep the profile we just switched to from going dark. Every Android profile has its OWN
      screen timeout and a fresh one defaults to 30 s, so a VA sees the phone "go black" half a
      minute after the switch (scrcpy mirrors a sleeping phone as black). Stay-awake-while-plugged
      is global and covers the charging case; the 30-minute per-profile timeout covers the Pixel 8s
      that drop out of "charging" during the switch. Best-effort, verified by reading back. */
  async _keepScreenOn(serial, uid) {
    try {
      await this._adbLong(serial, ['shell', 'settings', 'put', 'global', 'stay_on_while_plugged_in', '7'], 6000).catch(() => {});
      await this._adbLong(serial, ['shell', 'settings', '--user', String(uid), 'put', 'system', 'screen_off_timeout', String(SCREEN_OFF_TIMEOUT_MS)], 6000).catch(() => {});
      const v = (await this._adbLong(serial, ['shell', 'settings', '--user', String(uid), 'get', 'system', 'screen_off_timeout'], 6000).catch(() => '')).trim();
      return v === String(SCREEN_OFF_TIMEOUT_MS);
    } catch { return false; }
  }

  /** Set airplane mode on/off and VERIFY it by reading the setting back (v0.5.10). Up to three
      attempts: `cmd connectivity airplane-mode` (Android 11+), the same again, then the old
      settings+broadcast path. A command that times out (15 s now - a Mac driving 22 phones through
      hubs answers adb slower than 6 s at busy moments, and a timeout used to be swallowed as success)
      or answers with an error counts as a failed attempt, not as done. Returns true when the setting
      reads what was asked, false after three attempts. Async so it never blocks the video relay. */
  async _setAirplane(serial, on) {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let attempt = 1; attempt <= AIRPLANE_ATTEMPTS; attempt++) {
      let viaSettings = attempt === AIRPLANE_ATTEMPTS;
      if (!viaSettings) {
        const r = await this._adbLong(serial, ['shell', 'cmd', 'connectivity', 'airplane-mode', on ? 'enable' : 'disable'], AIRPLANE_CMD_MS)
          .catch((e) => 'error: ' + (e && e.killed ? 'timed out' : ((e && e.message) || 'adb failed')));
        if (/unknown|error|not found|usage|exception/i.test(r)) viaSettings = true;   // the command itself failed: old path, same attempt
      }
      if (viaSettings) {
        await this._adbLong(serial, ['shell', 'settings', 'put', 'global', 'airplane_mode_on', on ? '1' : '0'], AIRPLANE_CMD_MS).catch(() => {});
        await this._adbLong(serial, ['shell', 'am', 'broadcast', '-a', 'android.intent.action.AIRPLANE_MODE', '--ez', 'state', on ? 'true' : 'false'], AIRPLANE_CMD_MS).catch(() => {});
      }
      await wait(1500);
      const st = await this._airplaneOn(serial);
      if (st === on) return true;
      this.emit('log', `${serial}: airplane ${on ? 'ON' : 'OFF'} attempt ${attempt}/${AIRPLANE_ATTEMPTS}${viaSettings ? ' (settings path)' : ''} did not take (setting reads ${st === null ? 'nothing' : st ? '1' : '0'})`);
    }
    return false;
  }

  /** true = airplane on, false = off, null = couldn't read. Reads the global setting (source of truth). */
  async _airplaneOn(serial) {
    const v = (await this._adbLong(serial, ['shell', 'settings', 'get', 'global', 'airplane_mode_on'], 5000).catch(() => '')).trim();
    if (v === '1') return true;
    if (v === '0') return false;
    return null;
  }

  /** The airplane watchdog (v0.5.10). Every 45 s, one phone at a time, read the airplane setting of
      every connected phone that is not mid-switch, just out of one, or inside a posting job. A phone
      found ON on two consecutive looks (so not someone's deliberate quick toggle on the screen) gets
      airplane turned OFF and mobile data re-enabled, and the dashboard is told through the next
      meta beat (`airplane_watchdog`). This is the net under the switch: whatever left a phone in
      airplane mode, it is out of it within about two minutes. PD_AIRPLANE_WATCHDOG=0 turns it off.
      One `settings get` per phone per 45 s is nothing on the USB tree; it runs on the async helper. */
  _startAirplaneWatchdog() {
    if (this._airplaneWatchdogTimer || process.env.PD_AIRPLANE_WATCHDOG === '0') return;
    this._airplaneWatchdogTimer = setInterval(() => { this._airplaneWatchdogTick().catch(() => {}); }, AIRPLANE_WATCHDOG_MS);
  }
  async _airplaneWatchdogTick() {
    if (this._airplaneWatchdogBusy) return;
    this._airplaneWatchdogBusy = true;
    try {
      for (const serial of Object.keys(this.devices || {})) {
        const dev = this.devices[serial];
        if (!dev || !dev.ws || dev.ws.readyState !== 1) continue;
        if (this._switchBusy(serial)) { dev.airplaneSeenOn = 0; continue; }
        const st = await this._airplaneOn(serial);
        if (st !== true) { dev.airplaneSeenOn = 0; continue; }
        dev.airplaneSeenOn = (dev.airplaneSeenOn || 0) + 1;
        if (dev.airplaneSeenOn < 2) continue;
        if (this._switchBusy(serial)) continue;   // a switch began while we were reading
        this.emit('log', `${serial}: airplane watchdog - airplane mode has been ON outside a profile switch for ~${Math.round(AIRPLANE_WATCHDOG_MS / 1000)} s, turning it off`);
        const off = await this._setAirplane(serial, false);
        await this._adbLong(serial, ['shell', 'svc', 'data', 'enable'], 6000).catch(() => {});
        dev.airplaneSeenOn = 0;
        dev.airplaneWatchdog = { at: Math.floor(Date.now() / 1000), ok: off, fixes: ((dev.airplaneWatchdog && dev.airplaneWatchdog.fixes) || 0) + 1 };
        this.emit('log', `${serial}: airplane watchdog - ${off ? 'airplane is OFF again' : 'could NOT turn airplane off (three attempts) - the phone needs a look'}`);
        this._sendMeta(serial, dev.ws);
      }
    } finally { this._airplaneWatchdogBusy = false; }
  }

  /** Is the phone's mobile data back after the airplane cycle? Returns which signal confirmed it
      ('android' | 'ping') or '' if not yet.
      PRIMARY: Android's own telephony data-connection state (mDataConnectionState=2 == CONNECTED). This
      is a direct mobile-data signal and works even on networks that block ICMP. SECONDARY: an actual
      reachability probe, which proves the data path end-to-end. We accept EITHER, and report which — so
      an ICMP-blocked-but-working network still passes on the Android signal. No IP/network detail is
      logged (only which signal, and only the state number is read). */
  async _networkUp(serial) {
    try {
      const t = await this._adbLong(serial, ['shell', 'dumpsys', 'telephony.registry'], 6000).catch(() => '');
      const m = t.match(/mDataConnectionState\s*=\s*(\d+)/);
      if (m && m[1] === '2') return 'android';   // 2 = DATA_CONNECTED
    } catch (e) {}
    const r = await this._adbLong(serial, ['shell', 'ping', '-c', '1', '-W', '2', '8.8.8.8'], 5000).catch(() => '');
    if (/0% packet loss|bytes from|1 (packets )?received/i.test(r)) return 'ping';
    return '';
  }

  /** Poll _networkUp until data recovers or the deadline passes; returns the confirming signal or ''. */
  async _waitForNetwork(serial, timeoutMs) {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const deadline = Date.now() + (timeoutMs || 12000);
    while (Date.now() < deadline) {
      const s = await this._networkUp(serial);
      if (s) return s;
      await wait(2000);
    }
    return '';
  }

  // ===========================================================================================
  // Account monitoring + shortcuts (spec §3-22). Request/response over the phone-home socket: the
  // backend sends an op with a request_id, we do the work and reply with op:'rpc_result'. Every
  // operation targets an explicit Android user (uid) and NEVER silently falls back to the owner
  // profile (spec §8). NONE of this touches the video stream/quality (spec §34).
  // ===========================================================================================
  _rpcReply(ws, m, obj) {
    try { ws && ws.readyState === 1 && ws.send(JSON.stringify(Object.assign({ op: 'rpc_result', request_id: m && m.request_id }, obj))); } catch {}
  }
  /** adb with a longer timeout + bigger buffer than _adb — uiautomator/pm dumps exceed the 8s cap. */
  _adbLong(serial, args, ms) {
    return new Promise((resolve, reject) => {
      execFile(this.adbPath, ['-s', serial, ...args], { encoding: 'utf8', timeout: ms || 30000, maxBuffer: 12 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (!err) return resolve(String(stdout || '').trim());
          const e = new Error(String(stderr || err.message || '').trim());
          e.killed = !!(err.killed || err.signal);   // hit the timeout: adb never finished
          // v0.5.16: `am start -W` prints its reason ("unable to resolve Intent") on stdout and exits 1;
          // without this the caller only ever saw "Command failed: <the whole adb command line>".
          e.stdout = String(stdout || '').trim();
          e.stderr = String(stderr || '').trim();
          reject(e);
        });
    });
  }
  /** One human line out of an adb failure: adb's own reason, never the command line (which is
      300 characters of paths). A timeout says so - a slow USB tree, a dialog on the phone. */
  static _adbWhy(e, limitMs) {
    if (e && e.killed) return `adb gave no answer in ${Math.round((limitMs || 0) / 60000)} min (USB too slow, or the phone is waiting for a tap) - try again`;
    const msg = String((e && e.message) || e || '');
    const lines = msg.split('\n').map((l) => l.trim()).filter((l) => l && !/^Command failed:/.test(l) && !/^Performing (Streamed|Incremental) Install$/.test(l));
    return lines.pop() || 'install failed';
  }
  async _userExists(serial, uid) {
    const out = await this._adbLong(serial, ['shell', 'pm', 'list', 'users'], 8000);
    return new RegExp('UserInfo\\{' + uid + ':').test(out);        // e.g. "UserInfo{0:Owner:c13} running"
  }
  async _pkgInstalledForUser(serial, uid, pkg) {
    const out = await this._adbLong(serial, ['shell', 'pm', 'list', 'packages', '--user', String(uid), pkg], 10000);
    return out.split('\n').some((l) => l.trim() === 'package:' + pkg);   // pm can substring-match; require exact
  }
  async _resolveLauncher(serial, uid, pkg) {
    try {
      const out = await this._adbLong(serial, ['shell', 'cmd', 'package', 'resolve-activity', '--brief', '--user', String(uid), pkg], 8000);
      const line = out.split('\n').map((s) => s.trim()).filter(Boolean).pop() || '';
      if (line.includes('/')) return line;                          // com.instagram.android/.activity.MainTabActivity
    } catch {}
    return null;
  }
  /** v0.5.16: the profile's lock state (RUNNING_UNLOCKED, RUNNING_LOCKED, STOPPED, ...) or null. */
  async _userState(serial, uid) {
    const a = await this._adbLong(serial, ['shell', 'am', 'get-started-user-state', String(uid)], 6000).catch(() => '');
    const s = igcheck.parseUserState(a, uid);
    if (s && !/unknown|error/i.test(a)) return s;
    return igcheck.parseUserState(await this._adbLong(serial, ['shell', 'dumpsys', 'user'], 8000).catch(() => ''), uid);
  }
  /** v0.5.16: up to `ms` for a profile just switched to to finish unlocking. Until then Android
      resolves only Direct-Boot-aware apps, so Instagram has "no launcher" and cannot be started -
      the cause of ~85 % "ig_not_in_front" on the 2026-11-09/10 account checks. The phones keep only
      3 profiles running (max_running_users), so nearly every profile the check visits starts cold.
      One look a second, bounded by the clock AND by a count. It waits only while the profile is on
      its way (BOOTING / RUNNING_LOCKED / RUNNING_UNLOCKING). Unlocked, stopping, or an Android that
      cannot say: no wait. Not started at all: three looks, in case a switch asked for a moment ago
      has not begun - a profile nobody is starting ("open app" aimed at a profile that is not
      running) must not hold its caller for the whole limit. Never throws. */
  async _waitUnlocked(serial, uid, ms = 30000, log, guard) {
    const t0 = Date.now();
    const onItsWay = (x) => x === 'BOOTING' || x === 'RUNNING_LOCKED' || x === 'RUNNING_UNLOCKING';
    let s = null, notStarted = 0;
    for (let i = 0; i < Math.ceil(ms / 1000) && Date.now() - t0 < ms; i++) {
      s = await this._userState(serial, uid);
      if (!(onItsWay(s) || (s === 'STOPPED' && ++notStarted <= 3))) break;
      // `guard` (the account check's "someone opened the phone" test) runs once per look: without
      // it a person who opens the phone during a slow unlock waits up to 30 s on another profile.
      // Its error is the caller's to handle (the check ends as device_busy / viewer_opened).
      if (guard) await guard();
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (log) log(`profile ${uid}: ${s || 'state unknown'} after ${Math.round((Date.now() - t0) / 1000)} s`);
    return s;
  }
  /** v0.5.16: start an app's launcher activity in a profile. Resolved FRESH each call (a profile that
      was still locked resolves nothing); without a component, a MAIN/LAUNCHER intent addressed to the
      package. The old fallback `monkey -p .. --user N` never worked: monkey has no --user option. */
  async _startApp(serial, uid, pkg, waitMs = 0) {
    const comp = await this._resolveLauncher(serial, uid, pkg);
    const w = waitMs ? ['-W'] : [];
    const args = comp
      ? ['shell', 'am', 'start', ...w, '--user', String(uid), '-n', comp]
      : ['shell', 'am', 'start', ...w, '--user', String(uid), '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', pkg];
    // A start that fails makes adb exit 1, which _adbLong turns into a rejection. Android's own words
    // are on stdout with -W and on stderr without; keep whichever there is ("Error: Activity not
    // started, unable to resolve Intent ...", "Error type 3 ..."), never the adb command line.
    const out = await this._adbLong(serial, args, waitMs || 10000).catch((e) => {
      const said = String((e && (e.stdout || e.stderr)) || '').trim()
        || (e && e.killed ? 'no answer from adb in time' : String((e && e.message) || e).replace(/^Command failed:.*$/s, 'adb gave an error and no text'));
      return /\bError\b/.test(said) ? said : 'Error: ' + said;
    });
    return { comp, out: String(out || '') };
  }
  /** The screen's elements. v0.5.18: the old file is removed first and the dump must say "dumped to",
      else it is tried once more and then the answer is '' (an empty screen). Until 0.5.17 a dump that
      failed - uiautomator cannot get an "idle" screen while something keeps moving, like the sound
      page's playing previews - left the PREVIOUS file in place, and the posting flow read that old
      screen (the home screen) for 25 s while "Use audio" was in front (test runs of 2026-11-11). */
  async _uiDump(serial) {
    const f = '/sdcard/pd_ui.xml';
    for (let i = 0; i < 2; i++) {
      const out = await this._adbLong(serial, ['shell', `rm -f ${f}; uiautomator dump ${f}`], 20000).catch((e) => 'ERROR ' + ((e && e.message) || ''));
      if (/dumped to/i.test(out)) {
        const xml = await this._adbLong(serial, ['shell', 'cat', f], 10000).catch(() => '');
        if (xml.includes('<hierarchy')) return xml;
      }
      await new Promise((r) => setTimeout(r, 700));
    }
    return '';
  }
  /** v0.5.18: the centre of the big blue button in the upper half of the screen (Instagram's primary
      button, e.g. "Use audio"), read off a screenshot when the screen cannot be read as text. */
  async _primaryButton(serial) {
    try {
      const png = await this._adbBinary(serial, ['exec-out', 'screencap', '-p'], 15000);
      return pngscan.primaryButton(png);
    } catch { return null; }
  }

  async checkAppsInstalled(serial, m, ws) {
    const uid = parseInt(m.uid != null ? m.uid : 0, 10);
    // v0.5.16: only real package names. adb joins its arguments into ONE line that the phone's shell
    // reads again, so "x;reboot" used to run a second command on the phone with adb's rights.
    const packages = (Array.isArray(m.packages) ? m.packages : []).filter((p) => AgentCore._validPkg(p)).slice(0, 60);
    try {
      if (!(await this._userExists(serial, uid))) return this._rpcReply(ws, m, { ok: false, state: 'profile_not_found', error: 'PROFILE_NOT_FOUND' });
      const installed = {};
      for (const p of packages) { try { installed[p] = await this._pkgInstalledForUser(serial, uid, p); } catch { installed[p] = false; } }
      this._rpcReply(ws, m, { ok: true, uid, installed });
    } catch (e) { this._rpcReply(ws, m, { ok: false, state: 'error', error: String((e && e.message) || e) }); }
  }

  async launchApp(serial, m, ws) {
    const uid = parseInt(m.uid != null ? m.uid : 0, 10);
    const pkg = String(m.package || '');
    try {
      if (!pkg) return this._rpcReply(ws, m, { ok: false, state: 'launch_failed', error: 'no package' });
      // v0.5.16: a package name and nothing else may reach the phone's shell (see checkAppsInstalled)
      if (!AgentCore._validPkg(pkg)) return this._rpcReply(ws, m, { ok: false, state: 'launch_failed', error: 'not a package name' });
      if (!(await this._userExists(serial, uid))) return this._rpcReply(ws, m, { ok: false, state: 'profile_not_found', error: 'PROFILE_NOT_FOUND' });
      if (!(await this._pkgInstalledForUser(serial, uid, pkg))) return this._rpcReply(ws, m, { ok: false, state: 'app_not_installed', error: 'APP_NOT_INSTALLED' });
      // 10 s, not more: the website gives this op 20 s (warm-up browsing 25 s), and a profile that
      // stays locked (a PIN) must still get its honest "launch_failed" inside that.
      await this._waitUnlocked(serial, uid, 10000);
      const { out } = await this._startApp(serial, uid, pkg);
      const ok = !/error|exception|not found|no activities|unable to resolve/i.test(out || '');
      this.emit('log', `launch_app (${serial}) user=${uid} ${pkg} -> ${ok ? 'opened' : 'failed'}`);
      this._rpcReply(ws, m, ok ? { ok: true, state: 'opened' } : { ok: false, state: 'launch_failed', error: (out || '').slice(0, 200) });
    } catch (e) { this._rpcReply(ws, m, { ok: false, state: 'launch_failed', error: String((e && e.message) || e) }); }
  }

  async openUrl(serial, m, ws) {
    const uid = parseInt(m.uid != null ? m.uid : 0, 10);
    const url = String(m.url || '');
    try {
      // A link, whole, with no blank or control character in it (v0.5.16: those ended the argument).
      if (!/^https?:\/\/[^\s\x00-\x1f\x7f]{1,4000}$/i.test(url)) return this._rpcReply(ws, m, { ok: false, state: 'launch_failed', error: 'invalid url' });
      if (!(await this._userExists(serial, uid))) return this._rpcReply(ws, m, { ok: false, state: 'profile_not_found', error: 'PROFILE_NOT_FOUND' });
      await this._waitUnlocked(serial, uid, 10000);   // a profile just switched to cannot open anything until it has unlocked
      // Opens in the profile's default browser (its existing logged-in session). We never touch
      // cookies/credentials (spec §7).
      // v0.5.16: the link goes to the phone's shell inside single quotes (_shq). Unquoted, the shell
      // cut every link at its first "&" and ran the rest as a command - with adb's rights.
      const out = await this._adbLong(serial, ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', this._shq(url), '--user', String(uid)], 10000);
      const ok = !/error|exception|no activities|unable/i.test(out || '');
      this.emit('log', `open_url (${serial}) user=${uid} -> ${ok ? 'opened' : 'failed'}`);
      this._rpcReply(ws, m, ok ? { ok: true, state: 'opened' } : { ok: false, state: 'launch_failed', error: (out || '').slice(0, 200) });
    } catch (e) { this._rpcReply(ws, m, { ok: false, state: 'launch_failed', error: String((e && e.message) || e) }); }
  }

  // ===========================================================================================
  // Physical controls. These are the SAME hardware/nav keys a person would press, sent straight to
  // the device with `adb ... input`. Device-global (a keyevent is not per-profile), whitelisted so a
  // request can never inject an arbitrary keycode, and they touch NOTHING about the video stream or
  // its quality. `ok:true` means adb dispatched the event without error - it is NOT proof the phone
  // visibly reacted; that is confirmed by watching the stream (spec: PASS = observed on the device).
  // ===========================================================================================
  async inputKey(serial, m, ws) {
    // Only the controls PhoneDesk exposes. Airplane is deliberately absent (toggling it can drop the
    // phone off the network and needs WRITE_SECURE_SETTINGS - unsafe to do blind).
    const KEYS = { power: 26, volume_up: 24, volume_down: 25, back: 4, home: 3, recent: 187,
                   enter: 66, backspace: 67, tab: 61, menu: 82, dpad_up: 19, dpad_down: 20 };
    const key = String(m.key || '').toLowerCase();
    const code = KEYS[key];
    if (code == null) return this._rpcReply(ws, m, { ok: false, state: 'bad_key', error: 'unsupported key: ' + key });
    try {
      await this._adbLong(serial, ['shell', 'input', 'keyevent', String(code)], 8000);
      this.emit('log', `input_key (${serial}) ${key}`);
      this._rpcReply(ws, m, { ok: true, key });
    } catch (e) { this._rpcReply(ws, m, { ok: false, state: 'error', error: String((e && e.message) || e) }); }
  }

  // Coordinate input for the WebRTC video (the legacy path taps via ws-scrcpy inside the iframe;
  // the WebRTC <video> maps the click on the browser side and sends DEVICE coords here). Device-global.
  async inputTap(serial, m, ws) {
    const x = Math.round(m.x), y = Math.round(m.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return this._rpcReply(ws, m, { ok: false, error: 'bad coords' });
    try { await this._adbLong(serial, ['shell', 'input', 'tap', String(x), String(y)], 8000); this._rpcReply(ws, m, { ok: true }); }
    catch (e) { this._rpcReply(ws, m, { ok: false, error: String((e && e.message) || e) }); }
  }
  async inputSwipe(serial, m, ws) {
    const a = [m.x1, m.y1, m.x2, m.y2].map((v) => Math.round(v));
    if (a.some((v) => !Number.isFinite(v))) return this._rpcReply(ws, m, { ok: false, error: 'bad coords' });
    const dur = Math.max(10, Math.min(3000, Math.round(m.dur || 150)));   // ms; scroll/drag use longer
    try { await this._adbLong(serial, ['shell', 'input', 'swipe', ...a.map(String), String(dur)], 8000); this._rpcReply(ws, m, { ok: true }); }
    catch (e) { this._rpcReply(ws, m, { ok: false, error: String((e && e.message) || e) }); }
  }

  async inputText(serial, m, ws) {
    const text = String(m.text != null ? m.text : '');
    if (!text) return this._rpcReply(ws, m, { ok: false, state: 'empty', error: 'no text' });
    // `input text` wants %s for spaces; backslash-escape the chars the DEVICE shell would otherwise
    // interpret so they reach `input` literally. ASCII only - unicode needs an IME (out of scope).
    const enc = text.replace(/ /g, '%s').replace(/(["\\$`&;<>|()*?~#!'])/g, '\\$1');
    try {
      await this._adbLong(serial, ['shell', 'input', 'text', enc], 8000);
      this.emit('log', `input_text (${serial}) ${text.length} chars`);
      this._rpcReply(ws, m, { ok: true, chars: text.length });
    } catch (e) { this._rpcReply(ws, m, { ok: false, state: 'error', error: String((e && e.message) || e) }); }
  }

  /** adb that returns raw bytes (screencap is a PNG, not text) - separate from _adbLong which is utf8. */
  _adbBinary(serial, args, ms) {
    return new Promise((resolve, reject) => {
      execFile(this.adbPath, ['-s', serial, ...args], { encoding: 'buffer', timeout: ms || 15000, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (!err) return resolve(stdout);
          // v0.5.21: a timeout used to come back as "Command failed: <the adb command line>" - no reason.
          const e = new Error(AgentCore._adbErrText(err, stderr && stderr.toString(), ms || 15000));
          e.killed = !!(err.killed || err.signal);
          reject(e);
        });
    });
  }

  async screenshot(serial, m, ws) {
    try {
      // exec-out (not `shell`) so the PNG stream isn't corrupted by CRLF translation.
      const png = await this._adbBinary(serial, ['exec-out', 'screencap', '-p'], 15000);
      if (!png || !png.length) return this._rpcReply(ws, m, { ok: false, state: 'error', error: 'empty capture' });
      this.emit('log', `screenshot (${serial}) ${png.length}B`);
      this._rpcReply(ws, m, { ok: true, mime: 'image/png', b64: png.toString('base64'), bytes: png.length });
    } catch (e) { this._rpcReply(ws, m, { ok: false, state: 'error', error: String((e && e.message) || e) }); }
  }

  /** The screen as elements (v0.5.14, the CLI/MCP `read_screen`): what each thing says, what it is
      called, its resource-id and where its centre is, in device pixels. Lets an AI agent (or a person
      at a terminal) find buttons by name and learn Instagram's real ids for the posting flow.
      Read-only - like `screenshot` it changes nothing on the phone. Texts are cleaned on the phone
      (emails / phone numbers masked); no raw XML leaves it. */
  async uiDumpOp(serial, m, ws) {
    try {
      const nodes = igpost.parseDump(await this._uiDump(serial));
      if (!nodes.length) return this._rpcReply(ws, m, { ok: false, state: 'error', error: 'the screen could not be read (empty dump)' });
      const size = igpost.screenSize(nodes);
      const elements = igpost.uiElements(nodes, 400);
      this.emit('log', `ui_dump (${serial}) ${elements.length} elements, ${igpost.screenPkg(nodes)}`);
      this._rpcReply(ws, m, { ok: true, elements, w: size.w, h: size.h, pkg: igpost.screenPkg(nodes) });
    } catch (e) { this._rpcReply(ws, m, { ok: false, state: 'error', error: String((e && e.message) || e) }); }
  }

  /** Best-effort deep link into Instagram's Account Status. Not an officially documented scheme, so
      failure is normal — the classifier then returns UNKNOWN rather than guess (spec §21). Real-phone
      tuning may replace this with resource-id/text taps (Profile -> menu -> Account Status). */
  async _navigateAccountStatus(serial, uid) {
    try { await this._adbLong(serial, ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'instagram://account_status', '--user', String(uid)], 8000); } catch {}
  }

  async checkAccountStatus(serial, m, ws) {
    const uid = parseInt(m.uid != null ? m.uid : 0, 10);
    const pkg = String(m.package || 'com.instagram.android');
    if (!AgentCore._validPkg(pkg)) return this._rpcReply(ws, m, { ok: false, status: 'APP_ERROR', error: 'not a package name' });   // v0.5.16: see checkAppsInstalled
    if (!this._checking) this._checking = new Set();
    // One status check per physical phone at a time (spec §27) — never two navigating the same device.
    if (this._checking.has(serial)) return this._rpcReply(ws, m, { ok: false, state: 'device_busy', status: 'UNKNOWN', error: 'another check in progress' });
    this._checking.add(serial);
    const started = Date.now();
    try {
      if (!(await this._userExists(serial, uid))) return this._rpcReply(ws, m, { ok: false, status: 'PROFILE_UNAVAILABLE', error: 'PROFILE_NOT_FOUND' });
      if (!(await this._pkgInstalledForUser(serial, uid, pkg))) return this._rpcReply(ws, m, { ok: false, status: 'APP_ERROR', error: 'instagram not installed for this profile' });
      // Foreground Instagram for THIS profile (never the owner) then read the UI hierarchy.
      await this._startApp(serial, uid, pkg);
      await new Promise((r) => setTimeout(r, 2500));               // let the UI settle
      let xml = ''; try { xml = await this._uiDump(serial); } catch { xml = ''; }
      let r = instagram.classify(xml);
      // Logged in but the recommendation status isn't on screen yet — try Account Status once.
      if (r.status === 'UNKNOWN' && r.loggedInHome) {
        try {
          await this._navigateAccountStatus(serial, uid);
          await new Promise((res) => setTimeout(res, 2000));
          const r2 = instagram.classify(await this._uiDump(serial));
          if (r2.status !== 'UNKNOWN') r = r2;
        } catch {}
      }
      const dur = ((Date.now() - started) / 1000).toFixed(1);
      this.emit('log', `check_account_status (${serial}) user=${uid} -> ${r.status} conf=${r.confidence} in ${dur}s`);
      this._rpcReply(ws, m, { ok: true, status: r.status, confidence: r.confidence, evidence: r.evidence, reason: (r.evidence && r.evidence[0]) || r.status });
    } catch (e) {
      this._rpcReply(ws, m, { ok: false, status: 'APP_ERROR', error: String((e && e.message) || e) });
    } finally { this._checking.delete(serial); }
  }

  /** Is a live scrcpy/stream capture running on this phone (i.e. someone is watching it)? Human-priority
      abort signal for the diagnostic. */
  async _scrcpyRunning(serial) {
    // v0.5.16. Until now this searched `adb shell ps -A` for the word "scrcpy". On this stack that
    // can never be true AND could never be useful: the phone-side server is started as
    // `app_process / com.genymobile.scrcpy.Server ...`, so ps lists it as "app_process"; and
    // ws-scrcpy keeps it running on every connected phone whether or not anyone watches. The test
    // answered "nobody" about 3,100 times during the 2026-11-10 account check, VAs on the phones
    // included: "a person always wins" was written down and not enforced.
    // The agent knows the truth itself: every live video a person opens on this phone comes through
    // openTunnel(), marked by the backend (`watch: false` on open_stream). No adb call at all.
    const set = this._personStreams && this._personStreams[serial];
    if (!set || !set.size) return false;
    // A socket that is closing or closed no longer counts, even if its close event never arrived:
    // one lost event must not leave a phone "watched" (and refused by every check and post) forever.
    for (const sock of [...set]) if (sock.readyState > 1) set.delete(sock);
    return set.size > 0;
  }
  /** v0.5.16: is this stream a PERSON looking at the phone's screen? Only when the backend said so
      (`watch: false` -> person === true) and the stream is the live video (`action=proxy-adb`), not
      the device list (`action=multiplex`) the same viewer also opens. */
  static _countsAsPerson(person, query) {
    return person === true && /(^|&)action=proxy-adb(&|$)/.test(String(query || ''));
  }
  /** v0.5.16: remember a person's live video stream on a phone until its tunnel closes. */
  _trackPerson(serial, sock) {
    const all = this._personStreams || (this._personStreams = {});
    const set = all[serial] || (all[serial] = new Set());
    set.add(sock);
    const gone = () => { set.delete(sock); };
    sock.addEventListener('close', gone);
    sock.addEventListener('error', gone);
  }
  /** The ACTUAL foreground resumed activity: { uid, pkg } or null. We never conclude multi-user from
      this alone — assessMultiUser() in ig-diagnose-logic weighs it against the foreground USER. */
  async _foregroundActivity(serial) {
    let out = await this._adbLong(serial, ['shell', 'dumpsys', 'activity', 'activities'], 10000).catch(() => '');
    let m = out.match(/(?:mResumedActivity|topResumedActivity)[^\n]*\bu(\d+)\s+([A-Za-z0-9_.]+)\//);
    if (!m) { out = await this._adbLong(serial, ['shell', 'dumpsys', 'window'], 10000).catch(() => ''); m = out.match(/mCurrentFocus[^\n]*\bu(\d+)\s+([A-Za-z0-9_.]+)\//); }
    return m ? { uid: parseInt(m[1], 10), pkg: m[2] } : null;
  }

  // ===========================================================================================
  // Scheduled posting (v0.5.9, 2026-10-28). The backend plans a calendar of posts a month ahead
  // (per phone, per profile, random minute inside a window) and sends ONE `ig_post` at a time per
  // phone. Everything that touches the phone is here; everything that decides what a screen means
  // is in src/igpost.js (pure, tested without a phone). Rules that do not bend:
  //   * a person watching the phone wins: refused before, aborted during (the stream check);
  //   * one post per phone at a time (`_posting`), a second request answers device_busy;
  //   * the profile is switched exactly as the dashboard's switch does it (airplane cycle = fresh
  //     mobile IP for that account) unless the job says `fresh_ip:false`, and switched BACK after;
  //   * `mode:'capture'` runs the flow up to - never through - the Share button and returns what
  //     every screen showed (texts + ids, sanitized), which is how the selectors get tuned;
  //   * the reply says what was OBSERVED: `shared` only when the confirm step saw the post go.
  // ===========================================================================================
  _igDriver(serial, username) {
    const self = this;
    return {
      dump: () => self._uiDump(serial),
      primaryButton: () => self._primaryButton(serial),
      size: () => self._checkSize(serial),     // v0.5.26: for the fixed-spot taps on an unreadable screen
      tap: (x, y) => self._adbLong(serial, ['shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))], 8000),
      type: async (text) => {
        // `input text` in chunks: one long argument trips the device shell's line limit and %s
        // spaces are expanded per chunk. ASCII only (igpost.captionForDevice already stripped the rest).
        const safe = igpost.captionForDevice(text, 2000);
        for (let i = 0; i < safe.length; i += 120) {
          const enc = safe.slice(i, i + 120).replace(/ /g, '%s').replace(/(["\\$`&;<>|()*?~#!'])/g, '\\$1');
          await self._adbLong(serial, ['shell', 'input', 'text', enc], 10000);
        }
      },
      key: (name) => {
        const KEYS = { back: 4, home: 3, enter: 66, tab: 61, del: 67, move_end: 123 };   // del + move_end: clearing a pre-filled signup field (v0.5.23)
        return self._adbLong(serial, ['shell', 'input', 'keyevent', String(KEYS[name] || 4)], 8000);
      },
      // a finger drag (v0.5.14: moving the text Instagram wrote to its spot on the reel)
      swipe: (x1, y1, x2, y2, ms) => self._adbLong(serial, ['shell', 'input', 'swipe', ...[x1, y1, x2, y2].map((v) => String(Math.round(v))),
        String(Math.max(100, Math.min(3000, Math.round(ms || 900))))], 10000),
      wait: (ms) => new Promise((r) => setTimeout(r, ms)),
      screenshot: async () => { try { return await self._adbBinary(serial, ['exec-out', 'screencap', '-p'], 15000); } catch { return null; } },
      username,
    };
  }

  /** Switch the phone to a profile for an unattended job. Same mechanics as switchUser (am
      switch-user, verify, keep the screen on) with the airplane cycle optional. Returns the
      previous user id so the caller can put the phone back. */
  async _igSwitchTo(serial, uid, freshIp, log) {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const current = async () => (await this._adbLong(serial, ['shell', 'am', 'get-current-user'], 6000).catch(() => '')).trim();
    let before = await current();
    if (!/^\d+$/.test(before)) { await wait(1000); before = await current(); }
    // v0.5.16: a phone whose profile cannot be read is not moved. Until now a slow adb answer here
    // (the Mac, 22 phones) meant "previous = nothing": the visit ran, and the phone was LEFT on the
    // visited profile because nobody knew where to put it back.
    if (!/^\d+$/.test(before)) throw new Error('could not read which profile the phone is on (adb gave no answer) - nothing was switched');
    if (before === String(uid)) { log(`already on profile ${uid}`); return before; }
    await this._adbLong(serial, ['shell', 'am', 'switch-user', String(uid)], 12000).catch(() => {});
    await wait(2500);
    const cur = (await this._adbLong(serial, ['shell', 'am', 'get-current-user'], 6000).catch(() => '')).trim();
    if (cur !== String(uid)) throw new Error(`profile switch to ${uid} did not take (phone is on ${cur || '?'})`);
    log(`switched ${before || '?'} -> ${uid}`);
    const prep = await this._prepProfile(serial, uid, log);
    if (prep.wizard_off.length) await this._adbLong(serial, ['shell', 'input', 'keyevent', '3'], 5000).catch(() => {});
    if (freshIp) {
      if (!(await this._setAirplane(serial, true))) log('airplane ON did not verify (three attempts) - carrying on to OFF');
      await wait(1500);
      if (!(await this._setAirplane(serial, false))) log('airplane OFF did not verify (three attempts)');
      await wait(1500);
      await this._adbLong(serial, ['shell', 'svc', 'data', 'enable'], 6000).catch(() => {});
      const net = await this._waitForNetwork(serial, 20000);
      log(`airplane cycle: network ${net ? 'back (' + net + ')' : 'NOT back after 20 s'}`);
      if (!net) throw new Error('no network after the airplane cycle');
    }
    await this._keepScreenOn(serial, uid);
    await this._adbLong(serial, ['shell', 'input', 'keyevent', '224'], 5000).catch(() => {});   // KEYCODE_WAKEUP
    return before;
  }

  async igPost(serial, m, ws) {
    const uid = parseInt(m.uid != null ? m.uid : -1, 10);
    const mode = m.mode === 'capture' ? 'capture' : 'post';
    const pkg = 'com.instagram.android';
    const username = String(m.username || '');
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = Date.now();
    const secs = () => Math.round((Date.now() - t0) / 1000);
    const log = (x) => this.emit('log', `[post ${serial} u${uid}] ${x}`);
    const reply = (obj) => this._rpcReply(ws, m, Object.assign({ seconds: secs(), mode }, obj));
    if (!this._posting) this._posting = new Set();
    if (!(uid >= 0)) return reply({ ok: false, state: 'bad_request', error: 'uid missing' });
    if (this._posting.has(serial)) return reply({ ok: false, state: 'device_busy', error: 'another post is running on this phone' });
    if (this._checking && this._checking.has(serial)) return reply({ ok: false, state: 'device_busy', error: 'an account check is running on this phone' });
    this._posting.add(serial);
    let previous = null, tmp = null, driver = null;
    const viewerOpened = async () => this._scrcpyRunning(serial);
    try {
      if (await viewerOpened()) return reply({ ok: false, state: 'device_busy', error: 'someone is watching this phone' });
      if (!(await this._userExists(serial, uid))) return reply({ ok: false, state: 'profile_not_found', error: 'PROFILE_NOT_FOUND' });
      if (!(await this._pkgInstalledForUser(serial, uid, pkg))) return reply({ ok: false, state: 'app_not_installed', error: 'Instagram is not installed in this profile' });
      // 1) the profile
      previous = await this._igSwitchTo(serial, uid, m.fresh_ip !== false, log);
      // v0.5.16: nothing works in a profile that has not finished unlocking - not the gallery push
      // below (that profile's media store), not the sound link, not the launch. Wait for it HERE,
      // once, before any of them (it sat in front of the plain launch only, until the review).
      await this._waitUnlocked(serial, uid, 30000, log);
      if (await viewerOpened()) return reply({ ok: false, state: 'device_busy', error: 'a viewer opened during the post' });
      // 2) the clip, into THIS profile's gallery (newest item = what the gallery step picks)
      let landed = '';
      // The backend names the file by PATH; this computer adds its own device token (the same one
      // upload_media uses) - the token never travels in a job and never sits in a database row.
      const fileUrl = m.file_url ? String(m.file_url)
        : (m.file_path ? `${this.backend}${m.file_path}?token=${encodeURIComponent((this._loadTokens()[serial] || {}).device_token || (this.devices[serial] || {}).token || '')}` : '');
      if (fileUrl) {
        const name = String(m.file_name || 'reel.mp4').replace(/[\/\\\0]/g, '_');
        tmp = path.join(os.tmpdir(), `pd_post_${Date.now()}_${name}`);
        await this._download(fileUrl, tmp, 300000);
        landed = await this._pushToGallery(serial, tmp, name, uid);
        log(`clip in gallery: ${landed}`);
        await wait(1500);
      }
      if (await viewerOpened()) return reply({ ok: false, state: 'device_busy', error: 'a viewer opened during the post' });
      // 3) v0.5.25: the Instagram ACCOUNT the job names, when the profile holds several. Switched on
      // the profile page before anything else (a sound link opens in whichever account is active).
      const account = String(m.account || '').trim().replace(/^@/, '').toLowerCase();
      let accountSwitch = null;
      if (account) {
        await this._startApp(serial, uid, pkg);
        await wait(4000);
        driver = this._igDriver(serial, account);
        accountSwitch = await igcheck.switchAccount(driver, account, { appPkg: pkg });
        log(`account: ${accountSwitch.ok ? accountSwitch.state : 'FAILED ' + accountSwitch.why}`);
        if (!accountSwitch.ok) {
          const out = { ok: false, state: 'failed', step: 'account', why: accountSwitch.why, trace: accountSwitch.trace, agent_version: this.appVersion || AGENT_VERSION };
          if (m.evidence !== false) { const png = await driver.screenshot(); if (png && png.length) out.screenshot_b64 = png.toString('base64'); }
          return reply(out);
        }
        if (await viewerOpened()) return reply({ ok: false, state: 'device_busy', error: 'a viewer opened during the post' });
      }
      // 4) Instagram, in this profile: straight to the audio page when the job carries one
      const audio = String(m.audio_url || '').trim();
      if (audio && /^https?:\/\/(www\.)?instagram\.com\/[^\s\x00-\x1f\x7f]*$/i.test(audio)) {
        // The link is opened INSIDE Instagram only (v0.5.14). Until 0.5.13 a failed open fell back to
        // a plain VIEW, which a phone gives to its browser: on 2026-11-08 the sound link landed in
        // Vanadium and the post failed at "audio-page". Now: a VIEW addressed to Instagram's package
        // (Android picks its link handler), else its handler activity by name, else stop here.
        const bad = (r) => /error|exception|unable|does not exist|no activity/i.test(String(r));
        // v0.5.16: the link travels inside single quotes (_shq). A sound link with "&" in it used to
        // be cut at the "&" by the phone's shell, and what followed was run as a command.
        let r = await this._adbLong(serial, ['shell', 'am', 'start', '--user', String(uid), '-a', 'android.intent.action.VIEW', '-d', this._shq(audio), '-p', pkg], 10000).catch((e) => 'Error ' + e);
        if (bad(r)) r = await this._adbLong(serial, ['shell', 'am', 'start', '--user', String(uid), '-n', `${pkg}/com.instagram.url.UrlHandlerActivity`, '-d', this._shq(audio)], 10000).catch((e) => 'Error ' + e);
        if (bad(r)) throw new Error('Instagram would not open the sound link: ' + String(r).trim().slice(0, 160));
        log('opened the audio link in Instagram');
        // v0.5.25: stop the song before the screen is read - a playing sound page never reads.
        await wait(3500);
        await this._adbLong(serial, ['shell', 'input', 'keyevent', '127'], 5000).catch(() => {});   // KEYCODE_MEDIA_PAUSE
        await wait(500);
      } else if (!account) {
        await this._startApp(serial, uid, pkg);
      }
      await wait(4000);
      // 5) the flow
      driver = this._igDriver(serial, account || username);
      // v0.5.14: words Instagram itself writes on the reel, at the owner's spot (shares of the reel).
      const overlayText = igpost.overlayForDevice(m.text || '');
      const overlay = overlayText ? { text: overlayText, x: Number(m.text_x), y: Number(m.text_y) } : null;
      const base = audio ? igpost.FLOW_REEL_WITH_AUDIO : igpost.FLOW_REEL;
      const flow = overlay ? igpost.withText(base) : base;
      const caption = igpost.captionForDevice(m.caption || '', 2000);
      let textShot = null;   // a test run with text: the editor with the text on the clip is the picture that matters
      const result = await igpost.run(driver, flow, {
        caption, mode, username: account || username, overlay, appPkg: pkg,
        onStep: async (step, label) => {
          log(`step ${step.name}: ${label}`);
          if (mode === 'capture' && step.name === 'text-place' && m.evidence !== false) { await wait(1000); textShot = await driver.screenshot(); }
        },
        abort: () => false,   // the stream check is async; checked between phases above and below instead
      });
      delete result.nodes;
      if (await viewerOpened() && result.state !== 'shared') result.state = 'aborted';
      const out = { ok: result.ok, state: result.state, step: result.step, why: result.why || '', trace: (accountSwitch ? accountSwitch.trace : []).concat(result.trace || []), screen: result.screen,
        flow: (audio ? 'audio' : 'gallery') + (overlay ? '+text' : ''), gallery: landed,
        agent_version: this.appVersion || AGENT_VERSION };   // v0.5.20: which app ran it (2026-11-13: was it the fixed one?)
      if (result.pkg) out.pkg = result.pkg;
      if (mode === 'capture') out.screens = result.screens;
      if ((!result.ok || mode === 'capture') && m.evidence !== false) {
        const png = (result.ok && textShot && textShot.length) ? textShot : await driver.screenshot();
        if (png && png.length) out.screenshot_b64 = png.toString('base64');
      }
      log(`-> ${out.state}${out.why ? ' (' + out.why + ')' : ''} at step ${out.step} in ${secs()} s`);
      return reply(out);
    } catch (e) {
      const err = String((e && e.message) || e);
      log(`failed: ${err}`);
      const out = { ok: false, state: 'failed', why: 'exception', error: err.slice(0, 300) };
      try { if (driver && m.evidence !== false) { const png = await driver.screenshot(); if (png && png.length) out.screenshot_b64 = png.toString('base64'); } } catch {}
      return reply(out);
    } finally {
      try { if (tmp) fs.unlinkSync(tmp); } catch {}
      try { await this._adbLong(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME'], 5000); } catch {}
      // Put the phone back on the profile it was on, so a VA who opens it next sees what they left.
      if (previous && m.restore_user !== false && previous !== String(uid)) {
        try { await this._adbLong(serial, ['shell', 'am', 'switch-user', String(previous)], 12000); log(`restored profile ${previous}`); } catch {}
      }
      try { this.devices[serial] && (this.devices[serial]._metaCache = null); } catch {}
      this._sendMeta(serial, ws);
      this._posting.delete(serial);
    }
  }

  /** Which Instagram account lives in this profile. Opens the app for that user, taps the profile
      tab, reads the title. Switches the phone's current user only if it has to (the app of a
      background user cannot be brought to the front), and back again. */
  async igWhoami(serial, m, ws) {
    const uid = parseInt(m.uid != null ? m.uid : -1, 10);
    const pkg = 'com.instagram.android';
    const t0 = Date.now();
    const log = (x) => this.emit('log', `[whoami ${serial} u${uid}] ${x}`);
    const reply = (obj) => this._rpcReply(ws, m, Object.assign({ seconds: Math.round((Date.now() - t0) / 1000), uid }, obj));
    if (!this._posting) this._posting = new Set();
    if (!(uid >= 0)) return reply({ ok: false, state: 'bad_request', error: 'uid missing' });
    if (this._posting.has(serial)) return reply({ ok: false, state: 'device_busy', error: 'another job is running on this phone' });
    this._posting.add(serial);
    let previous = null;
    try {
      if (await this._scrcpyRunning(serial)) return reply({ ok: false, state: 'device_busy', error: 'someone is watching this phone' });
      if (!(await this._userExists(serial, uid))) return reply({ ok: false, state: 'profile_not_found', error: 'PROFILE_NOT_FOUND' });
      if (!(await this._pkgInstalledForUser(serial, uid, pkg))) return reply({ ok: true, state: 'app_not_installed', username: '', status: 'APP_ERROR' });
      previous = await this._igSwitchTo(serial, uid, false, log);
      await this._waitUnlocked(serial, uid, 30000, log);
      await this._startApp(serial, uid, pkg);
      await new Promise((r) => setTimeout(r, 3500));
      const driver = this._igDriver(serial, '');
      const r = await igpost.run(driver, igpost.FLOW_WHOAMI, { mode: 'post' });
      const status = instagram.classify(await driver.dump().catch(() => '')).status;
      const username = r.ok && r.nodes ? igpost.usernameFrom(r.nodes) : '';
      log(`-> ${username ? '@' + username : 'no username'} (${status}, step ${r.step})`);
      // v0.5.12: the backend's Analytics sweep asks for the account's numbers in the same visit
      // (`stats: true`): header counts, professional-dashboard views, reel plays. Read-only; a
      // viewer opening the phone stops it. Older backends never send the flag.
      let stats;
      if (m.stats && username && status !== 'LOGIN_REQUIRED') {
        try {
          stats = await igstats.collect(driver, r.nodes, { username, abort: () => this._scrcpyRunning(serial) });
          log(`   stats: ${stats.followers} followers, views ${stats.views}, reels ${stats.reels_views}/${stats.reels_counted}${stats.why.length ? ' (' + stats.why.join('; ') + ')' : ''}`);
        } catch (e) {
          stats = { error: String((e && e.message) || e).slice(0, 200) };
        }
      }
      return reply({ ok: true, state: username ? 'found' : 'not_found', username, status, step: r.step, why: r.why || '', screen: r.screen, stats });
    } catch (e) {
      return reply({ ok: false, state: 'failed', error: String((e && e.message) || e).slice(0, 300) });
    } finally {
      try { await this._adbLong(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME'], 5000); } catch {}
      if (previous && previous !== String(uid)) { try { await this._adbLong(serial, ['shell', 'am', 'switch-user', String(previous)], 12000); } catch {} }
      this._posting.delete(serial);
    }
  }

  // ===========================================================================================
  // The daily account check (v0.5.15, 2026-11-08): op `ig_check`, one profile per call. The backend
  // runs it at 4:00 AM New York on every profile of every phone (and for the "Check" buttons), ONE
  // profile at a time per phone. What a screen is, what its numbers mean and where a tap may land is
  // all in src/igcheck.js (pure, tested with the farm's own screens); this part only moves the
  // phone, and logs every step:
  //   guards (one job per phone, nobody watching, the profile exists, Instagram is installed)
  //   -> switch to the profile (no airplane cycle) -> settle (its home screen resumed, no lock
  //   screen) -> start Instagram and VERIFY it is in front -> igcheck.check() -> HOME + switch back
  //   -> reply. The phone is put back BEFORE the reply, so the backend's next profile for this phone
  //   never finds it still busy. A viewer opening the phone at any moment ends it (device_busy).
  // Why the settle + verify: until 0.5.14 whoami started Instagram 2.5 s into `am switch-user`
  // without looking, which is the prime suspect for "only the current profile is ever read".
  // ===========================================================================================
  /** What is in front: the resumed activity ({uid, pkg}) and whether the lock screen is up.
      `dumpsys activity activities` first; `dumpsys window` only when that one does not say. */
  async _checkFront(serial) {
    const act = igcheck.parseActivities(await this._adbLong(serial, ['shell', 'dumpsys', 'activity', 'activities'], 10000).catch(() => ''));
    let keyguard = act.keyguard, resumed = act.resumed;
    if (keyguard == null || !resumed) {
      const w = igcheck.parseWindow(await this._adbLong(serial, ['shell', 'dumpsys', 'window'], 10000).catch(() => ''));
      if (keyguard == null) keyguard = w.keyguard;
      if (!resumed && w.focus && w.focus.cls) resumed = w.focus;
    }
    return { resumed, keyguard: !!keyguard };
  }
  /** The screen size (for the unlock swipe), once per phone. */
  async _checkSize(serial) {
    const dev = this.devices && this.devices[serial];
    if (dev && dev._wmSize) return dev._wmSize;
    const s = igcheck.parseWmSize(await this._adbLong(serial, ['shell', 'wm', 'size'], 5000).catch(() => '')) || { w: 1080, h: 2400 };
    if (dev) dev._wmSize = s;
    return s;
  }
  /** A lock screen in the way: dismiss-keyguard, then MENU, then a swipe up from 85 % to 30 % of the
      height. Farm profiles have no PIN (`_prepProfile`); one that does stays locked and is reported.
      `guard` (the viewer check) runs before each of the three and after the last wait: a person who
      opens the phone in the middle gets no MENU press and no swipe (review 2026-11-08). */
  async _checkUnlock(serial, guard) {
    const g = guard || (async () => {});
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await g();
    await this._adbLong(serial, ['shell', 'wm', 'dismiss-keyguard'], 6000).catch(() => {});
    await wait(700);
    await g();
    await this._adbLong(serial, ['shell', 'input', 'keyevent', '82'], 5000).catch(() => {});
    await wait(700);
    await g();
    const s = await this._checkSize(serial);
    await this._adbLong(serial, ['shell', 'input', 'swipe', String(Math.round(s.w / 2)), String(Math.round(s.h * 0.85)), String(Math.round(s.w / 2)), String(Math.round(s.h * 0.3)), '300'], 6000).catch(() => {});
    await wait(1000);
    await g();
  }
  /** Step 3: up to 15 s for the switch to finish - the profile's own screen resumed (user u<uid>)
      and nothing on top of it. Never fails the check: the launch below verifies again. */
  async _checkSettle(serial, uid, guard, log, trace) {
    const t0 = Date.now();
    let last = '';
    // v0.5.16: what was in front when the wait ended goes into the reply's trace (see _checkLaunch).
    // Note what it can and cannot tell: "u12 com.android.settings" here is Android's placeholder
    // home screen (FallbackHome), shown while profile 12 is still LOCKED - the switch has reached
    // the screen, the profile cannot open an app yet. Only _waitUnlocked knows that.
    const done = (ok) => { if (trace) trace.push({ name: 'settle', ok, matched: (last || 'nothing seen').slice(0, 118), ms: Date.now() - t0 }); return ok; };
    while (Date.now() - t0 < 15000) {
      const f = await this._checkFront(serial);
      const r = f.resumed;
      const seen = `${r ? 'u' + r.uid + ' ' + r.pkg : 'nothing resumed'}${f.keyguard ? ', lock screen up' : ''}`;
      if (seen !== last) { log(`settle: ${seen}`); last = seen; }
      if (r && r.uid === uid && !f.keyguard) return done(true);
      await guard();
      if (f.keyguard) await this._checkUnlock(serial, guard);
      else await new Promise((res) => setTimeout(res, 1000));
      await guard();
    }
    log(`settle: still "${last}" after 15 s - carrying on, the launch checks for itself`);
    return done(false);
  }
  /** Step 4: start Instagram in this profile and make sure it is REALLY in front: the resumed
      activity is Instagram's for this user, or the screen dump is Instagram's (Android's own
      "Allow Instagram to send you notifications?" counts - the visit answers it). Three tries. */
  async _checkLaunch(serial, uid, pkg, guard, log, trace = []) {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const ours = (p) => p === pkg || /permissioncontroller/.test(String(p || ''));
    // What the wait and each try did ALSO goes into the reply's trace: the backend keeps it per
    // profile and Monitoring shows it under "What the phone saw". The 672 failures of 2026-11-10
    // came back with an empty trace and a home screen, so their cause had to be worked out from
    // how long they took. Package names, profile numbers and Android's own words only - nothing of
    // an account.
    const t0 = Date.now();
    const note = (name, ok, matched) => { const e = { name, ok: !!ok, matched: String(matched).slice(0, 118), ms: Date.now() - t0 }; trace.push(e); return e; };
    // v0.5.16: a profile just switched to may still be locked - nothing launches until it unlocks.
    const st = await this._waitUnlocked(serial, uid, 30000, log, guard);
    note('unlock', st === 'RUNNING_UNLOCKED' || st == null, `${st || 'state unknown'} after ${Math.round((Date.now() - t0) / 1000)} s`);
    await guard();
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) { await guard(); await this._adbLong(serial, ['shell', 'input', 'keyevent', '3'], 5000).catch(() => {}); await wait(1500); }
      await guard();
      let how, shown, out, icon = null;
      if (attempt === 3) {
        // The last try: the icon on the home screen, as a person opens it. ONLY when Android says
        // the screen in front is the TARGET profile's: a tap goes to whatever is in front, and if
        // a switch was accepted but never reached the screen, that is another profile's home and
        // another profile's Instagram - which would then be read and stored under this profile
        // (review 2026-11-10). The start commands above cannot do that: they carry --user N.
        const home = await this._checkFront(serial);
        if (home.resumed && home.resumed.uid === uid && !home.keyguard) {
          icon = igcheck.launcherIconTarget(igpost.parseDump(await this._checkDump(serial)), 'Instagram');
        }
        await guard();   // those looks took seconds: nobody may have opened the phone since
      }
      if (icon) {
        out = await this._adbLong(serial, ['shell', 'input', 'tap', String(icon.x), String(icon.y)], 8000).catch((e) => 'Error: ' + ((e && e.message) || e));
        how = shown = `icon at ${icon.x},${icon.y}`;
        await wait(2000);
      } else {
        const r = await this._startApp(serial, uid, pkg, 25000);
        out = r.out; shown = r.comp || 'MAIN/LAUNCHER intent'; how = r.comp ? 'component' : 'MAIN/LAUNCHER intent';
      }
      const said = [/Status: \w+/, /LaunchState: \w+/, /TotalTime: \d+/, /Error[^\n]*/].map((re) => (re.exec(out) || [''])[0]).filter(Boolean).join(', ')
        || String(out).split('\n')[0].slice(0, 120);
      log(`launch ${attempt}/3 (${shown}): ${said}`);
      const tried = note(`launch ${attempt}/3`, false, `${how}${said ? ': ' + said : ''}`);
      for (let i = 0; i < 4; i++) {
        await wait(1500);
        await guard();
        const f = await this._checkFront(serial);
        if (f.resumed && f.resumed.uid === uid && ours(f.resumed.pkg) && !f.keyguard) { tried.ok = true; log(`Instagram in front (u${uid}, ${f.resumed.pkg})`); return true; }
        const pk = igpost.screenPkg(igpost.parseDump(await this._checkDump(serial)));
        // The screen's package alone decides only while Android does not name ANOTHER profile in
        // front: an Instagram that belongs to someone else's profile is not the one to read.
        if (ours(pk) && !(f.resumed && f.resumed.uid !== uid)) { tried.ok = true; log(`Instagram in front (screen: ${pk})`); return true; }
        if (i === 3) {
          const where = `resumed ${f.resumed ? 'u' + f.resumed.uid + ' ' + f.resumed.pkg : '?'}, screen ${pk || 'unreadable'}${f.keyguard ? ', lock screen up' : ''}`;
          log(`not in front: ${where}`);
          note('front', false, where);
        }
        if (f.keyguard) await this._checkUnlock(serial, guard);   // seconds after the last guard: it checks again itself
      }
    }
    return false;
  }
  /** A fresh `uiautomator dump`: the old file is removed first, so a dump that fails ("could not get
      idle state" while something animates) is an empty screen, never the previous screen again.
      Its own file name: an MCP read_screen on the same phone uses pd_ui.xml. */
  async _checkDump(serial) {
    const f = '/sdcard/pd_check.xml';
    for (let i = 0; i < 2; i++) {
      const out = await this._adbLong(serial, ['shell', `rm -f ${f}; uiautomator dump ${f}`], 20000).catch((e) => 'ERROR ' + ((e && e.message) || ''));
      if (/dumped to/i.test(out)) {
        const xml = await this._adbLong(serial, ['shell', 'cat', f], 10000).catch(() => '');
        if (xml.includes('<hierarchy')) return xml;
      }
      await new Promise((r) => setTimeout(r, 800));
    }
    return '';
  }
  /** The driver igcheck.check() moves the phone with: igPost's taps / keys / swipes plus a fresh
      dump, the viewer check, a re-launch, a profile opened by its link (another account of this
      app) and the unlock. A username only reaches the shell after the strict username check. */
  _checkDriver(serial, uid, pkg, guard) {
    const self = this;
    const sh = (args, ms) => self._adbLong(serial, ['shell', ...args], ms || 10000);
    return Object.assign({}, this._igDriver(serial, ''), {
      dump: () => self._checkDump(serial),
      now: () => Date.now(),
      viewer: () => self._scrcpyRunning(serial),
      launch: () => self._startApp(serial, uid, pkg, 25000).then((r) => r.out).catch(() => ''),
      openProfile: (u) => (/^[a-z0-9._]{1,30}$/i.test(String(u || ''))
        ? sh(['am', 'start', '-W', '--user', String(uid), '-a', 'android.intent.action.VIEW', '-d', `https://www.instagram.com/${u}/`, '-p', pkg], 25000).catch(() => '')
        : Promise.resolve('')),
      // the viewer check between the unlock's steps; its error ends the visit as device_busy (igcheck)
      unlock: () => self._checkUnlock(serial, guard),
    });
  }
  /** The phone's own date (YYYY-MM-DD, its time zone): a restriction "Ends on Nov 24, 2026" is
      compared with the day the phone is in, not the computer's. */
  async _checkToday(serial) {
    const v = (await this._adbLong(serial, ['shell', 'date', '+%F'], 5000).catch(() => '')).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  async igCheck(serial, m, ws) {
    const uid = parseInt(m.uid != null ? m.uid : -1, 10);
    const pkg = igcheck.IG_PKG;
    const t0 = Date.now();
    const log = (x) => this.emit('log', `[check ${serial} u${uid}] ${x}`);
    // v0.5.17: dm_unread (the Messages badge, null = not read) and account_status (Instagram's own
    // Account status page, only with `status_page: true`; null = not asked / not read) - both opt-in
    // keys an older backend simply ignores
    const base = { uid, agent_version: this.appVersion || AGENT_VERSION, username: '', accounts: [], notices: [], remembered: [], why: '', screens: [], trace: [],
      dm_unread: null, account_status: null };
    const reply = (obj) => this._rpcReply(ws, m, Object.assign({}, base, obj, { uid, seconds: Math.round((Date.now() - t0) / 1000) }));
    if (!(uid >= 0)) return reply({ ok: false, state: 'bad_request', status: 'UNKNOWN', why: 'uid missing' });
    if (!this._posting) this._posting = new Set();
    if (this._posting.has(serial)) return reply({ ok: false, state: 'device_busy', status: 'UNKNOWN', why: 'another job is running on this phone' });
    if ((this._checking && this._checking.has(serial)) || (this._igDiag && this._igDiag.has(serial))) {
      return reply({ ok: false, state: 'device_busy', status: 'UNKNOWN', why: 'another check is running on this phone' });
    }
    this._posting.add(serial);
    let previous = null, touched = false, out = null;
    const guard = async () => { if (await this._scrcpyRunning(serial)) throw Object.assign(new Error('a viewer opened the phone'), { viewer: true }); };
    try {
      out = await this._igCheckVisit(serial, m, uid, pkg, t0, guard, log, (p) => { previous = p; touched = true; });
    } catch (e) {
      if (e && e.viewer) { log('a viewer opened the phone - stopped'); out = { ok: false, state: 'device_busy', status: 'UNKNOWN', why: 'viewer_opened' }; }
      else { const err = String((e && e.message) || e).slice(0, 300); log(`failed: ${err}`); out = { ok: false, state: 'failed', status: 'UNKNOWN', why: 'exception', error: err }; }
    } finally {
      // Put the phone back as it was BEFORE replying: Instagram closed to the home screen, and the
      // profile a VA left it on - so whoever opens it next, or the backend's next profile, finds it
      // free. Only when this visit moved the phone: a phone someone was already watching is untouched.
      if (touched) {
        try { await this._adbLong(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME'], 5000); } catch {}
        if (previous && previous !== String(uid)) {
          try { await this._adbLong(serial, ['shell', 'am', 'switch-user', String(previous)], 12000); log(`restored profile ${previous}`); } catch {}
        }
        try { this.devices[serial] && (this.devices[serial]._metaCache = null); } catch {}
        this._sendMeta(serial, ws);
      }
      this._posting.delete(serial);
    }
    reply(out);
  }
  /** The visit itself (everything between the guards and putting the phone back). Returns the reply. */
  async _igCheckVisit(serial, m, uid, pkg, t0, guard, log, setPrevious) {
    const shotInto = async (out) => {   // the screen as it is, only for a result that is not a clean read
      try { const png = await this._adbBinary(serial, ['exec-out', 'screencap', '-p'], 15000); if (png && png.length) out.screenshot_b64 = png.toString('base64'); } catch {}
    };
    if (await this._scrcpyRunning(serial)) return { ok: false, state: 'device_busy', status: 'UNKNOWN', why: 'someone is watching this phone' };
    if (!(await this._userExists(serial, uid))) return { ok: false, state: 'profile_not_found', status: 'UNKNOWN', why: 'profile is gone from the phone' };
    if (!(await this._pkgInstalledForUser(serial, uid, pkg))) {
      log('Instagram is not installed in this profile');
      return { ok: true, state: 'no_app', status: 'APP_ERROR', why: 'Instagram is not installed in this profile' };
    }
    setPrevious(null);   // from here on the phone is ours to put back (HOME at least, even if the switch throws)
    const previous = await this._igSwitchTo(serial, uid, false, log);
    setPrevious(previous);
    await guard();
    // v0.5.16: how the start went (what was in front after the switch, the profile's lock state and
    // how long the wait for it took, what Android answered to each launch try) heads the reply's
    // trace, for a good read and a failed one alike. On Monitoring: Details -> What the phone saw.
    const started = [];
    await this._checkSettle(serial, uid, guard, log, started);
    if (!(await this._checkLaunch(serial, uid, pkg, guard, log, started))) {
      const out = { ok: true, state: 'unreadable', status: 'UNKNOWN', why: 'ig_not_in_front', trace: started };
      const nodes = igpost.parseDump(await this._checkDump(serial));
      if (nodes.length) out.screens = [{ at: 'not_in_front', pkg: igpost.screenPkg(nodes), ...igpost.describe(nodes, '') }];
      if (m.shot) await shotInto(out);
      log('-> unreadable: Instagram would not come to the front');
      return out;
    }
    const today = await this._checkToday(serial);
    const driver = this._checkDriver(serial, uid, pkg, guard);
    // The visit gets what is left of ~250 s (the backend waits 300; putting the phone back needs some).
    const r = await igcheck.check(driver, {
      appPkg: pkg, insights: m.insights !== false, others: m.others !== false, status_page: m.status_page === true, today,
      budgetMs: Math.max(60000, 250000 - (Date.now() - t0)), log: (x) => log(`  ${x}`),
    });
    if (r.aborted) { delete r.aborted; log('a viewer opened the phone - stopped'); return Object.assign(r, { ok: false, state: 'device_busy', status: 'UNKNOWN', why: 'viewer_opened' }); }
    const out = Object.assign({ ok: true }, r);
    // The backend keeps 80 trace entries. The start comes first; of a longer visit the LAST steps
    // stay (where it stopped is what gets looked at).
    out.trace = started.concat((Array.isArray(out.trace) ? out.trace : []).slice(-(80 - started.length)));
    if (m.shot && out.state !== 'checked') await shotInto(out);
    const a = out.accounts[0];
    log(`-> ${out.state} / ${out.status}${out.username ? ' @' + out.username : ''}${a && a.followers != null ? ', ' + a.followers + ' followers' : ''}`
      + `${out.accounts.length > 1 ? ', ' + (out.accounts.length - 1) + ' other account(s)' : ''}${out.notices.length ? ', ' + out.notices.length + ' notice(s)' : ''}`
      + `${a && a.insights ? ', insights' + (a.insights.why.length ? ' (' + a.insights.why.length + ' missing)' : '') : ''}`
      + `${out.dm_unread != null ? ', ' + out.dm_unread + ' unread DM(s)' : ''}${out.account_status ? ', Account status ' + out.account_status.state : ''}`
      + `${out.why ? ' (' + out.why + ')' : ''} in ${Math.round((Date.now() - t0) / 1000)} s`);
    return out;
  }

  /** One USA target visit for the backend's engagement runner (v0.5.22, posting/engage.py):
      switch to the profile, deep-link the account INSIDE Instagram (the audio-link lesson: never a
      plain VIEW - that lands in the browser), let igengage.js do the taps. ONE target per op - the
      backend sends one at a time, the way ig_check is driven. Follows/likes only; never comments,
      never DMs; a viewer opening the phone stops it. */
  async igEngage(serial, m, ws) {
    const uid = parseInt(m.uid != null ? m.uid : -1, 10);
    const target = String(m.username || '').trim().replace(/^@/, '').toLowerCase();
    const pkg = 'com.instagram.android';
    const t0 = Date.now();
    const log = (x) => this.emit('log', `[engage ${serial} u${uid}] ${x}`);
    const reply = (obj) => this._rpcReply(ws, m, Object.assign({ seconds: Math.round((Date.now() - t0) / 1000), uid }, obj));
    if (!(uid >= 0)) return reply({ ok: false, state: 'bad_request', why: 'uid missing' });
    if (!/^[a-z0-9._]{1,30}$/.test(target)) return reply({ ok: false, state: 'bad_request', why: 'that is not an Instagram username' });
    if (!this._posting) this._posting = new Set();
    if (this._posting.has(serial)) return reply({ ok: false, state: 'device_busy', why: 'another job is running on this phone' });
    this._posting.add(serial);
    let previous = null;
    let driver = null;
    try {
      if (await this._scrcpyRunning(serial)) return reply({ ok: false, state: 'device_busy', why: 'someone is watching this phone' });
      if (!(await this._userExists(serial, uid))) return reply({ ok: false, state: 'profile_not_found', why: 'the profile is gone from the phone' });
      if (!(await this._pkgInstalledForUser(serial, uid, pkg))) return reply({ ok: false, state: 'no_app', why: 'Instagram is not installed in this profile' });
      previous = await this._igSwitchTo(serial, uid, false, log);
      await this._waitUnlocked(serial, uid, 30000, log);
      if (await this._scrcpyRunning(serial)) return reply({ ok: false, state: 'device_busy', why: 'someone is watching this phone' });
      const url = `https://www.instagram.com/${target}/`;
      const bad = (r) => /error|exception|unable|does not exist|no activity/i.test(String(r));
      let r = await this._adbLong(serial, ['shell', 'am', 'start', '--user', String(uid), '-a', 'android.intent.action.VIEW', '-d', this._shq(url), '-p', pkg], 10000).catch((e) => 'Error ' + e);
      if (bad(r)) r = await this._adbLong(serial, ['shell', 'am', 'start', '--user', String(uid), '-n', `${pkg}/com.instagram.url.UrlHandlerActivity`, '-d', this._shq(url)], 10000).catch((e) => 'Error ' + e);
      if (bad(r)) return reply({ ok: false, state: 'failed', why: 'the profile would not open', error: String(r).trim().slice(0, 160) });
      log(`opened instagram.com/${target}`);
      await new Promise((res) => setTimeout(res, 4000));
      driver = this._igDriver(serial, target);
      const r2 = await igengage.run(driver, target, {
        follow: m.follow !== false,
        like_posts: parseInt(m.like_posts, 10) || 0,
        abort: async () => this._scrcpyRunning(serial),
      });
      const out = { ok: r2.state === 'visited', state: r2.state, followed: !!r2.followed, already_following: !!r2.already_following,
        requested: !!r2.requested, liked: r2.liked || 0, why: r2.why || '', trace: r2.trace || [], agent_version: this.appVersion || AGENT_VERSION };
      if (out.state !== 'visited' && m.shot !== false) {
        try { const png = await driver.screenshot(); if (png && png.length) out.screenshot_b64 = png.toString('base64'); } catch {}
      }
      log(`-> ${out.state}${out.followed ? ', followed' : out.requested ? ', requested' : out.already_following ? ', already following' : ''}, liked ${out.liked}${out.why ? ' (' + out.why + ')' : ''}`);
      return reply(out);
    } catch (e) {
      const err = String((e && e.message) || e);
      log(`failed: ${err}`);
      const out = { ok: false, state: 'failed', why: 'exception', error: err.slice(0, 300) };
      try { if (driver) { const png = await driver.screenshot(); if (png && png.length) out.screenshot_b64 = png.toString('base64'); } } catch {}
      return reply(out);
    } finally {
      // the phone back as it was, BEFORE the reply - the same courtesy ig_check pays
      try { await this._adbLong(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME'], 5000); } catch {}
      if (previous && previous !== String(uid)) {
        try { await this._adbLong(serial, ['shell', 'am', 'switch-user', String(previous)], 12000); log(`restored profile ${previous}`); } catch {}
      }
      try { this.devices[serial] && (this.devices[serial]._metaCache = null); } catch {}
      this._sendMeta(serial, ws);
      this._posting.delete(serial);
    }
  }

  /** Threads login for the backend's thlogin runner (v0.5.24, app/thlogin.py): launch
      com.instagram.barcelona on the profile and tap "Continue as @user" - a Threads account IS
      the profile's Instagram account, so there is nothing to type. The igEngage shell (busy-set,
      no live viewer, real profile switch, HOME + previous profile restored in `finally`) around
      the screen-driven walk in thlogin.js. NO airplane cycle: login is not IP-sensitive (the
      account is already the phone's own), and the cycle would only slow every profile down. */
  async thLogin(serial, m, ws) {
    const uid = parseInt(m.uid != null ? m.uid : -1, 10);
    const pkg = 'com.instagram.barcelona';
    const t0 = Date.now();
    const secs = () => Math.round((Date.now() - t0) / 1000);
    const log = (x) => this.emit('log', `[threads ${serial} u${uid}] ${x}`);
    const reply = (obj) => this._rpcReply(ws, m, Object.assign({ seconds: secs(), uid }, obj));
    if (!(uid >= 0)) return reply({ ok: false, state: 'bad_request', why: 'uid missing' });
    if (!this._posting) this._posting = new Set();
    if (this._posting.has(serial)) return reply({ ok: false, state: 'device_busy', why: 'another job is running on this phone' });
    this._posting.add(serial);
    let previous = null;
    let driver = null;
    try {
      if (await this._scrcpyRunning(serial)) return reply({ ok: false, state: 'device_busy', why: 'someone is watching this phone' });
      if (!(await this._userExists(serial, uid))) return reply({ ok: false, state: 'profile_not_found', why: 'the profile is gone from the phone' });
      if (!(await this._pkgInstalledForUser(serial, uid, pkg))) return reply({ ok: false, state: 'not_installed', why: 'Threads is not installed on this profile' });
      previous = await this._igSwitchTo(serial, uid, false, log);
      await this._waitUnlocked(serial, uid, 30000, log);
      if (await this._scrcpyRunning(serial)) return reply({ ok: false, state: 'device_busy', why: 'someone is watching this phone' });
      await this._startApp(serial, uid, pkg);
      await new Promise((res) => setTimeout(res, 4000));
      driver = this._igDriver(serial, String(m.username || ''));
      const out = await thlogin.run(driver, { uid, username: String(m.username || ''), abort: async () => this._scrcpyRunning(serial) });
      out.agent_version = this.appVersion || AGENT_VERSION;
      out.uid = uid;
      if (!out.ok && !out.screenshot_b64) {
        try { const png = await driver.screenshot(); if (png && png.length) out.screenshot_b64 = png.toString('base64'); } catch {}
      }
      log(`-> ${out.state}${out.why ? ' (' + out.why + ')' : ''}${out.username ? ' as @' + out.username : ''} in ${secs()} s`);
      return reply(out);
    } catch (e) {
      const err = String((e && e.message) || e);
      log(`failed: ${err}`);
      const out = { ok: false, state: 'failed', why: 'exception', error: err.slice(0, 300) };
      try { if (driver) { const png = await driver.screenshot(); if (png && png.length) out.screenshot_b64 = png.toString('base64'); } } catch {}
      return reply(out);
    } finally {
      try { await this._adbLong(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME'], 5000); } catch {}
      if (previous && previous !== String(uid)) {
        try { await this._adbLong(serial, ['shell', 'am', 'switch-user', String(previous)], 12000); log(`restored profile ${previous}`); } catch {}
      }
      try { this.devices[serial] && (this.devices[serial]._metaCache = null); } catch {}
      this._sendMeta(serial, ws);
      this._posting.delete(serial);
    }
  }

  /** One account-creation phase for the backend's igcreate runner (v0.5.23, app/igcreate.py).
      The same shell as igEngage - busy-set, no live viewer, real profile switch, HOME + previous
      profile restored in `finally` - around the screen-driven walk in igcreate.js. `start` is
      the only phase that cycles airplane mode for a fresh IP (the others must not break a flow
      that is already halfway through, and the airplane cycle is what loses the code SMS). */
  async igSignupPhase(serial, m, ws, phase) {
    const uid = parseInt(m.uid != null ? m.uid : -1, 10);
    const pkg = 'com.instagram.android';
    const t0 = Date.now();
    const secs = () => Math.round((Date.now() - t0) / 1000);
    const log = (x) => this.emit('log', `[igcreate ${phase} ${serial} u${uid}] ${x}`);
    const reply = (obj) => this._rpcReply(ws, m, Object.assign({ seconds: secs(), phase }, obj));
    if (!(uid >= 0)) return reply({ ok: false, state: 'bad_request', why: 'uid missing' });
    if (phase === 'start' && !/^\d{6,15}$/.test(String(m.phone || '').replace(/\D/g, ''))) {
      return reply({ ok: false, state: 'bad_request', why: 'a phone number is needed for the start phase' });
    }
    if (phase === 'finish' && !(String(m.code || '').trim() && String(m.password || '').trim() && String(m.username || '').trim())) {
      return reply({ ok: false, state: 'bad_request', why: 'code, password and username are needed for the finish phase' });
    }
    if (!this._posting) this._posting = new Set();
    if (this._posting.has(serial)) return reply({ ok: false, state: 'device_busy', why: 'another job is running on this phone' });
    this._posting.add(serial);
    let previous = null;
    let driver = null;
    try {
      if (await this._scrcpyRunning(serial)) return reply({ ok: false, state: 'device_busy', why: 'someone is watching this phone' });
      if (!(await this._userExists(serial, uid))) return reply({ ok: false, state: 'profile_not_found', why: 'the profile is gone from the phone' });
      if (!(await this._pkgInstalledForUser(serial, uid, pkg))) return reply({ ok: false, state: 'no_app', why: 'Instagram is not installed in this profile' });
      previous = await this._igSwitchTo(serial, uid, phase === 'start', log);
      await this._waitUnlocked(serial, uid, 30000, log);
      if (await this._scrcpyRunning(serial)) return reply({ ok: false, state: 'device_busy', why: 'someone is watching this phone' });
      await this._startApp(serial, uid, pkg);
      await new Promise((res) => setTimeout(res, 4500));
      driver = this._igDriver(serial, String(m.username || ''));
      const abort = async () => this._scrcpyRunning(serial);
      let out;
      if (phase === 'start') out = await igcreate.signupStart(driver, { uid, phone: String(m.phone), abort });
      else if (phase === 'finish') out = await igcreate.signupFinish(driver, { uid, code: String(m.code), password: String(m.password), name: String(m.name || ''), username: String(m.username), abort });
      else if (phase === 'creator') out = await igcreate.switchCreator(driver, { uid, category: String(m.category || 'Digital creator'), abort });
      else out = await igcreate.setPhoto(driver, { uid, abort });
      out.agent_version = this.appVersion || AGENT_VERSION;
      out.uid = uid;
      const needShot = !out.ok || phase === 'finish';
      if (needShot && !out.screenshot_b64) {
        try { const png = await driver.screenshot(); if (png && png.length) out.screenshot_b64 = png.toString('base64'); } catch {}
      }
      log(`-> ${out.state}${out.why ? ' (' + out.why + ')' : ''}${out.step ? ' at ' + out.step : ''} in ${secs()} s`);
      return reply(out);
    } catch (e) {
      const err = String((e && e.message) || e);
      log(`failed: ${err}`);
      const out = { ok: false, state: 'failed', why: 'exception', error: err.slice(0, 300) };
      try { if (driver) { const png = await driver.screenshot(); if (png && png.length) out.screenshot_b64 = png.toString('base64'); } } catch {}
      return reply(out);
    } finally {
      try { await this._adbLong(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME'], 5000); } catch {}
      if (previous && previous !== String(uid)) {
        try { await this._adbLong(serial, ['shell', 'am', 'switch-user', String(previous)], 12000); log(`restored profile ${previous}`); } catch {}
      }
      try { this.devices[serial] && (this.devices[serial]._metaCache = null); } catch {}
      this._sendMeta(serial, ws);
      this._posting.delete(serial);
    }
  }

  /** Phase-1 REMOTE Instagram diagnostic (triggered from the web dashboard via the backend RPC). READ-
      ONLY, one phone, one profile. Reuses ig-diagnose-logic (strict 3-state + PII redaction) and the
      instagram classifier IN-PROCESS on the agent's own adb. NEVER switches users / cycles airplane /
      posts / changes account state. Returns a SANITIZED, structured result — no raw UI XML leaves here.
      Human-priority: aborts if a live stream is running (before and after launch). */
  async igDiagnostic(serial, m, ws) {
    const uid = parseInt(m.uid != null ? m.uid : 0, 10);
    const username = String(m.username || '');
    const pkg = 'com.instagram.android';
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = Date.now();
    const dur = () => Math.round((Date.now() - t0) / 100) / 10;
    const { assessMultiUser, sanitizeXml, navCandidates } = require('../tools/ig-diagnose-logic');
    const instagram = require('./instagram');
    if (!this._igDiag) this._igDiag = new Set();
    if (this._igDiag.has(serial)) return this._rpcReply(ws, m, { ok: false, state: 'device_busy', error: 'another diagnostic is running on this phone' });
    this._igDiag.add(serial);
    try {
      if (await this._scrcpyRunning(serial)) return this._rpcReply(ws, m, { ok: false, state: 'device_busy', error: 'a live stream is active on this phone' });
      if (!(await this._userExists(serial, uid))) return this._rpcReply(ws, m, { ok: false, state: 'profile_not_found', error: 'PROFILE_NOT_FOUND' });
      if (!(await this._pkgInstalledForUser(serial, uid, pkg))) {
        return this._rpcReply(ws, m, { ok: true, multiUser: 'INCONCLUSIVE', instagram: 'NOT_DETECTED', classifier: 'APP_ERROR', accountStatusNav: 'INCONCLUSIVE', fixtureCaptured: false, durationSec: dur(), reasons: ['Instagram not installed for this profile'] });
      }
      const before = (await this._adbLong(serial, ['shell', 'am', 'get-current-user'], 6000).catch(() => '')).trim();
      await this._startApp(serial, uid, pkg);
      await wait(3500);
      if (await this._scrcpyRunning(serial)) {   // a viewer opened mid-run -> HUMAN WINS
        await this._adbLong(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME'], 5000).catch(() => {});
        return this._rpcReply(ws, m, { ok: false, state: 'device_busy', error: 'a viewer opened during the diagnostic' });
      }
      const fg = await this._foregroundActivity(serial);
      const after = (await this._adbLong(serial, ['shell', 'am', 'get-current-user'], 6000).catch(() => '')).trim();
      const assess = assessMultiUser({ currentUserBefore: before, currentUserAfter: after, fgAfter: fg, targetUid: uid });
      const cleanScreen = sanitizeXml(await this._uiDump(serial).catch(() => ''), username);
      const r1 = instagram.classify(cleanScreen);
      // Account Status deep link — observe only, no tapping / account changes.
      await this._adbLong(serial, ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'instagram://account_status', '--user', String(uid)], 8000).catch(() => {});
      await wait(3000);
      const cleanDeep = sanitizeXml(await this._uiDump(serial).catch(() => ''), username);
      const rDeep = instagram.classify(cleanDeep);
      const nav1 = navCandidates(cleanScreen, username), nav2 = navCandidates(cleanDeep, username);
      const classifier = rDeep.status !== 'UNKNOWN' ? rDeep.status : r1.status;
      const accountStatusNav = (nav1.mentionsAccountStatus || nav2.mentionsAccountStatus) ? 'FOUND'
        : ((nav1.resourceIds.length || nav2.resourceIds.length) ? 'INCONCLUSIVE' : 'NOT_FOUND');
      await this._adbLong(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME'], 5000).catch(() => {});   // restore
      this.emit('log', `ig_diagnostic (${serial}) user=${uid} -> multiUser=${assess.result} classifier=${classifier} in ${dur()}s`);
      return this._rpcReply(ws, m, {
        ok: true,
        multiUser: assess.result, instagram: 'DETECTED', classifier, accountStatusNav,
        fixtureCaptured: !!(cleanScreen && cleanScreen.length > 40),
        durationSec: dur(),
        reasons: assess.reasons,
        evidence: [...new Set([...(r1.evidence || []), ...(rDeep.evidence || [])])].slice(0, 8),   // sanitized already
        navResourceIds: [...new Set([...nav1.resourceIds, ...nav2.resourceIds])].slice(0, 20),     // structural, not PII
        foregroundBefore: before, foregroundAfter: after,
      });
    } catch (e) {
      try { await this._adbLong(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME'], 5000).catch(() => {}); } catch {}
      return this._rpcReply(ws, m, { ok: false, status: 'APP_ERROR', error: String((e && e.message) || e) });
    } finally { this._igDiag.delete(serial); }
  }

  /** Rename a profile: try on the phone itself (newer Androids); remember the name here if it refuses. */
  renameUser(serial, userId, name, ws) {
    const id = parseInt(userId, 10);
    const clean = String(name || '').replace(/[^\w .\-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
    if (isNaN(id) || !clean || !serial) return;
    try { this._adb(['-s', serial, 'shell', 'pm', 'rename-user', String(id), `'${clean}'`]); }
    catch (e) { this.emit('log', `pm rename-user: ${(e && e.message) || e}`); }
    const onPhone = (this._parseUsers(serial).find((u) => u.id === id) || {}).name === clean;
    const tokens = this._loadTokens();
    const entry = tokens[serial];
    if (entry) {
      entry.profiles = entry.profiles || {};
      if (onPhone) delete entry.profiles[id];   // the phone took it - no overlay needed
      else entry.profiles[id] = clean;          // older Android refused - keep the name in PhoneDesk
      this._saveTokens(tokens);
    }
    this.emit('log', `rename_user ${id} -> "${clean}" (${onPhone ? 'renamed on the phone' : 'saved in PhoneDesk'})`);
    this._sendMeta(serial, ws);
  }
}

module.exports = { AgentCore };

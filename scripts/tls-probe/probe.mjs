// Measures which TLS key-exchange group the real app negotiates, on a running emulator.
//
//   node scripts/tls-probe/probe.mjs --apk app-debug.apk [--upgrade-from old.apk] [--measure]
//
// It installs the APK, then drives the app's own WebView over the DevTools protocol (every
// published build is a debuggable one, see android/app/build.gradle) and makes the two kinds of
// connection the app makes: CapacitorHttp.request and WebSocket. The servers are local, and
// record the group from the bytes on the wire (servers.mjs).
//
// The emulator must allow `adb root` (a google_apis image, not google_apis_playstore): the
// probe adds its throwaway CA to the emulator's SYSTEM store, because the app rightly trusts
// nothing else, and the servers' name to its hosts file. The APK is not modified. Never run
// this against a personal phone.
//
// With --upgrade-from, the old release is measured first (for the record; it cannot fail the
// probe), then updated in place, and values it stored must survive.
// --measure only prints the table for --apk and never fails on a group.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { startServer, HYBRID } from './servers.mjs';
import { makeCerts, HOST } from './certs.mjs';

const APP = 'com.allcompleted.rbkeeper';
// Chromium turned X25519MLKEM768 on by default on Android in 133 (chromium commit ed1a8b05;
// 131 was desktop only). An older WebView may stay classical, and that is the documented
// limit (README), so it is reported but does not fail the probe.
const WEBVIEW_HYBRID_SINCE = 133;
// Android's HTTP client allows TLS 1.3 since Android 8 (KeeperApp.java), same treatment.
const NATIVE_HYBRID_SINCE_API = 26;

const { values: args } = parseArgs({
  options: { apk: { type: 'string' }, 'upgrade-from': { type: 'string' }, measure: { type: 'boolean', default: false } },
});
if (!args.apk) throw new Error('--apk is required');

/** The app did not answer at all: a stuck emulator or a crash, not a result. */
class NoAnswer extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ADB = process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, 'platform-tools', 'adb') : 'adb';
const adb = (...a) => execFileSync(ADB, a, { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sh = (cmd) => adb('shell', cmd);
async function until(what, ms, fn) {
  let last;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
  }
  throw new NoAnswer(`timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
}

const APEX_CAS = '/apex/com.android.conscrypt/cacerts';
const PROBE_CAS = '/data/local/tmp/probe-cas';
let caFile; // the probe CA's file name in a system store

/** Add the probe's CA to the emulator's system store (Android 14+: trustCaInApp finishes it). */
async function trustCa({ caPem, caHash }) {
  adb('root');
  await sleep(2000);
  adb('wait-for-device');
  if (!/uid=0/.test(sh('id'))) throw new Error('adb root refused: use a google_apis image');
  caFile = `${caHash}.0`;
  adb('push', caPem, '/data/local/tmp/probe-ca.pem');
  sh(`set -e
    S=/system/etc/security/cacerts; T=${PROBE_CAS}
    if [ -d ${APEX_CAS} ]; then S=${APEX_CAS}; fi
    LABEL=$(ls -dZ $S | grep -o 'u:object_r:[^ ]*')
    rm -rf $T; mkdir -p $T; cp $S/* $T/; cp /data/local/tmp/probe-ca.pem $T/${caFile}
    if [ $S != ${APEX_CAS} ]; then mount -t tmpfs tmpfs $S; cp $T/* $S/; T=$S; fi
    chown root:root $T $T/*; chmod 644 $T/*; chmod 755 $T
    chcon $LABEL $T $T/*`);
}

/** Make HOST mean the emulator itself, where `adb reverse` leads to our servers. */
async function nameServers() {
  sh(`set -e
    H=/system/etc/hosts; T=/data/local/tmp/probe-hosts
    LABEL=$(ls -Z $H | grep -o 'u:object_r:[^ ]*')
    if ! grep -q ${HOST} $H; then
      { cat $H; echo; echo '127.0.0.1 ${HOST}'; } > $T
      chown root:root $T; chmod 644 $T; chcon $LABEL $T
      /system/bin/mount -o bind $T $H
    fi`);
  // Also waits for the network: right after boot, name lookups can still fail.
  await until(`the emulator to resolve ${HOST}`, 60_000, () => sh(`ping -c 1 -W 5 ${HOST}`).includes('(127.0.0.1)'));
}

/**
 * Android 14+ reads the store from the conscrypt APEX, whose mounts are private to each process,
 * so the copy with our CA is mounted inside the app's own mount namespace after every start.
 * /system/etc/security/cacerts stays untouched on purpose: Chromium counts a CA found there as
 * a public one, and since WebView 126 refuses public certificates for names
 * that cannot be public, like ours (net/cert/cert_verify_proc.cc, ERR_CERT_NON_UNIQUE_NAME).
 */
function trustCaInApp(pid) {
  sh(`set -e
    if [ -d ${APEX_CAS} ]; then nsenter --mount=/proc/${pid}/ns/mnt -- /system/bin/mount -o bind ${PROBE_CAS} ${APEX_CAS}; S=${APEX_CAS}; else S=/system/etc/security/cacerts; fi
    ls /proc/${pid}/root$S/${caFile}`); // throws if the app cannot see the CA
}

function install(apk) {
  // -d: a CI build has a lower versionCode than the published release it replaces.
  adb('install', '-r', '-d', apk);
}

/** Start the app and return evaluate(js) running in its page. */
async function openApp() {
  sh(`am force-stop ${APP}`);
  sh(`am start -W -n ${APP}/.MainActivity`);
  const pid = await until('the app process', 60_000, () => sh(`pidof ${APP}`).split(/\s+/)[0]);
  trustCaInApp(pid);
  const page = await until('the app page', 120_000, async () => {
    adb('forward', 'tcp:19222', `localabstract:webview_devtools_remote_${pid}`);
    const list = await (await fetch('http://127.0.0.1:19222/json', { signal: AbortSignal.timeout(5000) })).json();
    return list.find((t) => t.type === 'page' && t.url.startsWith('https://localhost'));
  });
  const ws = new WebSocket(`ws://127.0.0.1:19222/devtools/page/${page.id}`);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = () => bad(new NoAnswer('DevTools refused the connection')); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    pending.get(m.id)?.(m);
    pending.delete(m.id);
  };
  const send = (method, params, ms) => new Promise((ok, bad) => {
    const n = ++id;
    const timer = setTimeout(() => bad(new NoAnswer('no answer from the page')), ms);
    pending.set(n, (m) => {
      clearTimeout(timer);
      if (m.error || m.result.exceptionDetails) bad(new Error(JSON.stringify(m.error || m.result.exceptionDetails)));
      else ok(m.result.result?.value);
    });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = (expression, ms = 45_000) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, ms);
  const app = { evaluate, close: () => ws.close() };
  try {
    await until('the Capacitor bridge', 60_000, () => evaluate("!!(window.Capacitor && Capacitor.nativePromise && document.readyState === 'complete')", 10_000));
  } catch (e) {
    app.close();
    throw e;
  }
  return app;
}

/**
 * Open the app and run fn on it. A page that stops answering happens on a busy CI emulator, so
 * that alone gets a fresh start of the app, twice. Results (groups, refusals) are never retried.
 */
async function withApp(fn) {
  for (let attempt = 1; ; attempt++) {
    let app;
    try {
      app = await openApp();
      return await fn(app);
    } catch (e) {
      if (!(e instanceof NoAnswer) || attempt === 3) throw e;
      console.log(`${e.message}: starting the app again (attempt ${attempt} of 3 failed)`);
    } finally {
      app?.close();
    }
  }
}

const native = (plugin, method, options) => `Capacitor.nativePromise(${JSON.stringify(plugin)}, ${JSON.stringify(method)}, ${JSON.stringify(options)})`;

// Both return 'ok' or 'refused: <why>'.
const PATHS = {
  // What CapacitorHttp.request does on Android (src/lib/vault.ts, history.ts, enroll.ts, ...).
  'native HTTP': (port) => native('CapacitorHttp', 'request', { method: 'POST', url: `https://${HOST}:${port}/`, headers: { 'Content-Type': 'application/json' }, data: { probe: 1 }, connectTimeout: 20000, readTimeout: 20000 })
    + `.then(function (r) { return r.status === 200 && JSON.stringify(r.data).indexOf('ok') > 0 ? 'ok' : 'refused: HTTP ' + r.status; }, function (e) { return 'refused: ' + (e.message || e); })`,
  // What src/lib/keeperClient.ts does.
  WebSocket: (port) => `new Promise(function (done) {
    var ws = new WebSocket('wss://${HOST}:${port}/', ['bearer', 'probe']);
    setTimeout(function () { done('refused: timeout'); }, 20000);
    ws.onmessage = function (m) { done(m.data === 'probe-ok' ? 'ok' : 'refused: ' + m.data); ws.close(); };
    ws.onclose = function (e) { done('refused: close ' + e.code); };
  })`,
};

const SAVED = 'tls-probe-value';
const failures = [];

function report(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
}

/** Tag-filtered: only crashes, our own fallback warning and the WebView's errors. */
function printDeviceLog() {
  try { console.error(adb('logcat', '-d', '-t', '200', 'AndroidRuntime:E', 'KeeperApp:W', 'chromium:E', '*:S')); } catch { /* no device */ }
}

/** Make every kind of connection to every server; print the table; return what is wrong. */
async function measure({ evaluate }, servers, anyGroup) {
  const rows = [], bad = [];
  const chrome = Number((await evaluate('navigator.userAgent')).match(/Chrome\/(\d+)/)?.[1] || 0);
  const api = Number(sh('getprop ro.build.version.sdk'));
  const android = `${sh('getprop ro.build.version.release')} (API ${api})`;
  const version = sh(`dumpsys package ${APP}`).match(/versionName=(\S+)/)?.[1];
  for (const [path, js] of Object.entries(PATHS)) {
    for (const [name, server] of Object.entries(servers)) {
      const before = server.records.length;
      const outcome = await evaluate(js(server.port));
      const seen = server.records.slice(before);
      const last = seen.at(-1);
      rows.push([path, name, last?.group ?? '-', last?.tls ?? '-', outcome.replace(/[\s|]+/g, ' ').slice(0, 120)]);
      const fail = (what) => bad.push(`${path}, ${name} server: ${what}`);
      if (!last) { fail('the app never connected'); continue; }
      if (name === 'unknown CA' || name === 'wrong host') {
        if (outcome === 'ok') fail('a bad certificate was ACCEPTED');
        continue;
      }
      if (outcome !== 'ok') { fail(outcome); continue; }
      // Below, only what this build decides. Android's own client is used by older releases, and
      // by this one before Android 8.
      if (anyGroup || (path === 'native HTTP' && api < NATIVE_HYBRID_SINCE_API)) continue;
      if (last.sni !== HOST) fail(`SNI was ${last.sni}`);
      if (name !== 'hybrid' || (path === 'WebSocket' && chrome < WEBVIEW_HYBRID_SINCE)) continue;
      if (seen.some((c) => c.group !== HYBRID)) fail(`negotiated ${seen.map((c) => c.group)} instead of ${HYBRID}`);
    }
  }
  report([`### App ${version}, Android ${android}, WebView ${chrome}`, '',
    '| Path | Server | Group | TLS | Outcome |', '|---|---|---|---|---|', ...rows.map((r) => `| ${r.join(' | ')} |`), '',
    ...bad.map((f) => `- PROBLEM: ${f}`), ''].join('\n'));
  return bad;
}

const dir = mkdtempSync(join(tmpdir(), 'tls-probe-'));
const servers = {};
try {
  const certs = makeCerts(dir);
  servers.hybrid = await startServer({ ...certs.trusted, groups: `${HYBRID}:X25519:P-256` });
  servers.classical = await startServer({ ...certs.trusted, groups: 'X25519:P-256' });
  servers['unknown CA'] = await startServer({ ...certs.untrusted, groups: `${HYBRID}:X25519:P-256` });
  servers['wrong host'] = await startServer({ ...certs.wrongHost, groups: `${HYBRID}:X25519:P-256` });
  await trustCa(certs);
  await nameServers();
  for (const s of Object.values(servers)) adb('reverse', `tcp:${s.port}`, `tcp:${s.port}`);

  if (args['upgrade-from']) {
    install(args['upgrade-from']);
    await withApp((app) => measure(app, servers, true));
    await withApp(async ({ evaluate }) => {
      await evaluate(native('SecureStorage', 'internalSetItem', { prefixedKey: 'tls-probe', data: SAVED }) + '.then(function () { return 1; })');
      await evaluate(native('Preferences', 'set', { key: 'tls-probe', value: SAVED }) + '.then(function () { return 1; })');
      await sleep(3000); // both plugins write to disk asynchronously
    });
  }
  install(args.apk);
  if (args['upgrade-from']) {
    const kept = await withApp(async ({ evaluate }) => {
      const secure = await evaluate(native('SecureStorage', 'internalGetItem', { prefixedKey: 'tls-probe' }) + '.then(function (r) { return r.data; })');
      const prefs = await evaluate(native('Preferences', 'get', { key: 'tls-probe' }) + '.then(function (r) { return r.value; })');
      return secure === SAVED && prefs === SAVED;
    });
    report(`In-place update keeps secure storage and preferences: ${kept}\n`);
    if (!kept) failures.push('values saved by the previous release did not survive the update');
  }
  failures.push(...await withApp((app) => measure(app, servers, args.measure)));
} catch (e) {
  printDeviceLog();
  throw e;
} finally {
  for (const s of Object.values(servers)) s.close();
  rmSync(dir, { recursive: true, force: true });
}
if (failures.length) {
  printDeviceLog(); // a refused WebSocket only says "close 1006"; the WebView logs why
  console.error(failures.join('\n'));
  process.exitCode = 1;
}
setTimeout(() => process.exit(), 1000).unref();

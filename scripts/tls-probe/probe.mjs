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
// nothing else. The APK is not modified. Never run this against a personal phone.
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
import { makeCerts } from './certs.mjs';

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ADB = process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, 'platform-tools', 'adb') : 'adb';
const adb = (...a) => execFileSync(ADB, a, { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sh = (cmd) => adb('shell', cmd);
async function until(what, ms, fn) {
  let last;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
}

async function trustCa({ caPem, caHash }) {
  adb('root');
  await sleep(2000);
  adb('wait-for-device');
  if (!/uid=0/.test(sh('id'))) throw new Error('adb root refused: use a google_apis image');
  adb('push', caPem, '/data/local/tmp/probe-ca.pem');
  // Android 14+ reads the store from the conscrypt APEX, and each app process gets its mounts
  // from zygote, so the directory is mounted over in zygote's namespace as well.
  sh(`set -e
    S=/system/etc/security/cacerts; A=/apex/com.android.conscrypt/cacerts; T=/data/local/tmp/probe-cas
    rm -rf $T; mkdir -p $T
    if [ -d $A ]; then cp $A/* $T/; else cp $S/* $T/; fi
    mount -t tmpfs tmpfs $S
    cp $T/* $S/; cp /data/local/tmp/probe-ca.pem $S/${caHash}.0
    chown root:root $S/*; chmod 644 $S/*; chmod 755 $S
    chcon u:object_r:system_file:s0 $S $S/*
    if [ -d $A ]; then
      mount -o bind $S $A || true
      for p in $(pidof zygote64) $(pidof zygote); do nsenter --mount=/proc/$p/ns/mnt -- /system/bin/mount -o bind $S $A; done
    fi`);
}

function install(apk) {
  // -d: a CI build has a lower versionCode than the published release it replaces.
  adb('install', '-r', '-d', apk);
}

/** Start the app and return evaluate(js) running in its page. */
async function openApp() {
  sh(`am force-stop ${APP}`);
  sh(`am start -W -n ${APP}/.MainActivity`);
  const page = await until('the app page', 120_000, async () => {
    const pid = sh(`pidof ${APP}`).split(/\s+/)[0];
    if (!pid) return null;
    adb('forward', 'tcp:19222', `localabstract:webview_devtools_remote_${pid}`);
    const list = await (await fetch('http://127.0.0.1:19222/json', { signal: AbortSignal.timeout(5000) })).json();
    return list.find((t) => t.type === 'page' && t.url.startsWith('https://localhost'));
  });
  const ws = new WebSocket(`ws://127.0.0.1:19222/devtools/page/${page.id}`);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = () => bad(new Error('DevTools refused the connection')); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); pending.delete(m.id); };
  const evaluate = (expression) => new Promise((ok, bad) => {
    const n = ++id;
    const timer = setTimeout(() => bad(new Error('no answer from the page')), 45_000);
    pending.set(n, (m) => {
      clearTimeout(timer);
      if (m.error || m.result.exceptionDetails) bad(new Error(JSON.stringify(m.error || m.result.exceptionDetails)));
      else ok(m.result.result.value);
    });
    ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  await until('the Capacitor bridge', 60_000, () => evaluate("!!(window.Capacitor && Capacitor.nativePromise && document.readyState === 'complete')"));
  return { evaluate, close: () => ws.close() };
}

const native = (plugin, method, options) => `Capacitor.nativePromise(${JSON.stringify(plugin)}, ${JSON.stringify(method)}, ${JSON.stringify(options)})`;

// Both return 'ok' or 'refused: <why>'.
const PATHS = {
  // What CapacitorHttp.request does on Android (src/lib/vault.ts, history.ts, enroll.ts, ...).
  'native HTTP': (port) => native('CapacitorHttp', 'request', { method: 'POST', url: `https://localhost:${port}/`, headers: { 'Content-Type': 'application/json' }, data: { probe: 1 }, connectTimeout: 20000, readTimeout: 20000 })
    + `.then(function (r) { return r.status === 200 && JSON.stringify(r.data).indexOf('ok') > 0 ? 'ok' : 'refused: HTTP ' + r.status; }, function (e) { return 'refused: ' + (e.message || e); })`,
  // What src/lib/keeperClient.ts does.
  WebSocket: (port) => `new Promise(function (done) {
    var ws = new WebSocket('wss://localhost:${port}/', ['bearer', 'probe']);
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
      const fail = (why) => bad.push(`${path}, ${name} server: ${why}`);
      if (!last) { fail('the app never connected'); continue; }
      if (name === 'unknown CA' || name === 'wrong host') {
        if (outcome === 'ok') fail('a bad certificate was ACCEPTED');
        continue;
      }
      if (outcome !== 'ok') { fail(outcome); continue; }
      if (last.sni !== 'localhost') fail(`SNI was ${last.sni}`);
      if (anyGroup || name !== 'hybrid') continue;
      if (path === 'WebSocket' ? chrome < WEBVIEW_HYBRID_SINCE : api < NATIVE_HYBRID_SINCE_API) continue;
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
let app;
try {
  const certs = makeCerts(dir);
  servers.hybrid = await startServer({ ...certs.trusted, groups: `${HYBRID}:X25519:P-256` });
  servers.classical = await startServer({ ...certs.trusted, groups: 'X25519:P-256' });
  servers['unknown CA'] = await startServer({ ...certs.untrusted, groups: `${HYBRID}:X25519:P-256` });
  servers['wrong host'] = await startServer({ ...certs.wrongHost, groups: `${HYBRID}:X25519:P-256` });
  await trustCa(certs);
  for (const s of Object.values(servers)) adb('reverse', `tcp:${s.port}`, `tcp:${s.port}`);

  if (args['upgrade-from']) {
    install(args['upgrade-from']);
    app = await openApp();
    await measure(app, servers, true);
    await app.evaluate(native('SecureStorage', 'internalSetItem', { prefixedKey: 'tls-probe', data: SAVED }) + '.then(function () { return 1; })');
    await app.evaluate(native('Preferences', 'set', { key: 'tls-probe', value: SAVED }) + '.then(function () { return 1; })');
    await sleep(3000); // both plugins write to disk asynchronously
    app.close();
  }
  install(args.apk);
  app = await openApp();
  if (args['upgrade-from']) {
    const secure = await app.evaluate(native('SecureStorage', 'internalGetItem', { prefixedKey: 'tls-probe' }) + '.then(function (r) { return r.data; })');
    const prefs = await app.evaluate(native('Preferences', 'get', { key: 'tls-probe' }) + '.then(function (r) { return r.value; })');
    const kept = secure === SAVED && prefs === SAVED;
    report(`In-place update keeps secure storage and preferences: ${kept}\n`);
    if (!kept) failures.push('values saved by the previous release did not survive the update');
  }
  failures.push(...await measure(app, servers, args.measure));
} catch (e) {
  // Tag-filtered, so nothing but crashes and our own fallback warning is printed.
  try { console.error(adb('logcat', '-d', '-t', '200', 'AndroidRuntime:E', 'KeeperApp:W', 'chromium:E', '*:S')); } catch { /* no device */ }
  throw e;
} finally {
  app?.close();
  for (const s of Object.values(servers)) s.close();
  rmSync(dir, { recursive: true, force: true });
}
if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
}
setTimeout(() => process.exit(), 1000).unref();

// Run: node --test plugins/mavenhandle/skills/app-store-precheck/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runPrecheck, parsePlist, capacitorServerUrl, stripJsComments, handleMcpMessage, formatReport, PLAY_TARGET_API,
} from '../scripts/precheck.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, 'fixtures');
const script = join(here, '..', 'scripts', 'precheck.mjs');
const BEFORE_DUE = new Date('2026-12-01T00:00:00Z');
const AFTER_DUE = new Date('2027-02-01T00:00:00Z');

const ids = (r, severity) => r.findings.filter((f) => !severity || f.severity === severity).map((f) => f.id).sort();

// A throwaway project tree: { 'path/file': 'contents' }.
function project(tree) {
  const dir = mkdtempSync(join(tmpdir(), 'precheck-'));
  for (const [rel, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}
const plist = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`;

// --- fixtures ----------------------------------------------------------------

test('bad Capacitor wrapper: three blockers and the 2.5.19 fingerprint', () => {
  const r = runPrecheck(join(fixtures, 'capacitor-bad'), { now: AFTER_DUE });
  assert.deepEqual(r.projectTypes, ['Capacitor']);
  assert.deepEqual(r.platforms, ['ios', 'android']);
  assert.deepEqual(ids(r, 'blocker'), ['android-target-api', 'ats-arbitrary-loads', 'remote-content-loader']);
  const loader = r.findings.find((f) => f.id === 'remote-content-loader');
  assert.equal(loader.file, 'capacitor.config.json');
  assert.match(loader.what, /https:\/\/wrapper-demo\.example\.com/);
  assert.match(loader.guideline, /2\.5\.19/);
  const unused = r.findings.filter((f) => f.id === 'unused-usage-description').map((f) => f.what.split(' ')[0]).sort();
  assert.deepEqual(unused, ['NSCameraUsageDescription', 'NSLocationWhenInUseUsageDescription', 'NSMicrophoneUsageDescription']);
  assert.ok(r.findings.some((f) => f.id === 'privacy-manifest-missing' && f.severity === 'warning'));
  assert.ok(r.findings.some((f) => f.id === 'export-compliance-key-missing' && f.severity === 'info'));
  assert.equal(r.summary.blockers, 3);
});

test('clean native app: no findings once the age-rating date has passed', () => {
  const r = runPrecheck(join(fixtures, 'native-clean'), { now: AFTER_DUE });
  assert.deepEqual(r.projectTypes, ['Native iOS (Xcode)']);
  assert.deepEqual(r.findings, []);
});

test('age-rating reminder shows for iOS apps only before the due date', () => {
  assert.deepEqual(ids(runPrecheck(join(fixtures, 'native-clean'), { now: BEFORE_DUE })), ['asc-age-rating-questions']);
});

test('Expo app: app.json infoPlist and expo-build-properties are read', () => {
  const r = runPrecheck(join(fixtures, 'expo-app'), { now: AFTER_DUE });
  assert.deepEqual(r.projectTypes, ['Expo']);
  assert.deepEqual(ids(r), ['android-target-api', 'ats-arbitrary-loads', 'privacy-manifest-expo', 'unused-usage-description']);
  // No remote loader, so ATS stays a warning; the camera is used via expo-camera.
  assert.equal(r.findings.find((f) => f.id === 'ats-arbitrary-loads').severity, 'warning');
  assert.match(r.findings.find((f) => f.id === 'unused-usage-description').what, /^NSLocationWhenInUseUsageDescription/);
});

// --- CLI -----------------------------------------------------------------------

test('CLI: exit 1 with blockers, footer last, --json parses', () => {
  const txt = spawnSync(process.execPath, [script, join(fixtures, 'capacitor-bad')], { encoding: 'utf8' });
  assert.equal(txt.status, 1);
  const last = txt.stdout.trim().split('\n').pop();
  assert.equal(last, 'Full scan, fixes and builds: https://mavenhandle.com');
  assert.doesNotMatch(txt.stdout, /\$|price|buy|upgrade/i);
  const js = spawnSync(process.execPath, [script, join(fixtures, 'native-clean'), '--json'], { encoding: 'utf8' });
  assert.equal(js.status, 0);
  assert.equal(JSON.parse(js.stdout).summary.blockers, 0);
  const bad = spawnSync(process.execPath, [script, join(fixtures, 'does-not-exist')], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
});

// --- rule edges -----------------------------------------------------------------

test('remote loader: TS config, comments, live-reload conditionals', () => {
  assert.deepEqual(capacitorServerUrl('capacitor.config.ts', `const config = {\n  appId: 'x',\n  // server: { url: 'https://commented.example' },\n  server: {\n    androidScheme: 'https',\n    url: 'https://app.example.com', // live site\n  },\n};`), { url: 'https://app.example.com', literal: true });
  assert.equal(capacitorServerUrl('capacitor.config.ts', `const c = { server: { androidScheme: 'https' }, plugins: { X: { url: 'https://cdn' } } }`), null);
  assert.equal(capacitorServerUrl('capacitor.config.ts', `const c = { server: process.env.LIVE ? { url: 'http://192.168.0.2:5173' } : undefined }`), null);
  assert.deepEqual(capacitorServerUrl('capacitor.config.ts', `const c = { server: { url: process.env.SERVER_URL } }`), { url: 'process.env.SERVER_URL', literal: false });
  assert.equal(capacitorServerUrl('capacitor.config.json', '{"server":{"hostname":"localhost"}}'), null);
  assert.equal(stripJsComments(`a = "http://x" // c\n/* b */ y`), `a = "http://x" \n y`);
});

test('remote loader: Cordova <content src> is a blocker', () => {
  const dir = project({ 'config.xml': '<widget id="x"><content src="https://site.example.com/app" /></widget>' });
  try {
    const r = runPrecheck(dir, { now: AFTER_DUE });
    assert.ok(r.findings.some((f) => f.id === 'remote-content-loader' && f.severity === 'blocker' && f.file === 'config.xml'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ATS: ignored when an overriding key is present; warning without a remote loader', () => {
  const ignored = project({ 'App/Info.plist': plist('<key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/><key>NSAllowsLocalNetworking</key><true/></dict>') });
  const open = project({ 'App/Info.plist': plist('<key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/></dict>') });
  const closed = project({ 'App/Info.plist': plist('<key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><false/></dict>') });
  try {
    assert.equal(runPrecheck(ignored, { now: AFTER_DUE }).findings.find((f) => f.id === 'ats-arbitrary-loads').severity, 'info');
    assert.equal(runPrecheck(open, { now: AFTER_DUE }).findings.find((f) => f.id === 'ats-arbitrary-loads').severity, 'warning');
    assert.equal(runPrecheck(closed, { now: AFTER_DUE }).findings.find((f) => f.id === 'ats-arbitrary-loads'), undefined);
  } finally { for (const d of [ignored, open, closed]) rmSync(d, { recursive: true, force: true }); }
});

test('privacy manifest: missing + required-reason API in own code is a blocker; undeclared category is a blocker', () => {
  const missing = project({ 'A.xcodeproj/project.pbxproj': '//', 'A/Boot.swift': 'let t = ProcessInfo.processInfo.systemUptime' });
  const undeclared = project({
    'A.xcodeproj/project.pbxproj': '//',
    'A/Disk.swift': 'let k: URLResourceKey = .volumeAvailableCapacityForImportantUsageKey',
    'A/PrivacyInfo.xcprivacy': plist('<key>NSPrivacyAccessedAPITypes</key><array><dict><key>NSPrivacyAccessedAPIType</key><string>NSPrivacyAccessedAPICategoryUserDefaults</string></dict></array>'),
  });
  try {
    const m = runPrecheck(missing, { now: AFTER_DUE }).findings.find((f) => f.id === 'privacy-manifest-missing');
    assert.equal(m.severity, 'blocker');
    assert.match(m.what, /SystemBootTime \(A\/Boot\.swift\)/);
    const u = runPrecheck(undeclared, { now: AFTER_DUE }).findings.filter((f) => f.id === 'privacy-manifest-undeclared-api');
    assert.equal(u.length, 1);
    assert.equal(u[0].severity, 'blocker');
    assert.match(u[0].what, /DiskSpace/);
  } finally { for (const d of [missing, undeclared]) rmSync(d, { recursive: true, force: true }); }
});

test('Android target API: below the floor blocks, at the floor passes, kts and manifest read', () => {
  const low = project({ 'android/app/build.gradle.kts': 'android {\n  defaultConfig {\n    targetSdk = 34\n  }\n}' });
  const ok = project({ 'android/app/build.gradle': `android { defaultConfig { targetSdkVersion ${PLAY_TARGET_API.minimum} } }` });
  const manifest = project({ 'app/src/main/AndroidManifest.xml': '<manifest><uses-sdk android:targetSdkVersion="33" /></manifest>' });
  try {
    const f = runPrecheck(low).findings.find((x) => x.id === 'android-target-api');
    assert.equal(f.severity, 'blocker');
    assert.match(f.what, /hidden from new users/);
    assert.equal(runPrecheck(ok).findings.find((x) => x.id === 'android-target-api'), undefined);
    assert.ok(runPrecheck(manifest).findings.some((x) => x.id === 'android-target-api'));
  } finally { for (const d of [low, ok, manifest]) rmSync(d, { recursive: true, force: true }); }
});

test('skips node_modules and Pods', () => {
  const dir = project({
    'node_modules/evil/capacitor.config.json': '{"server":{"url":"https://x"}}',
    'node_modules/lib/android/build.gradle': 'targetSdkVersion 21',
    'ios/Pods/Thing/Info.plist': plist('<key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/></dict>'),
  });
  try { assert.deepEqual(runPrecheck(dir, { now: AFTER_DUE }).findings, []); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('plist parser: nesting, entities, comments, empty tags, binary and malformed', () => {
  const v = parsePlist('<?xml version="1.0"?><!DOCTYPE plist><plist version="1.0"><dict><!-- c --><key>A &amp; B</key><string>x &lt;y&gt; &#65;</string><key>n</key><integer>42</integer><key>arr</key><array><true/><false/><string/></array><key>d</key><dict/></dict></plist>');
  assert.deepEqual(v, { 'A & B': 'x <y> A', n: 42, arr: [true, false, ''], d: {} });
  assert.equal(parsePlist('bplist00...'), null);
  assert.equal(parsePlist('<plist><dict><key>a</key></dict></plist>'), null);
});

// --- MCP --------------------------------------------------------------------

test('MCP handler: initialize, tools/list, tools/call, errors', () => {
  const init = handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal(handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.result.tools.length, 1);
  const tool = list.result.tools[0];
  assert.equal(tool.name, 'precheck_app');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.ok(tool.title);
  const call = handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'precheck_app', arguments: { path: join(fixtures, 'capacitor-bad') } } });
  assert.equal(call.result.isError, false);
  assert.equal(call.result.structuredContent.summary.blockers, 3);
  assert.match(call.result.content[0].text, /https:\/\/mavenhandle\.com$/);
  const missing = handleMcpMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'precheck_app', arguments: { path: '/definitely/not/here' } } });
  assert.equal(missing.result.isError, true);
  assert.equal(handleMcpMessage({ jsonrpc: '2.0', id: 5, method: 'nope' }).error.code, -32601);
});

test('MCP over stdio: one line in, one line out', async () => {
  const child = spawn(process.execPath, [script, '--mcp'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'precheck_app', arguments: { path: join(fixtures, 'native-clean') } } });
  child.stdin.end();
  await new Promise((res) => child.on('close', res));
  assert.deepEqual(lines.map((l) => l.id), [1, 2]);
  assert.equal(lines[1].result.structuredContent.summary.blockers, 0);
});

test('report text: no findings line and summary', () => {
  const r = runPrecheck(join(fixtures, 'native-clean'), { now: AFTER_DUE });
  const text = formatReport(r);
  assert.match(text, /No problems found by these checks\./);
  assert.match(text, /0 blockers, 0 warnings, 0 info\. Ran locally/);
});

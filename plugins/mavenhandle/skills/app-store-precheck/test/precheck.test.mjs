// Run: node --test plugins/mavenhandle/skills/app-store-precheck/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runPrecheck, parsePlist, capacitorServerUrl, stripJsComments, handleMcpMessage, formatReport, formatMarkdown, PLAY_TARGET_API,
  utmMedium, moreInfo, closingLine, parseArgs, exitCodeFor, expoSdkMajor, VERSION,
} from '../scripts/precheck.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, 'fixtures');
const script = join(here, '..', 'scripts', 'precheck.mjs');
const BEFORE_DUE = new Date('2026-12-01T00:00:00Z');
const AFTER_DUE = new Date('2027-02-01T00:00:00Z');

// The CLI picks utm_medium from the environment; keep agent markers out of it.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'CLAUDECODE' && !k.startsWith('CODEX_') && k !== 'PRECHECK_UTM_MEDIUM'));
const CLOSING_CLI = closingLine('cli');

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
  const txt = spawnSync(process.execPath, [script, join(fixtures, 'capacitor-bad')], { encoding: 'utf8', env: cleanEnv });
  assert.equal(txt.status, 1);
  const last = txt.stdout.trim().split('\n').pop();
  assert.equal(last, CLOSING_CLI);
  assert.match(last, /^Not checked here: .*privacy labels.*Data safety.*store listing.*https:\/\/mavenhandle\.com\/\?utm_source=precheck&utm_medium=cli$/);
  assert.doesNotMatch(txt.stdout.replace(/\$\(PRODUCT_NAME\)/g, ''), /\$|price|buy|upgrade|unlock/i);
  const js = spawnSync(process.execPath, [script, join(fixtures, 'native-clean'), '--json'], { encoding: 'utf8', env: cleanEnv });
  assert.equal(js.status, 0);
  const parsed = JSON.parse(js.stdout);
  assert.equal(parsed.summary.blockers, 0);
  assert.deepEqual(parsed.more, moreInfo('cli'));
  assert.equal(parsed.more.url, 'https://mavenhandle.com/?utm_source=precheck&utm_medium=cli');
  const bad = spawnSync(process.execPath, [script, join(fixtures, 'does-not-exist')], { encoding: 'utf8', env: cleanEnv });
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
  assert.match(call.result.content[0].text, /https:\/\/mavenhandle\.com\/\?utm_source=precheck&utm_medium=mcp$/);
  assert.equal(call.result.structuredContent.more.url, 'https://mavenhandle.com/?utm_source=precheck&utm_medium=mcp');
  assert.ok(call.result.structuredContent.findings.every((f) => !f.learn_more || /utm_medium=mcp/.test(f.learn_more)));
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

// --- purpose strings (missing / default) -------------------------------------

const purpose = (r) => r.findings.filter((f) => f.id === 'missing-usage-description' || f.id === 'default-usage-description');
const expoApp = (appJson, deps, extra = {}) => project({
  'app.json': JSON.stringify({ expo: { name: 'x', slug: 'x', ios: { bundleIdentifier: 'x.y', config: { usesNonExemptEncryption: false }, ...(appJson.ios || {}) }, ...(appJson.plugins ? { plugins: appJson.plugins } : {}) } }),
  'package.json': JSON.stringify({ dependencies: { expo: '~54.0.0', 'react-native': '0.81.0', ...deps } }),
  ...extra,
});

test('Expo app using expo-camera with no camera string: default-string warning, not a blocker', () => {
  const r = runPrecheck(join(fixtures, 'expo-camera-default'), { now: AFTER_DUE });
  assert.equal(r.summary.blockers, 0);
  const d = r.findings.find((f) => f.id === 'default-usage-description');
  assert.equal(d.severity, 'warning');
  assert.match(d.what, /^expo-camera is installed .*NSCameraUsageDescription.*applied automatically.*Allow \$\(PRODUCT_NAME\) to access your camera/);
  assert.match(d.fix, /"cameraPermission"/);
  assert.match(d.fix, /"microphonePermission": false/);
  assert.equal(r.findings.find((f) => f.id === 'missing-usage-description'), undefined);
  const pm = r.findings.find((f) => f.id === 'privacy-manifest-expo');
  assert.equal(pm.severity, 'info'); // SDK 51 aggregates library manifests
  assert.match(pm.what, /async-storage \(FileTimestamp\)/);
});

test('Expo managed: a module whose plugin is not applied and no string is a blocker', () => {
  const dir = expoApp({}, { 'expo-audio': '~1.0.0' });
  try {
    const f = purpose(runPrecheck(dir, { now: AFTER_DUE }));
    assert.equal(f.length, 1);
    assert.equal(f[0].id, 'missing-usage-description');
    assert.equal(f[0].severity, 'blocker');
    assert.match(f[0].what, /^expo-audio needs NSMicrophoneUsageDescription/);
    assert.match(f[0].why, /ITMS-90683/);
    assert.match(f[0].fix, /\["expo-audio", \{ "microphonePermission": "\.\.\." \}\]/);
    assert.match(f[0].ref, /nsmicrophoneusagedescription$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Expo managed: listed plugin, plugin option, infoPlist key, option false, app.config.js', () => {
  const listed = expoApp({ plugins: ['expo-audio'] }, { 'expo-audio': '~1.0.0' });
  const option = expoApp({ plugins: [['expo-audio', { microphonePermission: 'Record voice notes.' }]] }, { 'expo-audio': '~1.0.0' });
  const plistKey = expoApp({ ios: { infoPlist: { NSMicrophoneUsageDescription: 'Record voice notes.' } } }, { 'expo-audio': '~1.0.0' });
  const removed = expoApp({ plugins: [['expo-camera', { cameraPermission: false }]] }, { 'expo-camera': '~17.0.0' });
  const dynamic = expoApp({}, { 'expo-audio': '~1.0.0' }, { 'app.config.js': 'export default ({ config }) => config;' });
  try {
    assert.deepEqual(purpose(runPrecheck(listed, { now: AFTER_DUE })).map((f) => [f.id, f.severity]), [['default-usage-description', 'warning']]);
    assert.deepEqual(purpose(runPrecheck(option, { now: AFTER_DUE })), []);
    assert.deepEqual(purpose(runPrecheck(plistKey, { now: AFTER_DUE })), []);
    assert.deepEqual(purpose(runPrecheck(removed, { now: AFTER_DUE })), []);
    assert.deepEqual(purpose(runPrecheck(dynamic, { now: AFTER_DUE })).map((f) => [f.id, f.severity]), [['missing-usage-description', 'warning']]);
  } finally { for (const d of [listed, option, plistKey, removed, dynamic]) rmSync(d, { recursive: true, force: true }); }
});

test('committed ios/ project: Info.plist is the source, a missing key blocks', () => {
  const tree = (plistBody) => ({
    'package.json': JSON.stringify({ dependencies: { 'react-native': '0.81.0', 'react-native-vision-camera': '^4.7.0' } }),
    'ios/App.xcodeproj/project.pbxproj': '//',
    'ios/App/Info.plist': plist(plistBody),
  });
  const missing = project(tree('<key>CFBundleName</key><string>A</string>'));
  const ok = project(tree('<key>NSCameraUsageDescription</key><string>Scan receipts.</string>'));
  try {
    const f = purpose(runPrecheck(missing, { now: AFTER_DUE }));
    assert.deepEqual(f.map((x) => [x.id, x.severity, x.file]), [['missing-usage-description', 'blocker', 'ios/App/Info.plist']]);
    assert.deepEqual(purpose(runPrecheck(ok, { now: AFTER_DUE })), []);
  } finally { for (const d of [missing, ok]) rmSync(d, { recursive: true, force: true }); }
});

test('Capacitor camera: each documented key is checked; no ios/ yet means no finding', () => {
  const pkg = JSON.stringify({ dependencies: { '@capacitor/core': '^7.0.0', '@capacitor/ios': '^7.0.0', '@capacitor/camera': '^7.0.0' } });
  const withIos = project({
    'package.json': pkg,
    'capacitor.config.json': '{"appId":"x.y","webDir":"dist"}',
    'ios/App/App.xcodeproj/project.pbxproj': '//',
    'ios/App/App/Info.plist': plist('<key>NSCameraUsageDescription</key><string>Scan</string><key>NSPhotoLibraryUsageDescription</key><string>Pick</string>'),
  });
  const noIos = project({ 'package.json': pkg, 'capacitor.config.json': '{"appId":"x.y","webDir":"dist"}' });
  try {
    const f = purpose(runPrecheck(withIos, { now: AFTER_DUE }));
    assert.equal(f.length, 1);
    assert.match(f[0].what, /^@capacitor\/camera needs NSPhotoLibraryAddUsageDescription/);
    assert.match(f[0].fix, /npx cap sync/);
    assert.deepEqual(purpose(runPrecheck(noIos, { now: AFTER_DUE })), []);
  } finally { for (const d of [withIos, noIos]) rmSync(d, { recursive: true, force: true }); }
});

test('Flutter image_picker: missing camera string in Runner/Info.plist blocks', () => {
  const dir = project({
    'pubspec.yaml': 'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n  image_picker: ^1.1.0\nflutter:\n  uses-material-design: true\n',
    'ios/Runner.xcodeproj/project.pbxproj': '//',
    'ios/Runner/Info.plist': plist('<key>NSPhotoLibraryUsageDescription</key><string>Pick a photo.</string>'),
  });
  try {
    const f = purpose(runPrecheck(dir, { now: AFTER_DUE }));
    assert.deepEqual(f.map((x) => [x.severity, x.what.split(',')[0]]), [['blocker', 'image_picker needs NSCameraUsageDescription']]);
    assert.match(f[0].fix, /ios\/Runner\/Info\.plist/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('native Swift asking for location without the key blocks; the clean fixture stays clean', () => {
  const dir = project({
    'A.xcodeproj/project.pbxproj': 'INFOPLIST_KEY_CFBundleDisplayName = A;',
    'A/PrivacyInfo.xcprivacy': plist('<key>NSPrivacyAccessedAPITypes</key><array/>'),
    'A/Where.swift': 'import CoreLocation\nlet m = CLLocationManager()\nfunc ask() { m.requestWhenInUseAuthorization() }',
  });
  try {
    const f = purpose(runPrecheck(dir, { now: AFTER_DUE }));
    assert.deepEqual(f.map((x) => [x.severity, x.what]), [['blocker', 'A/Where.swift needs NSLocationWhenInUseUsageDescription, but no Info.plist declares it.']]);
    assert.deepEqual(purpose(runPrecheck(join(fixtures, 'native-clean'), { now: AFTER_DUE })), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Expo privacy manifest: warning before SDK 51 when a dependency uses a required-reason API', () => {
  const old = project({
    'app.json': JSON.stringify({ expo: { name: 'x', ios: { bundleIdentifier: 'x.y' } } }),
    'package.json': JSON.stringify({ dependencies: { expo: '~50.0.0', 'expo-file-system': '~16.0.0' } }),
  });
  const set = project({
    'app.json': JSON.stringify({ expo: { name: 'x', ios: { bundleIdentifier: 'x.y', privacyManifests: { NSPrivacyAccessedAPITypes: [] } } } }),
    'package.json': JSON.stringify({ dependencies: { expo: '~50.0.0', 'expo-file-system': '~16.0.0' } }),
  });
  try {
    const f = runPrecheck(old, { now: AFTER_DUE }).findings.find((x) => x.id === 'privacy-manifest-expo');
    assert.equal(f.severity, 'warning');
    assert.match(f.what, /expo-file-system \(FileTimestamp, DiskSpace\)/);
    assert.equal(runPrecheck(set, { now: AFTER_DUE }).findings.find((x) => x.id === 'privacy-manifest-expo'), undefined);
  } finally { for (const d of [old, set]) rmSync(d, { recursive: true, force: true }); }
  assert.equal(expoSdkMajor('~51.0.28'), 51);
  assert.equal(expoSdkMajor('^50.0.0'), 50);
  assert.equal(expoSdkMajor('latest'), null);
});

// --- links, CLI options ----------------------------------------------------------

test('utm_medium: cli by default, mcp, skill only for an agent running the skill copy, forced value', () => {
  assert.equal(utmMedium({ env: {} }), 'cli');
  assert.equal(utmMedium({ mode: 'mcp', env: { CLAUDECODE: '1' } }), 'mcp');
  assert.equal(utmMedium({ env: { CLAUDECODE: '1' }, scriptPath: '/x/.claude/skills/app-store-precheck/scripts/precheck.mjs' }), 'skill');
  assert.equal(utmMedium({ env: { CODEX_SANDBOX: 'seatbelt' }, scriptPath: '/x/skills/app-store-precheck/scripts/precheck.mjs' }), 'skill');
  assert.equal(utmMedium({ env: { CLAUDECODE: '1' }, scriptPath: '/tmp/precheck.mjs' }), 'cli');
  assert.equal(utmMedium({ env: {}, scriptPath: '/x/skills/app-store-precheck/scripts/precheck.mjs' }), 'cli');
  assert.equal(utmMedium({ env: { PRECHECK_UTM_MEDIUM: 'action' } }), 'action');
  assert.equal(utmMedium({ env: { CLAUDECODE: '1' }, scriptPath: '/p/node_modules/@mavenhandle/app-store-precheck/plugins/mavenhandle/skills/app-store-precheck/scripts/precheck.mjs' }), 'cli');
  assert.equal(utmMedium({ env: { PRECHECK_UTM_MEDIUM: 'evil&x=1' } }), 'cli');
});

test('learn_more: only mavenhandle.com pages from the checked list, tagged with the medium', () => {
  const r = runPrecheck(join(fixtures, 'capacitor-bad'), { now: BEFORE_DUE, medium: 'action' });
  assert.ok(r.findings.length > 0);
  for (const f of r.findings) {
    assert.ok(f.learn_more, f.id);
    const u = new URL(f.learn_more);
    assert.equal(u.origin, 'https://mavenhandle.com');
    assert.equal(u.searchParams.get('utm_medium'), 'action');
    assert.equal(u.searchParams.get('utm_content'), f.id);
  }
});

test('--fail-on and --markdown', () => {
  assert.deepEqual(parseArgs(['app', '--fail-on', 'warning']).failOn, 'warning');
  assert.deepEqual(parseArgs(['--fail-on=never']).failOn, 'never');
  assert.match(parseArgs(['--fail-on', 'nope']).error, /must be one of/);
  assert.match(parseArgs(['--json', '--markdown']).error, /not both/);
  const warnOnly = { summary: { blockers: 0, warnings: 2, info: 1 } };
  assert.equal(exitCodeFor(warnOnly, 'blocker'), 0);
  assert.equal(exitCodeFor(warnOnly, 'warning'), 1);
  assert.equal(exitCodeFor({ summary: { blockers: 3, warnings: 0 } }, 'never'), 0);
  const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...cleanEnv, PRECHECK_UTM_MEDIUM: 'action' } });
  const md = run([join(fixtures, 'capacitor-bad'), '--markdown', '--fail-on', 'never']);
  assert.equal(md.status, 0);
  assert.match(md.stdout, /^## App Store \/ Google Play pre-check/);
  assert.match(md.stdout, /\| Blocker \| `remote-content-loader` \| `capacitor\.config\.json` \|/);
  assert.match(md.stdout.trim().split('\n').pop(), /utm_medium=action$/);
  assert.equal(run([join(fixtures, 'expo-camera-default'), '--fail-on', 'warning']).status, 1);
  assert.equal(run([join(fixtures, 'expo-camera-default')]).status, 0);
  assert.equal(run(['--fail-on', 'sometimes']).status, 2);
  // Runs through a symlink too (npm's node_modules/.bin entry).
  const linkDir = mkdtempSync(join(tmpdir(), 'precheck-bin-'));
  try {
    symlinkSync(script, join(linkDir, 'app-store-precheck'));
    const viaLink = spawnSync(process.execPath, [join(linkDir, 'app-store-precheck'), '--version'], { encoding: 'utf8' });
    assert.equal(viaLink.stdout.trim(), VERSION);
  } finally { rmSync(linkDir, { recursive: true, force: true }); }
  assert.match(formatMarkdown(runPrecheck(join(fixtures, 'native-clean'), { now: AFTER_DUE })), /No problems found/);
});

test('versions agree: script, package.json, server.json, both plugin.json', () => {
  const root = join(here, '..', '..', '..', '..', '..');
  const read = (rel) => JSON.parse(readFileSync(join(root, rel), 'utf8'));
  const pkg = read('package.json');
  const server = read('server.json');
  assert.equal(pkg.version, VERSION);
  assert.equal(server.version, VERSION);
  assert.equal(server.packages[0].version, VERSION);
  assert.equal(server.packages[0].identifier, pkg.name);
  assert.equal(server.name, pkg.mcpName);
  assert.equal(read('plugins/mavenhandle/.claude-plugin/plugin.json').version, VERSION);
  assert.equal(read('plugins/mavenhandle/.codex-plugin/plugin.json').version, VERSION);
  assert.equal(join(root, pkg.bin['app-store-precheck']), script);
});

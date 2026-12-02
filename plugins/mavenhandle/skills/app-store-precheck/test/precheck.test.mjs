// Run: node --test plugins/mavenhandle/skills/app-store-precheck/test/precheck.test.mjs (or npm test). Name the file: a folder argument fails on Node 22 and runs fixture files on Node 20.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runPrecheck, parsePlist, capacitorServerUrl, stripJsComments, handleMcpMessage, formatReport, formatMarkdown, PLAY_TARGET_API,
  utmMedium, moreInfo, closingLine, parseArgs, exitCodeFor, expoSdkMajor, VERSION, discoverApps, parseGitIndex,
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

// --- monorepos -------------------------------------------------------------------

test('monorepo root: finds the mobile app, skips the server, packages, fixtures and tests', () => {
  const r = runPrecheck(join(fixtures, 'monorepo'), { now: AFTER_DUE });
  assert.deepEqual(r.apps.map((a) => [a.path, a.projectTypes]), [['apps/mobile', ['React Native']]]);
  assert.deepEqual(r.findings.map((f) => [f.severity, f.id, f.file, f.line]).sort(), [
    ['blocker', 'android-exported-missing', 'apps/mobile/android/app/src/main/AndroidManifest.xml', 19],
    ['warning', 'external-payments-without-iap', 'apps/mobile/package.json', undefined],
    ['warning', 'ipad-orientations', 'apps/mobile/ios/Mobile/Info.plist', undefined],
    ['warning', 'play-restricted-permission', 'apps/mobile/android/app/src/main/AndroidManifest.xml', 5],
    ['warning', 'third-party-login-without-alternative', 'apps/mobile/package.json', undefined],
  ]);
  assert.ok(r.findings.every((f) => f.app === 'apps/mobile'));
  // Noise that must not fire: the test file's ATT call, the e2e manifest, the
  // debug manifest, debug.keystore, singleTask, the commented and removed
  // permissions, the server's stripe/passport, Face ID used via react-native-keychain.
  const text = JSON.stringify(r.findings);
  assert.doesNotMatch(text, /DebugOnlyActivity|READ_CALL_LOG|MANAGE_EXTERNAL_STORAGE|QUERY_ALL_PACKAGES|debug\.keystore|singleTask|NSUserTracking|NSFaceID|old\.example|passport/);
  const out = formatReport(r);
  assert.match(out, /^Found 1 app:\n {2}apps\/mobile {2}React Native \(ios, android\): 1 blocker, 4 warnings, 0 info$/m);
  assert.match(out, /AndroidManifest\.xml:19\n/);
  const md = formatMarkdown(r);
  assert.match(md, /^- `apps\/mobile` React Native \(ios, android\): 1 blocker, 4 warnings, 0 info$/m);
  assert.match(md, /^### apps\/mobile$/m);
});

test('monorepo: each app is checked on its own and labelled by path', () => {
  const dir = project({
    'package.json': JSON.stringify({ private: true, workspaces: ['apps/*'] }),
    'apps/shop/app.json': JSON.stringify({ expo: { name: 'shop', ios: { bundleIdentifier: 'com.example.shop', config: { usesNonExemptEncryption: false } }, android: { permissions: ['android.permission.READ_SMS'] } } }),
    'apps/shop/package.json': JSON.stringify({ dependencies: { expo: '~54.0.0', 'react-native': '0.81.0' } }),
    'apps/notes/pubspec.yaml': 'name: notes\ndependencies:\n  flutter:\n    sdk: flutter\n  google_sign_in: ^7.0.0\ndev_dependencies:\n  flutter_stripe: ^11.0.0\nflutter:\n  uses-material-design: true\n',
    'apps/notes/lib/main.dart': 'void main() {}',
    'apps/notes/ios/Runner.xcodeproj/project.pbxproj': '//',
    'apps/notes/ios/Runner/Info.plist': plist('<key>ITSAppUsesNonExemptEncryption</key><false/>'),
    'apps/notes/ios/Runner/PrivacyInfo.xcprivacy': plist('<key>NSPrivacyAccessedAPITypes</key><array/>'),
    'apps/api/package.json': JSON.stringify({ dependencies: { express: '5.0.0' } }),
  });
  try {
    assert.deepEqual(discoverApps(dir, ['apps/shop/app.json', 'apps/notes/pubspec.yaml', 'apps/notes/lib/main.dart'], []), ['apps/notes', 'apps/shop']);
    const r = runPrecheck(dir, { now: AFTER_DUE });
    assert.deepEqual(r.apps.map((a) => a.path), ['apps/notes', 'apps/shop']);
    const got = r.findings.filter((f) => f.id !== 'privacy-manifest-expo').map((f) => [f.app, f.id, f.file]).sort();
    assert.deepEqual(got, [
      ['apps/notes', 'third-party-login-without-alternative', 'apps/notes/pubspec.yaml'],
      ['apps/shop', 'play-restricted-permission', 'apps/shop/app.json'],
    ]);
    assert.match(r.findings.find((f) => f.id === 'play-restricted-permission').what, /^app\.json android\.permissions requests READ_SMS/);
    assert.match(formatReport(r), /^Found 2 apps:$/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a single app folder keeps the flat report; a macOS-only project is not an app', () => {
  const r = runPrecheck(join(fixtures, 'native-clean'), { now: AFTER_DUE });
  assert.deepEqual(r.apps.map((a) => a.path), ['.']);
  assert.match(formatReport(r), /^Detected: Native iOS \(Xcode\) \(ios\)$/m);
  const mac = project({ 'Mac/Mac.xcodeproj/project.pbxproj': 'buildSettings = {\n SDKROOT = macosx;\n};', 'mobile/app.json': JSON.stringify({ expo: { name: 'm' } }) });
  try { assert.deepEqual(runPrecheck(mac, { now: AFTER_DUE }).apps.map((a) => a.path), ['mobile']); } finally { rmSync(mac, { recursive: true, force: true }); }
});

test('evidence never comes from tests, fixtures, seeds or a nested server workspace', () => {
  const tree = (extra) => project({
    'package.json': JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }),
    'ios/App.xcodeproj/project.pbxproj': '//',
    'ios/App/Info.plist': plist('<key>ITSAppUsesNonExemptEncryption</key><false/><key>NSContactsUsageDescription</key><string>Find friends.</string>'),
    'ios/App/PrivacyInfo.xcprivacy': plist('<key>NSPrivacyAccessedAPITypes</key><array/>'),
    ...extra,
  });
  const noise = tree({
    'src/__tests__/contacts.test.ts': 'CNContactStore',
    'seed/contacts.ts': 'CNContactStore',
    'src/contacts.spec.ts': 'CNContactStore',
    'server/package.json': JSON.stringify({ dependencies: { 'react-native-contacts': '1.0.0' } }),
    'server/lib/x.ts': 'CNContactStore',
  });
  const real = tree({ 'ios/App/Friends.swift': 'import Contacts\nlet s = CNContactStore()' });
  try {
    assert.deepEqual(ids(runPrecheck(noise, { now: AFTER_DUE })), ['unused-usage-description']);
    assert.deepEqual(ids(runPrecheck(real, { now: AFTER_DUE })), []);
  } finally { for (const d of [noise, real]) rmSync(d, { recursive: true, force: true }); }
});

// --- Android ------------------------------------------------------------------------

const androidApp = (manifest, gradle = 'android { defaultConfig { targetSdkVersion 36 } }', extra = {}) => project({
  'android/settings.gradle': "include ':app'",
  'android/app/build.gradle': gradle,
  'android/app/src/main/AndroidManifest.xml': manifest,
  ...extra,
});
const manifestWith = (body, perms = '') => `<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">\n${perms}\n<application>\n${body}\n</application>\n</manifest>\n`;

test('android:exported: intent-filter without it blocks; explicit, no filter, removed or debug-only do not', () => {
  const bad = androidApp(manifestWith('<activity android:name=".Main">\n  <intent-filter><action android:name="android.intent.action.MAIN" /></intent-filter>\n</activity>\n<service android:name=".Push"><intent-filter><action android:name="x.PUSH" /></intent-filter></service>'));
  const ok = androidApp(manifestWith('<activity android:name=".Main" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN" /></intent-filter></activity>\n<activity android:name=".Plain" />\n<receiver android:name=".Gone" tools:node="remove"><intent-filter><action android:name="x" /></intent-filter></receiver>\n<!-- <service android:name=".Old"><intent-filter><action android:name="y" /></intent-filter></service> -->'),
    undefined, { 'android/app/src/debug/AndroidManifest.xml': manifestWith('<activity android:name=".Dbg"><intent-filter><action android:name="d" /></intent-filter></activity>') });
  const old = androidApp(manifestWith('<activity android:name=".Main"><intent-filter><action android:name="android.intent.action.MAIN" /></intent-filter></activity>'), 'android { defaultConfig { targetSdkVersion 29 } }');
  try {
    const f = runPrecheck(bad, { now: AFTER_DUE }).findings.filter((x) => x.id === 'android-exported-missing');
    assert.deepEqual(f.map((x) => [x.severity, x.line]), [['blocker', 4], ['blocker', 7]]);
    assert.match(f[0].what, /<activity android:name="\.Main">/);
    assert.match(f[1].what, /<service android:name="\.Push">/);
    assert.deepEqual(runPrecheck(ok, { now: AFTER_DUE }).findings.filter((x) => x.id === 'android-exported-missing'), []);
    assert.equal(runPrecheck(old, { now: AFTER_DUE }).findings.find((x) => x.id === 'android-exported-missing').severity, 'warning');
  } finally { for (const d of [bad, ok, old]) rmSync(d, { recursive: true, force: true }); }
});

test('Play restricted permissions: grouped per declaration form, tools:node="remove" and comments respected', () => {
  const perms = [
    'READ_SMS', 'RECEIVE_SMS', 'READ_CALL_LOG', 'MANAGE_EXTERNAL_STORAGE', 'QUERY_ALL_PACKAGES', 'REQUEST_INSTALL_PACKAGES',
    'ACCESS_BACKGROUND_LOCATION', 'USE_EXACT_ALARM', 'USE_FULL_SCREEN_INTENT', 'FOREGROUND_SERVICE_LOCATION', 'READ_MEDIA_IMAGES',
  ].map((p) => `<uses-permission android:name="android.permission.${p}" />`).join('\n');
  const all = androidApp(manifestWith('', perms));
  const benign = androidApp(manifestWith('', [
    '<uses-permission android:name="android.permission.INTERNET" />',
    '<uses-permission android:name="android.permission.SCHEDULE_EXACT_ALARM" />',
    '<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />',
    '<uses-permission android:name="android.permission.READ_MEDIA_VISUAL_USER_SELECTED" />',
    '<uses-permission android:name="android.permission.READ_SMS" tools:node="remove" />',
    '<!-- <uses-permission android:name="android.permission.READ_CALL_LOG" /> -->',
  ].join('\n')));
  const removedElsewhere = androidApp(manifestWith('', '<uses-permission android:name="android.permission.QUERY_ALL_PACKAGES" />'), undefined, {
    'android/lib/src/main/AndroidManifest.xml': manifestWith('', '<uses-permission android:name="android.permission.QUERY_ALL_PACKAGES" tools:node="remove" />'),
  });
  try {
    const f = runPrecheck(all, { now: AFTER_DUE }).findings.filter((x) => x.id === 'play-restricted-permission');
    assert.equal(f.length, 9);
    assert.ok(f.every((x) => x.severity === 'warning' && /support\.google\.com\/googleplay/.test(x.ref)));
    assert.match(f.find((x) => /READ_SMS/.test(x.what)).what, /READ_SMS, RECEIVE_SMS, READ_CALL_LOG/);
    assert.ok(f.some((x) => /FOREGROUND_SERVICE_LOCATION/.test(x.what) && /foreground service declaration/.test(x.fix)));
    assert.ok(f.some((x) => /READ_MEDIA_IMAGES/.test(x.what) && /Photo and video/.test(x.fix)));
    assert.deepEqual(runPrecheck(benign, { now: AFTER_DUE }).findings.filter((x) => x.id === 'play-restricted-permission'), []);
    assert.deepEqual(runPrecheck(removedElsewhere, { now: AFTER_DUE }).findings.filter((x) => x.id === 'play-restricted-permission'), []);
  } finally { for (const d of [all, benign, removedElsewhere]) rmSync(d, { recursive: true, force: true }); }
});

// --- iOS ------------------------------------------------------------------------------

const iosApp = (infoBody, settings, extra = {}) => project({
  'ios/App.xcodeproj/project.pbxproj': `{\n\tbuildSettings = {\n${settings}\n\t};\n}`,
  'ios/App/Info.plist': plist(`<key>ITSAppUsesNonExemptEncryption</key><false/>${infoBody}`),
  'ios/App/PrivacyInfo.xcprivacy': plist('<key>NSPrivacyAccessedAPITypes</key><array/>'),
  ...extra,
});
const ALL4 = '<array><string>UIInterfaceOrientationPortrait</string><string>UIInterfaceOrientationPortraitUpsideDown</string><string>UIInterfaceOrientationLandscapeLeft</string><string>UIInterfaceOrientationLandscapeRight</string></array>';
const PORTRAIT = '<array><string>UIInterfaceOrientationPortrait</string></array>';

test('iPad orientations: iPad target missing some is a warning; full screen is info; iPhone-only or all four is fine', () => {
  const ipad = '\t\tINFOPLIST_FILE = App/Info.plist;\n\t\tTARGETED_DEVICE_FAMILY = "1,2";';
  const iphone = '\t\tINFOPLIST_FILE = App/Info.plist;\n\t\tTARGETED_DEVICE_FAMILY = 1;';
  const cases = {
    missing: iosApp(`<key>UISupportedInterfaceOrientations</key>${PORTRAIT}`, ipad),
    fullScreen: iosApp(`<key>UISupportedInterfaceOrientations~ipad</key>${PORTRAIT}<key>UIRequiresFullScreen</key><true/>`, ipad),
    allFour: iosApp(`<key>UISupportedInterfaceOrientations</key>${PORTRAIT}<key>UISupportedInterfaceOrientations~ipad</key>${ALL4}`, ipad),
    iphoneOnly: iosApp(`<key>UISupportedInterfaceOrientations</key>${PORTRAIT}`, iphone),
    generated: iosApp('', '\t\tGENERATE_INFOPLIST_FILE = YES;\n\t\tINFOPLIST_KEY_UISupportedInterfaceOrientations_iPad = "UIInterfaceOrientationPortrait UIInterfaceOrientationLandscapeLeft";\n\t\tTARGETED_DEVICE_FAMILY = "1,2";'),
    testTarget: iosApp(`<key>UISupportedInterfaceOrientations</key>${PORTRAIT}`, `${ipad}\n\t\tTEST_HOST = "$(BUILT_PRODUCTS_DIR)/App.app/App";`),
  };
  try {
    const sev = (d) => runPrecheck(d, { now: AFTER_DUE }).findings.filter((f) => f.id === 'ipad-orientations').map((f) => f.severity);
    assert.deepEqual(sev(cases.missing), ['warning']);
    assert.deepEqual(sev(cases.fullScreen), ['info']);
    assert.deepEqual(sev(cases.allFour), []);
    assert.deepEqual(sev(cases.iphoneOnly), []);
    assert.deepEqual(sev(cases.generated), ['warning']);
    assert.deepEqual(sev(cases.testTarget), []);
    assert.match(runPrecheck(cases.missing, { now: AFTER_DUE }).findings[0].ref, /tn3192/);
  } finally { for (const d of Object.values(cases)) rmSync(d, { recursive: true, force: true }); }
});

const rnApp = (deps, extra = {}, info = '') => project({
  'package.json': JSON.stringify({ dependencies: { 'react-native': '0.81.0', ...deps }, devDependencies: extra.dev || {} }),
  'ios/App.xcodeproj/project.pbxproj': '//',
  'ios/App/Info.plist': plist(`<key>ITSAppUsesNonExemptEncryption</key><false/>${info}`),
  'ios/App/PrivacyInfo.xcprivacy': plist('<key>NSPrivacyAccessedAPITypes</key><array/>'),
  ...(extra.files || {}),
});

test('4.8: social login without an equivalent option warns; Sign in with Apple in any form silences it', () => {
  const g = { '@react-native-google-signin/google-signin': '^16.0.0' };
  const cases = {
    google: rnApp(g),
    withLib: rnApp({ ...g, '@invertase/react-native-apple-authentication': '^2.5.0' }),
    withEntitlement: rnApp(g, { files: { 'ios/App/App.entitlements': plist('<key>com.apple.developer.applesignin</key><array><string>Default</string></array>') } }),
    withFirebaseApple: rnApp(g, { files: { 'src/auth.ts': 'const p = new OAuthProvider("apple.com");' } }),
    devOnly: rnApp({}, { dev: g }),
    fbEventsOnly: rnApp({ 'react-native-fbsdk-next': '^13.0.0' }, { files: { 'src/a.ts': "import { AppEventsLogger } from 'react-native-fbsdk-next';" } }),
    fbLogin: rnApp({ 'react-native-fbsdk-next': '^13.0.0' }, { files: { 'src/a.ts': "import { LoginManager } from 'react-native-fbsdk-next';" } }),
    authSessionGoogle: rnApp({ 'expo-auth-session': '^6.0.0' }, { files: { 'src/a.ts': "import * as Google from 'expo-auth-session/providers/google';" } }),
    authSessionGeneric: rnApp({ 'expo-auth-session': '^6.0.0' }, { files: { 'src/a.ts': "import { useAuthRequest } from 'expo-auth-session';" } }),
  };
  try {
    const fired = Object.fromEntries(Object.entries(cases).map(([k, d]) => [k, runPrecheck(d, { now: AFTER_DUE }).findings.filter((f) => f.id === 'third-party-login-without-alternative').map((f) => f.severity)]));
    assert.deepEqual(fired, { google: ['warning'], withLib: [], withEntitlement: [], withFirebaseApple: [], devOnly: [], fbEventsOnly: [], fbLogin: ['warning'], authSessionGoogle: ['warning'], authSessionGeneric: [] });
    const f = runPrecheck(cases.google, { now: AFTER_DUE }).findings.find((x) => x.id === 'third-party-login-without-alternative');
    assert.match(f.why, /Not required when/);
    assert.match(f.guideline, /4\.8/);
  } finally { for (const d of Object.values(cases)) rmSync(d, { recursive: true, force: true }); }
});

test('ATT: an ads SDK without the string is info; an ATT library without it blocks; the string silences both', () => {
  const ads = rnApp({ 'react-native-google-mobile-ads': '^15.0.0' });
  const adsOk = rnApp({ 'react-native-google-mobile-ads': '^15.0.0' }, {}, '<key>NSUserTrackingUsageDescription</key><string>Show ads that match your interests.</string>');
  const att = rnApp({ 'react-native-tracking-transparency': '^0.1.2' });
  try {
    assert.deepEqual(runPrecheck(ads, { now: AFTER_DUE }).findings.filter((f) => /tracking|usage/.test(f.id)).map((f) => [f.id, f.severity]), [['tracking-sdk-without-att', 'info']]);
    assert.deepEqual(runPrecheck(adsOk, { now: AFTER_DUE }).findings.filter((f) => /tracking|usage/.test(f.id)), []);
    const f = runPrecheck(att, { now: AFTER_DUE }).findings.filter((x) => /tracking|usage/.test(x.id));
    assert.deepEqual(f.map((x) => [x.id, x.severity]), [['missing-usage-description', 'blocker']]);
    assert.match(f[0].why, /Your app crashes/);
  } finally { for (const d of [ads, adsOk, att]) rmSync(d, { recursive: true, force: true }); }
});

test('3.1.1: a payment SDK without IAP warns; any IAP library or StoreKit code silences it', () => {
  const stripe = { '@stripe/stripe-react-native': '^0.50.0' };
  const cases = {
    stripe: rnApp(stripe),
    withIap: rnApp({ ...stripe, 'react-native-iap': '^14.0.0' }),
    withRevenueCat: rnApp({ ...stripe, 'react-native-purchases': '^9.0.0' }),
    withStoreKit: rnApp(stripe, { files: { 'ios/App/Store.swift': 'import StoreKit\n' } }),
    serverStripe: rnApp({ stripe: '^17.0.0' }),
  };
  try {
    const fired = Object.fromEntries(Object.entries(cases).map(([k, d]) => [k, runPrecheck(d, { now: AFTER_DUE }).findings.filter((f) => f.id === 'external-payments-without-iap').length]));
    assert.deepEqual(fired, { stripe: 1, withIap: 0, withRevenueCat: 0, withStoreKit: 0, serverStripe: 0 });
    assert.match(runPrecheck(cases.stripe, { now: AFTER_DUE }).findings.find((f) => f.id === 'external-payments-without-iap').why, /3\.1\.3\(e\).*physical goods/);
  } finally { for (const d of Object.values(cases)) rmSync(d, { recursive: true, force: true }); }
});

test('Face ID: biometric libraries need the key (blocker); keychain counts as evidence, never as need', () => {
  const bio = rnApp({ 'react-native-biometrics': '^3.0.0' });
  const bioOk = rnApp({ 'react-native-biometrics': '^3.0.0' }, {}, '<key>NSFaceIDUsageDescription</key><string>Unlock with Face ID.</string>');
  const keychain = rnApp({ 'react-native-keychain': '^10.0.0' });
  const keychainKey = rnApp({ 'react-native-keychain': '^10.0.0' }, {}, '<key>NSFaceIDUsageDescription</key><string>Unlock with Face ID.</string>');
  const flutter = project({
    'pubspec.yaml': 'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n  local_auth: ^3.0.0\nflutter:\n  uses-material-design: true\n',
    'ios/Runner.xcodeproj/project.pbxproj': '//',
    'ios/Runner/Info.plist': plist('<key>ITSAppUsesNonExemptEncryption</key><false/>'),
    'ios/Runner/PrivacyInfo.xcprivacy': plist('<key>NSPrivacyAccessedAPITypes</key><array/>'),
  });
  const expoDefault = expoApp({}, { 'expo-local-authentication': '~17.0.0' });
  try {
    const f = purpose(runPrecheck(bio, { now: AFTER_DUE }));
    assert.deepEqual(f.map((x) => [x.severity, x.what.split(',')[0]]), [['blocker', 'react-native-biometrics needs NSFaceIDUsageDescription']]);
    assert.match(f[0].why, /authorization requests may fail/);
    assert.deepEqual(purpose(runPrecheck(bioOk, { now: AFTER_DUE })), []);
    assert.deepEqual(purpose(runPrecheck(keychain, { now: AFTER_DUE })), []);
    assert.deepEqual(runPrecheck(keychainKey, { now: AFTER_DUE }).findings.filter((x) => x.id === 'unused-usage-description'), []);
    assert.deepEqual(purpose(runPrecheck(flutter, { now: AFTER_DUE })).map((x) => x.severity), ['blocker']);
    const d = purpose(runPrecheck(expoDefault, { now: AFTER_DUE }));
    assert.deepEqual(d.map((x) => [x.id, x.severity]), [['default-usage-description', 'warning']]);
    assert.match(d[0].fix, /"faceIDPermission"/);
  } finally { for (const x of [bio, bioOk, keychain, keychainKey, flutter, expoDefault]) rmSync(x, { recursive: true, force: true }); }
});

// --- signing material --------------------------------------------------------------------

const hasGit = spawnSync('git', ['--version']).status === 0;

test('signing material: committed files warn, untracked are ignored, debug.keystore and client configs never count', { skip: !hasGit }, () => {
  const SECRET_MARK = 'not-a-real-secret-value';
  const dir = project({
    'package.json': JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }),
    'android/settings.gradle': "include ':app'",
    'android/app/build.gradle': `android { defaultConfig { targetSdkVersion 36 }\n signingConfigs { debug { storePassword 'android'\n keyPassword 'android' }\n release { storePassword keystoreProperties['storePassword']\n keyPassword System.getenv("KEY_PW") } } }`,
    'android/app/debug.keystore': 'placeholder',
    'android/app/release.jks': 'placeholder',
    'android/gradle.properties': `org.gradle.jvmargs=-Xmx2048m\nMYAPP_UPLOAD_STORE_PASSWORD=${SECRET_MARK}\n`,
    'android/app/google-services.json': JSON.stringify({ project_info: { project_id: 'example' }, client: [] }),
    'ios/App/GoogleService-Info.plist': plist('<key>API_KEY</key><string>client-config</string>'),
    'deploy/play-service-account.json': JSON.stringify({ type: 'service_account', private_key: `-----BEGIN PRIV` + `ATE KEY-----\n${SECRET_MARK}\n-----END PRIVATE KEY-----\n` }),
    'ios/AuthKey_ABC123.p8': 'placeholder',
  });
  try {
    const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    git('init', '-q');
    git('add', 'package.json', 'android', 'deploy', 'ios/App');
    const r = runPrecheck(dir, { now: AFTER_DUE });
    const f = r.findings.filter((x) => x.id === 'signing-material-committed');
    assert.equal(f.length, 1);
    assert.equal(f[0].severity, 'warning');
    assert.match(f[0].what, /^Committed to git: /);
    for (const want of ['android/app/release.jks', 'android/gradle.properties (signing passwords in gradle.properties (MYAPP_UPLOAD_STORE_PASSWORD))', 'deploy/play-service-account.json']) assert.ok(f[0].what.includes(want), want);
    // Not tracked, so not reported; debug.keystore, 'android' and client configs never.
    assert.doesNotMatch(f[0].what, /\.p8|debug\.keystore|build\.gradle|google-services|GoogleService-Info/);
    assert.doesNotMatch(JSON.stringify(r) + formatReport(r) + formatMarkdown(r), new RegExp(SECRET_MARK));
    assert.match(f[0].fix, /rotate/);
    // Without git the same files are only mentioned as present.
    rmSync(join(dir, '.git'), { recursive: true, force: true });
    const nogit = runPrecheck(dir, { now: AFTER_DUE }).findings.find((x) => x.id === 'signing-material-committed');
    assert.equal(nogit.severity, 'info');
    assert.match(nogit.what, /^In the project folder: .*\.p8/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('git index parser: versions 2 and 4 agree with git ls-files', { skip: !hasGit }, () => {
  // A long path followed by a short one makes v4's prefix-strip count need a multi-byte varint.
  const dir = project({ 'a.txt': '1', 'dir/b.txt': '2', 'dir/sub/c.txt': '3', [`${'d'.repeat(90)}/${'e'.repeat(90)}/f.txt`]: '4', 'z.txt': '5' });
  try {
    const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    git('init', '-q');
    git('add', '.');
    const want = git('ls-files').stdout.trim().split('\n');
    assert.deepEqual(parseGitIndex(readFileSync(join(dir, '.git', 'index'))), want);
    git('update-index', '--index-version', '4');
    assert.deepEqual(parseGitIndex(readFileSync(join(dir, '.git', 'index'))), want);
    assert.equal(parseGitIndex(Buffer.from('nope')), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

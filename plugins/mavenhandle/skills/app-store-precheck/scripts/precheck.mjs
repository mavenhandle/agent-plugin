#!/usr/bin/env node
// App Store / Google Play rejection pre-check. MIT licensed, part of
// https://github.com/mavenhandle/agent-plugin
//
// Zero dependencies, Node 18+. Reads files only: it never runs project code,
// never installs anything and never uses the network.
//
//   node precheck.mjs [projectDir] [--json]   one-shot report (exit 1 if blockers)
//   node precheck.mjs --mcp                   stdio MCP server, tool `precheck_app`

import { readdirSync, readFileSync, statSync, lstatSync } from 'node:fs';
import { join, relative, resolve, basename, extname, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const VERSION = '1.5.0';
export const MORE_URL = 'https://mavenhandle.com';
const FOOTER = `Full scan, fixes and builds: ${MORE_URL}`;

// ---------------------------------------------------------------------------
// Dated facts. Re-read the source before changing a value.
// ---------------------------------------------------------------------------
export const PLAY_TARGET_API = Object.freeze({
  // "New apps and app updates must target Android 16 (API level 36) or higher"
  // (phones/tablets; Wear OS and Automotive 35, TV and XR 34).
  minimum: 36,
  // "Existing apps must target Android 15 (API level 35) or higher to remain
  // available to new users on devices running Android OS higher than your
  // app's target API level."
  existingAppsMinimum: 35,
  verifiedOn: '2026-11-30',
  source: 'https://support.google.com/googleplay/android-developer/answer/11926878',
});

export const ASC_AGE_RATING = Object.freeze({
  // "All apps must have these declarations completed by January 12, 2027."
  due: '2027-01-12',
  verifiedOn: '2026-11-30',
  source: 'https://developer.apple.com/news/?id=yxkh08us',
});

const GUIDELINES_URL = 'https://developer.apple.com/app-store/review/guidelines/';
const ATS_DOC = 'https://developer.apple.com/documentation/bundleresources/information-property-list/nsapptransportsecurity/nsallowsarbitraryloads';
const RRA_DOC = 'https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api';
const ENC_DOC = 'https://developer.apple.com/documentation/bundleresources/information-property-list/itsappusesnonexemptencryption';

// ---------------------------------------------------------------------------
// Walking the tree
// ---------------------------------------------------------------------------
const SKIP_DIRS = new Set([
  'node_modules', 'Pods', 'build', '.git', 'DerivedData', '.gradle', '.expo', '.dart_tool',
  'Carthage', '.next', '.nuxt', '.svelte-kit', 'dist', 'www', 'vendor', '.build', '.symlinks',
  'ephemeral', 'coverage', '.idea', '.vscode', '.cxx', 'intermediates', 'outputs',
]);
const MAX_ENTRIES = 40000;
const MAX_DEPTH = 16;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;

const NATIVE_IOS_EXT = new Set(['.swift', '.m', '.mm', '.h', '.c', '.cc', '.cpp']);
const SOURCE_EXT = new Set([...NATIVE_IOS_EXT, '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.dart', '.vue', '.svelte']);

function walk(root) {
  const files = [];
  const dirs = [];
  let entries = 0;
  let truncated = false;
  const visit = (dir, depth) => {
    if (depth > MAX_DEPTH || truncated) return;
    let list;
    try { list = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      if (++entries > MAX_ENTRIES) { truncated = true; return; }
      if (d.isSymbolicLink()) continue;
      const full = join(dir, d.name);
      const rel = relative(root, full).split(sep).join('/');
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name)) continue;
        // Capacitor copies the built web app into the native projects.
        if (d.name === 'public' && /(^|\/)(ios|android)\//.test(rel)) continue;
        if (d.name.endsWith('.xcodeproj') || d.name.endsWith('.xcworkspace')) dirs.push(rel);
        visit(full, depth + 1);
      } else if (d.isFile()) {
        files.push(rel);
      }
    }
  };
  visit(root, 0);
  return { files, dirs, truncated };
}

function readText(root, rel) {
  try {
    const full = join(root, rel);
    const st = lstatSync(full);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return readFileSync(full, 'utf8');
  } catch { return null; }
}

function readJson(root, rel) {
  const t = readText(root, rel);
  if (t == null) return null;
  try { return JSON.parse(t); } catch { return null; }
}

// ---------------------------------------------------------------------------
// A small XML property-list reader (binary plists are skipped).
// ---------------------------------------------------------------------------
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

export function parsePlist(xml) {
  if (typeof xml !== 'string' || xml.startsWith('bplist')) return null;
  const src = xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '').replace(/<!DOCTYPE[^>]*>/gi, '');
  const tokens = [];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z]+)\b[^>]*?(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[1] !== undefined) tokens.push({ t: 'text', v: m[1] });
    else if (m[3]) tokens.push({ t: m[2] ? 'close' : m[4] ? 'empty' : 'open', n: m[3] });
    else tokens.push({ t: 'text', v: decodeEntities(m[5]) });
  }
  let i = 0;
  const skipWs = () => { while (i < tokens.length && tokens[i].t === 'text' && !tokens[i].v.trim()) i++; };
  const textUntilClose = (name) => {
    let out = '';
    while (i < tokens.length && !(tokens[i].t === 'close' && tokens[i].n === name)) {
      if (tokens[i].t !== 'text') throw new Error(`unexpected <${tokens[i].n}> in <${name}>`);
      out += tokens[i++].v;
    }
    if (i >= tokens.length) throw new Error(`unclosed <${name}>`);
    i++;
    return out;
  };
  const value = () => {
    skipWs();
    const tok = tokens[i++];
    if (!tok) throw new Error('unexpected end');
    if (tok.t === 'empty') {
      if (tok.n === 'true') return true;
      if (tok.n === 'false') return false;
      if (tok.n === 'dict') return {};
      if (tok.n === 'array') return [];
      if (tok.n === 'string') return '';
      throw new Error(`unexpected <${tok.n}/>`);
    }
    if (tok.t !== 'open') throw new Error('expected a value');
    switch (tok.n) {
      case 'dict': {
        const obj = {};
        for (;;) {
          skipWs();
          const k = tokens[i];
          if (!k) throw new Error('unclosed <dict>');
          if (k.t === 'close' && k.n === 'dict') { i++; return obj; }
          if (k.t !== 'open' || k.n !== 'key') throw new Error('expected <key>');
          i++;
          const key = textUntilClose('key');
          obj[key] = value();
        }
      }
      case 'array': {
        const arr = [];
        for (;;) {
          skipWs();
          const k = tokens[i];
          if (!k) throw new Error('unclosed <array>');
          if (k.t === 'close' && k.n === 'array') { i++; return arr; }
          arr.push(value());
        }
      }
      case 'true': textUntilClose('true'); return true;
      case 'false': textUntilClose('false'); return false;
      case 'integer': return parseInt(textUntilClose('integer').trim(), 10);
      case 'real': return parseFloat(textUntilClose('real').trim());
      case 'string': case 'date': case 'data': return textUntilClose(tok.n);
      case 'plist': {
        const v = value();
        skipWs();
        return v;
      }
      default: throw new Error(`unknown <${tok.n}>`);
    }
  };
  try { return value(); } catch { return null; }
}

// ---------------------------------------------------------------------------
// JS/TS config reading without running it
// ---------------------------------------------------------------------------
export function stripJsComments(text) {
  let out = '';
  let q = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (q) {
      out += c;
      if (c === '\\') { out += n ?? ''; i++; } else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; out += c; continue; }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
    out += c;
  }
  return out;
}

function balancedObjectAt(text, open) {
  let depth = 0;
  let q = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '\\') i++; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(open + 1, i);
  }
  return null;
}

/** The `server.url` a Capacitor config sets, as { url, literal }, or null. */
export function capacitorServerUrl(file, text) {
  if (typeof text !== 'string') return null;
  if (file.endsWith('.json')) {
    let j;
    try { j = JSON.parse(text); } catch { return null; }
    const u = j && j.server && typeof j.server === 'object' ? j.server.url : undefined;
    return typeof u === 'string' && u.trim() ? { url: u.trim(), literal: true } : null;
  }
  const src = stripJsComments(text);
  const re = /["']?\bserver["']?\s*:\s*\{/g;
  let m;
  while ((m = re.exec(src))) {
    const body = balancedObjectAt(src, m.index + m[0].length - 1);
    if (body == null) continue;
    // Only keys at the top level of the server object.
    let flat = '';
    let depth = 0;
    for (const c of body) { if (c === '{' || c === '[' || c === '(') depth++; else if (c === '}' || c === ']' || c === ')') depth--; else if (depth === 0) flat += c; }
    const u = /(?:^|[,\s{])["']?url["']?\s*:\s*([^,\n}]+)/.exec(flat);
    if (!u) continue;
    const raw = u[1].trim();
    const lit = /^(["'`])(.*)\1$/.exec(raw);
    if (lit) return lit[2] ? { url: lit[2], literal: true } : null;
    if (raw === 'undefined' || raw === 'null' || raw === '') continue;
    return { url: raw, literal: false };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Evidence tables
// ---------------------------------------------------------------------------
// Usage-description key -> what in the dependency names or the source shows
// the capability is used. Unknown keys are never reported.
const USAGE_EVIDENCE = {
  NSCameraUsageDescription: {
    what: 'the camera',
    deps: /camera|barcode|scanner|\bqr|image-?picker|vision|mlkit|document-?scan|video/i,
    src: /\bAVCaptureDevice\b|\bAVCaptureSession\b|\bUIImagePickerController\b|\bVNDocumentCameraViewController\b|\bDataScannerViewController\b|getUserMedia|\bImagePicker\b|\bCameraController\b/,
  },
  NSMicrophoneUsageDescription: {
    what: 'the microphone',
    deps: /audio|microphone|voice|record|speech|webrtc|agora|twilio|video|camera|livekit|zoom/i,
    src: /\bAVAudioRecorder\b|\bAVAudioEngine\b|\bAVCaptureDevice\b|\bSFSpeechRecognizer\b|getUserMedia|\bAudioRecorder\b/,
  },
  NSPhotoLibraryUsageDescription: {
    what: 'the photo library',
    deps: /photo|image-?picker|media|gallery|camera|file-?picker|document-?picker/i,
    src: /\bPHPhotoLibrary\b|\bPHAsset\b|\bPHPicker\w*|\bUIImagePickerController\b|\bImagePicker\b/,
  },
  NSPhotoLibraryAddUsageDescription: {
    what: 'saving to the photo library',
    deps: /photo|image-?picker|media|gallery|camera|file-?system|share|save/i,
    src: /UIImageWriteToSavedPhotosAlbum|UISaveVideoAtPathToSavedPhotosAlbum|\bPHPhotoLibrary\b|\bPHAssetCreationRequest\b|\bImageGallerySaver\b/,
  },
  NSLocationWhenInUseUsageDescription: { what: 'location', deps: /geolocation|location|maps?\b|mapbox|geofenc|places/i, src: /\bCLLocationManager\b|\bCoreLocation\b|\bMKMapView\b|navigator\.geolocation|\bGeolocator\b/ },
  NSLocationAlwaysAndWhenInUseUsageDescription: { what: 'location', deps: /geolocation|location|maps?\b|mapbox|geofenc|places/i, src: /\bCLLocationManager\b|\bCoreLocation\b|navigator\.geolocation|\bGeolocator\b/ },
  NSLocationAlwaysUsageDescription: { what: 'location', deps: /geolocation|location|maps?\b|mapbox|geofenc|places/i, src: /\bCLLocationManager\b|\bCoreLocation\b|navigator\.geolocation|\bGeolocator\b/ },
  NSContactsUsageDescription: { what: 'contacts', deps: /contact/i, src: /\bCNContactStore\b|\bCNContactPickerViewController\b|\bContactsUI\b/ },
  NSCalendarsUsageDescription: { what: 'the calendar', deps: /calendar/i, src: /\bEKEventStore\b/ },
  NSCalendarsFullAccessUsageDescription: { what: 'the calendar', deps: /calendar/i, src: /\bEKEventStore\b/ },
  NSCalendarsWriteOnlyAccessUsageDescription: { what: 'the calendar', deps: /calendar/i, src: /\bEKEventStore\b/ },
  NSRemindersUsageDescription: { what: 'reminders', deps: /reminder|calendar/i, src: /\bEKEventStore\b/ },
  NSRemindersFullAccessUsageDescription: { what: 'reminders', deps: /reminder|calendar/i, src: /\bEKEventStore\b/ },
  NSFaceIDUsageDescription: { what: 'Face ID', deps: /biometric|face-?id|local[-_]?auth|fingerprint|keychain|secure-?stor/i, src: /\bLAContext\b|\bLocalAuthentication\b/ },
  NSBluetoothAlwaysUsageDescription: { what: 'Bluetooth', deps: /bluetooth|\bble\b|[-_]ble\b|blue_?plus/i, src: /\bCBCentralManager\b|\bCBPeripheralManager\b|\bCoreBluetooth\b/ },
  NSBluetoothPeripheralUsageDescription: { what: 'Bluetooth', deps: /bluetooth|\bble\b|[-_]ble\b|blue_?plus/i, src: /\bCBCentralManager\b|\bCBPeripheralManager\b|\bCoreBluetooth\b/ },
  NSMotionUsageDescription: { what: 'motion data', deps: /motion|pedometer|sensors|health/i, src: /\bCMMotionManager\b|\bCMPedometer\b|\bCMMotionActivityManager\b|\bCoreMotion\b/ },
  NSSpeechRecognitionUsageDescription: { what: 'speech recognition', deps: /speech|voice/i, src: /\bSFSpeechRecognizer\b/ },
  NSHealthShareUsageDescription: { what: 'HealthKit', deps: /health/i, src: /\bHKHealthStore\b|\bHealthKit\b/ },
  NSHealthUpdateUsageDescription: { what: 'HealthKit', deps: /health/i, src: /\bHKHealthStore\b|\bHealthKit\b/ },
  NSUserTrackingUsageDescription: {
    what: 'App Tracking Transparency',
    deps: /tracking-?transparency|app-?tracking|admob|google-?mobile-?ads|facebook|fbsdk|appsflyer|adjust|branch|applovin|ironsource|unity-?ads/i,
    src: /\bATTrackingManager\b|requestTrackingAuthorization|requestTrackingPermissions/,
  },
  NFCReaderUsageDescription: { what: 'NFC', deps: /nfc/i, src: /\bNFC\w*ReaderSession\b|\bCoreNFC\b/ },
};

// Required-reason API categories, detected in the project's own native code
// (Swift / Objective-C / C). Third-party pods ship their own manifests.
const RRA_EVIDENCE = {
  NSPrivacyAccessedAPICategoryUserDefaults: /\bUserDefaults\b|\bNSUserDefaults\b|@AppStorage\b/,
  NSPrivacyAccessedAPICategoryFileTimestamp: /\bNSFileCreationDate\b|\bNSFileModificationDate\b|\bcreationDateKey\b|\bcontentModificationDateKey\b|\bfileModificationDate\b|\bgetattrlist\s*\(|\b[fl]?stat\s*\(/,
  NSPrivacyAccessedAPICategorySystemBootTime: /\bsystemUptime\b|\bmach_absolute_time\s*\(/,
  NSPrivacyAccessedAPICategoryDiskSpace: /\bvolumeAvailableCapacity\w*Key\b|\bvolumeTotalCapacityKey\b|\bNSFileSystemFreeSize\b|\bNSFileSystemSize\b|\bsystemFreeSize\b|\bstatv?fs\s*\(/,
  NSPrivacyAccessedAPICategoryActiveKeyboards: /\bactiveInputModes\b/,
};
const shortCategory = (c) => c.replace('NSPrivacyAccessedAPICategory', '');

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------
const SEVERITY_ORDER = { blocker: 0, warning: 1, info: 2 };

export function runPrecheck(dir, { now = new Date() } = {}) {
  const root = resolve(dir || '.');
  const st = (() => { try { return statSync(root); } catch { return null; } })();
  if (!st || !st.isDirectory()) throw new Error(`Not a directory: ${root}`);

  const { files, dirs, truncated } = walk(root);
  const has = (rel) => files.includes(rel);
  const byName = (name) => files.filter((f) => basename(f) === name);
  const findings = [];
  const notes = [];
  const add = (f) => findings.push(f);

  // --- dependencies (names only) -------------------------------------------
  const depNames = new Set();
  for (const f of byName('package.json')) {
    const j = readJson(root, f);
    if (!j) continue;
    for (const k of ['dependencies', 'devDependencies', 'optionalDependencies']) for (const n of Object.keys(j[k] || {})) depNames.add(n);
  }
  const rootPkg = readJson(root, 'package.json') || {};
  const rootDeps = { ...(rootPkg.dependencies || {}), ...(rootPkg.devDependencies || {}) };
  for (const f of byName('pubspec.yaml')) {
    const t = readText(root, f) || '';
    for (const m of t.matchAll(/^\s{2}([a-z0-9_]+)\s*:/gm)) depNames.add(m[1]);
  }
  for (const f of byName('Podfile')) for (const m of (readText(root, f) || '').matchAll(/^\s*pod\s+['"]([^'"]+)/gm)) depNames.add(m[1]);
  for (const f of files.filter((x) => x.endsWith('.pbxproj'))) for (const m of (readText(root, f) || '').matchAll(/repositoryURL\s*=\s*"?([^";]+)/g)) depNames.add(m[1]);
  for (const f of byName('Package.swift')) for (const m of (readText(root, f) || '').matchAll(/\.package\([^)]*url:\s*"([^"]+)"/g)) depNames.add(m[1]);
  const cordovaXml = has('config.xml') ? readText(root, 'config.xml') : null;
  if (cordovaXml) for (const m of cordovaXml.matchAll(/<plugin\s+name="([^"]+)"/g)) depNames.add(m[1]);

  // --- Expo config (static app.json only; app.config.js is never run) ------
  const appJson = readJson(root, 'app.json');
  const expo = appJson && typeof appJson.expo === 'object' ? appJson.expo : null;
  const expoPlugins = [];
  if (expo && Array.isArray(expo.plugins)) {
    for (const p of expo.plugins) {
      const name = typeof p === 'string' ? p : Array.isArray(p) && typeof p[0] === 'string' ? p[0] : null;
      if (name) { depNames.add(name); expoPlugins.push({ name, options: Array.isArray(p) ? p[1] : undefined }); }
    }
  }
  if (has('app.config.js') || has('app.config.ts')) notes.push('app.config.js/ts was not evaluated (this tool never runs project code); only app.json was read.');
  const depText = [...depNames].join(' ');

  // --- project type ---------------------------------------------------------
  const capConfigs = ['capacitor.config.json', 'capacitor.config.ts', 'capacitor.config.js'].filter(has);
  const isCapacitor = capConfigs.length > 0 || '@capacitor/core' in rootDeps;
  const isCordova = !!(cordovaXml && /<widget\b/.test(cordovaXml)) || 'cordova-ios' in rootDeps || 'cordova-android' in rootDeps;
  const isExpo = !!expo || 'expo' in rootDeps;
  const isReactNative = !isExpo && 'react-native' in rootDeps;
  const pubspec = has('pubspec.yaml') ? readText(root, 'pubspec.yaml') || '' : '';
  const isFlutter = /^\s*flutter\s*:/m.test(pubspec);
  const xcodeprojs = dirs.filter((d) => d.endsWith('.xcodeproj'));
  const gradleFiles = files.filter((f) => /(^|\/)[^/]*\.gradle(\.kts)?$/.test(f));
  const types = [];
  if (isCapacitor) types.push('Capacitor');
  if (isCordova) types.push('Cordova');
  if (isExpo) types.push('Expo');
  if (isReactNative) types.push('React Native');
  if (isFlutter) types.push('Flutter');
  if (!types.length && xcodeprojs.length) types.push('Native iOS (Xcode)');
  if (!types.length && gradleFiles.length) types.push('Native Android (Gradle)');
  const plistFiles = files.filter((f) => basename(f) === 'Info.plist' && !/(^|\/)[^/]*Tests?\//.test(f));
  const ios = xcodeprojs.length > 0 || plistFiles.length > 0 || isExpo || '@capacitor/ios' in rootDeps || 'cordova-ios' in rootDeps;
  const android = gradleFiles.length > 0 || isExpo || '@capacitor/android' in rootDeps || 'cordova-android' in rootDeps;
  const webWrapper = isCapacitor || isCordova;

  // --- Info.plist keys (files, pbxproj build settings, Expo infoPlist) -------
  const plists = [];
  for (const f of plistFiles) {
    const v = parsePlist(readText(root, f) || '');
    if (v && typeof v === 'object' && !Array.isArray(v)) plists.push({ file: f, dict: v });
  }
  for (const f of files.filter((x) => x.endsWith('.pbxproj'))) {
    const t = readText(root, f) || '';
    const dict = {};
    for (const m of t.matchAll(/INFOPLIST_KEY_(\w+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))\s*;/g)) dict[m[1]] = m[2] ?? m[3];
    if (Object.keys(dict).length) plists.push({ file: f, dict, buildSettings: true });
  }
  if (expo && expo.ios && typeof expo.ios.infoPlist === 'object' && expo.ios.infoPlist) plists.push({ file: 'app.json', dict: expo.ios.infoPlist, expo: true });

  // --- source evidence, read once ------------------------------------------
  const sourceFiles = files.filter((f) => SOURCE_EXT.has(extname(f)) && !f.endsWith('.min.js'));
  const sources = [];
  let budget = MAX_SOURCE_BYTES;
  for (const f of sourceFiles) {
    if (budget <= 0) { notes.push('Source reading stopped at the size cap; usage checks may be incomplete.'); break; }
    const t = readText(root, f);
    if (t == null) continue;
    budget -= t.length;
    sources.push({ file: f, text: t, native: NATIVE_IOS_EXT.has(extname(f)) });
  }
  const sourceMatches = (re, nativeOnly = false) => sources.find((s) => (!nativeOnly || s.native) && re.test(s.text));

  // --- rule: remote content loader -----------------------------------------
  const capFiles = [...capConfigs, ...files.filter((f) => /(^|\/)(ios|android)\/.*capacitor\.config\.json$/.test(f))];
  let remoteLoader = false;
  for (const f of capFiles) {
    const r = capacitorServerUrl(f, readText(root, f));
    if (!r) continue;
    remoteLoader = remoteLoader || r.literal;
    add({
      id: 'remote-content-loader',
      severity: r.literal ? 'blocker' : 'warning',
      file: f,
      what: r.literal
        ? `server.url is set to ${r.url.slice(0, 120)}, so the app opens that website instead of the web files bundled inside it.`
        : `server.url is set from an expression (${r.url.slice(0, 80)}). If it has a value in release builds, the app opens a website instead of its bundled files.`,
      why: 'Apple rejects apps that load a hosted website as their content: it is a repackaged website (guideline 4.2) and, found by binary analysis, a feature App Review cannot see in the bundle (2.5.19, Oct 2026 rejections also cited 5.6).',
      fix: 'Remove server.url (keep it only in a local live-reload config that is never committed), build the web app into webDir, then run `npx cap sync`.',
      guideline: 'Apple 2.5.19, 4.2',
    });
  }
  if (cordovaXml) {
    const m = /<content\s+src="(https?:\/\/[^"]+)"/i.exec(cordovaXml);
    if (m) {
      remoteLoader = true;
      add({
        id: 'remote-content-loader', severity: 'blocker', file: 'config.xml',
        what: `<content src> points at ${m[1].slice(0, 120)}, so the app opens a website instead of its bundled www files.`,
        why: 'Apple rejects apps that load a hosted website as their content: a repackaged website (guideline 4.2), and a feature not present in the reviewed bundle (2.5.19).',
        fix: 'Set <content src="index.html" /> and ship the built web app in www/.',
        guideline: 'Apple 2.5.19, 4.2',
      });
    }
  }

  // --- rule: App Transport Security open to every host ----------------------
  for (const p of plists) {
    const ats = p.dict.NSAppTransportSecurity;
    if (!ats || typeof ats !== 'object' || ats.NSAllowsArbitraryLoads !== true) continue;
    const overriding = ['NSAllowsArbitraryLoadsForMedia', 'NSAllowsArbitraryLoadsInWebContent', 'NSAllowsLocalNetworking'].filter((k) => k in ats);
    const where = p.expo ? 'expo.ios.infoPlist.NSAppTransportSecurity' : 'NSAppTransportSecurity';
    if (overriding.length) {
      add({
        id: 'ats-arbitrary-loads', severity: 'info', file: p.file,
        what: `${where}.NSAllowsArbitraryLoads is true, but ${overriding.join(', ')} is also present, so iOS 10+ ignores it.`,
        why: 'It has no effect at run time, but it still reads as "accept any connection" to anyone inspecting the binary.',
        fix: 'Remove NSAllowsArbitraryLoads.',
        guideline: 'Apple ATS docs',
        ref: ATS_DOC,
      });
      continue;
    }
    add({
      id: 'ats-arbitrary-loads', severity: remoteLoader ? 'blocker' : 'warning', file: p.file,
      what: `${where}.NSAllowsArbitraryLoads is true: App Transport Security accepts plain-HTTP connections to any host.`,
      why: remoteLoader
        ? 'Together with the remote content loader above this is the webview-wrapper pattern Apple rejected by binary analysis in 2026 (2.5.19, with 5.6). Apple also requires a written justification at review for this key.'
        : "Apple's documentation says you must supply a justification during App Store review if you set this key to YES.",
      fix: 'Remove the key. If one API host still needs HTTP, add only that host under NSExceptionDomains.',
      guideline: remoteLoader ? 'Apple 2.5.19; ATS docs' : 'Apple ATS docs',
      ref: ATS_DOC,
    });
  }

  // --- rule: usage descriptions with no matching capability -----------------
  const seenKeys = new Set();
  for (const p of plists) {
    for (const key of Object.keys(p.dict)) {
      const ev = USAGE_EVIDENCE[key];
      if (!ev || seenKeys.has(key)) continue;
      seenKeys.add(key);
      if (ev.deps.test(depText) || sourceMatches(ev.src)) continue;
      add({
        id: 'unused-usage-description', severity: 'warning', file: p.file,
        what: `${key} is declared, but no dependency or source file references ${ev.what}. (Heuristic: matched by library and API names.)`,
        why: 'Permission strings for capabilities the app does not use are a common wrapper-template leftover. Apple asks apps to request only data relevant to their core function (5.1.1(iii)) and flags capability declarations that do not match the app (2.5.19 binary-analysis rejections).',
        fix: `Remove ${key} if the app never uses ${ev.what}; if it does, make sure the string says exactly why.`,
        guideline: 'Apple 5.1.1(iii), 2.5.19',
      });
    }
  }

  // --- rule: privacy manifest ----------------------------------------------
  const manifests = files.filter((f) => f.endsWith('.xcprivacy'));
  const declared = new Set();
  for (const f of manifests) {
    const v = parsePlist(readText(root, f) || '');
    for (const e of (v && Array.isArray(v.NSPrivacyAccessedAPITypes) ? v.NSPrivacyAccessedAPITypes : [])) {
      if (e && typeof e.NSPrivacyAccessedAPIType === 'string') declared.add(e.NSPrivacyAccessedAPIType);
    }
  }
  const used = [];
  for (const [cat, re] of Object.entries(RRA_EVIDENCE)) {
    const hit = sourceMatches(re, true);
    if (hit) used.push({ cat, file: hit.file });
  }
  const hasNativeIos = xcodeprojs.length > 0;
  if (hasNativeIos && manifests.length === 0) {
    add({
      id: 'privacy-manifest-missing', severity: used.length ? 'blocker' : 'warning', file: xcodeprojs[0],
      what: used.length
        ? `No PrivacyInfo.xcprivacy in the project, and your code uses required-reason APIs: ${used.map((u) => `${shortCategory(u.cat)} (${u.file})`).join(', ')}.`
        : 'No PrivacyInfo.xcprivacy in the project.',
      why: used.length
        ? "Apple: since May 1, 2024, apps that don't describe their use of required reason API in their privacy manifest aren't accepted by App Store Connect."
        : 'App Store Connect refuses uploads whose required-reason API use is not declared in a privacy manifest, and most frameworks and SDKs touch at least UserDefaults.',
      fix: 'In Xcode: File > New > File > App Privacy, add it to the app target, and declare each NSPrivacyAccessedAPIType your code uses with an approved reason.',
      guideline: 'Apple privacy manifest (required reason API)',
      ref: RRA_DOC,
    });
  } else if (manifests.length) {
    for (const u of used) {
      if (declared.has(u.cat)) continue;
      add({
        id: 'privacy-manifest-undeclared-api', severity: 'blocker', file: manifests[0],
        what: `${u.file} uses a ${shortCategory(u.cat)} required-reason API, but no privacy manifest declares ${u.cat}.`,
        why: "Apple: since May 1, 2024, apps that don't describe their use of required reason API in their privacy manifest aren't accepted by App Store Connect.",
        fix: `Add an NSPrivacyAccessedAPITypes entry with NSPrivacyAccessedAPIType ${u.cat} and the approved reason code that matches your use.`,
        guideline: 'Apple privacy manifest (required reason API)',
        ref: RRA_DOC,
      });
    }
  } else if (isExpo && !hasNativeIos && !(expo && expo.ios && expo.ios.privacyManifests)) {
    add({
      id: 'privacy-manifest-expo', severity: 'info', file: 'app.json',
      what: 'expo.ios.privacyManifests is not set.',
      why: 'Expo writes PrivacyInfo.xcprivacy at prebuild. If your own native code or a library without its own manifest uses a required-reason API, App Store Connect refuses the upload.',
      fix: 'If App Store Connect reports a missing API declaration (ITMS-91053), add the category under expo.ios.privacyManifests.NSPrivacyAccessedAPITypes.',
      guideline: 'Apple privacy manifest (required reason API)',
      ref: RRA_DOC,
    });
  }

  // --- rule: export compliance key -----------------------------------------
  if (ios) {
    const mainPlists = plists.filter((p) => !('NSExtension' in p.dict) && p.dict.CFBundlePackageType !== 'BNDL');
    const set = mainPlists.some((p) => 'ITSAppUsesNonExemptEncryption' in p.dict)
      || (expo && expo.ios && expo.ios.config && 'usesNonExemptEncryption' in expo.ios.config);
    if (!set && (mainPlists.length || isExpo)) {
      add({
        id: 'export-compliance-key-missing', severity: 'info', file: (mainPlists[0] || { file: 'app.json' }).file,
        what: isExpo && !mainPlists.some((p) => !p.expo) ? 'expo.ios.config.usesNonExemptEncryption is not set.' : 'ITSAppUsesNonExemptEncryption is not set.',
        why: 'Without it every upload waits in App Store Connect for the encryption export question to be answered by hand before it can be tested or submitted.',
        fix: 'Set it to false only if the app uses no encryption or only exempt encryption (HTTPS, standard OS crypto). That is a legal answer, so decide it; do not guess.',
        guideline: 'Apple ITSAppUsesNonExemptEncryption docs',
        ref: ENC_DOC,
      });
    }
  }

  // --- rule: Google Play target API level ----------------------------------
  const targets = [];
  for (const f of [...gradleFiles, ...files.filter((x) => basename(x) === 'AndroidManifest.xml')]) {
    const t = readText(root, f) || '';
    for (const m of t.matchAll(/\btargetSdk(?:Version)?\b\s*(?:=|\s)\s*(?:["']?)(\d{1,3})\b/g)) targets.push({ file: f, value: Number(m[1]) });
    for (const m of t.matchAll(/android:targetSdkVersion\s*=\s*"(\d{1,3})"/g)) targets.push({ file: f, value: Number(m[1]) });
  }
  for (const p of expoPlugins) {
    const v = p.name === 'expo-build-properties' && p.options && p.options.android ? p.options.android.targetSdkVersion : undefined;
    if (Number.isInteger(v)) targets.push({ file: 'app.json', value: v });
  }
  for (const t of targets) {
    if (t.value >= PLAY_TARGET_API.minimum) continue;
    add({
      id: 'android-target-api', severity: 'blocker', file: t.file,
      what: `targetSdk is ${t.value}; Google Play requires ${PLAY_TARGET_API.minimum} for new apps and updates.${t.value < PLAY_TARGET_API.existingAppsMinimum ? ` Below ${PLAY_TARGET_API.existingAppsMinimum}, an already-published version is also hidden from new users on newer Android versions.` : ''}`,
      why: `Play Console refuses uploads that target below API ${PLAY_TARGET_API.minimum} (phones and tablets; read ${PLAY_TARGET_API.verifiedOn}).`,
      fix: `Raise targetSdk to ${PLAY_TARGET_API.minimum} (and compileSdk with it), then test the behaviour changes for that Android version.`,
      guideline: 'Google Play target API level requirement',
      ref: PLAY_TARGET_API.source,
    });
  }

  // --- reminder: App Store Connect age-rating questions --------------------
  if (ios && now < new Date(`${ASC_AGE_RATING.due}T00:00:00Z`)) {
    add({
      id: 'asc-age-rating-questions', severity: 'info', file: '(App Store Connect)',
      what: 'Apple added new age-rating questions (including Shared Location and Dating and Relationships).',
      why: `All apps must have these declarations completed by ${ASC_AGE_RATING.due}; they are also asked on every update.`,
      fix: 'Answer them in App Store Connect under App Information > Age Rating. Not a code change.',
      guideline: 'App Store Connect age rating',
      ref: ASC_AGE_RATING.source,
    });
  }

  if (truncated) notes.push(`Stopped after ${MAX_ENTRIES} files; point the check at the app folder for a complete result.`);
  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const count = (s) => findings.filter((f) => f.severity === s).length;
  return {
    tool: 'mavenhandle-app-store-precheck',
    version: VERSION,
    root,
    projectTypes: types,
    platforms: [ios && 'ios', android && 'android'].filter(Boolean),
    webWrapper,
    summary: { blockers: count('blocker'), warnings: count('warning'), info: count('info'), filesScanned: files.length },
    findings,
    notes,
    more: MORE_URL,
  };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------
export function formatReport(r, { color = false } = {}) {
  const c = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const label = { blocker: c('1;31', 'BLOCKER'), warning: c('1;33', 'WARNING'), info: c('1;36', 'INFO   ') };
  const lines = [];
  lines.push(c('1', 'App Store / Google Play pre-check') + `  ${r.root}`);
  lines.push(`Detected: ${r.projectTypes.join(', ') || 'no mobile project found'}${r.platforms.length ? ` (${r.platforms.join(', ')})` : ''}`);
  lines.push('');
  if (!r.findings.length) lines.push('No problems found by these checks.');
  for (const f of r.findings) {
    lines.push(`${label[f.severity]}  ${f.id}  ${c('2', f.file)}`);
    lines.push(`  What: ${f.what}`);
    lines.push(`  Why:  ${f.why} [${f.guideline}]`);
    lines.push(`  Fix:  ${f.fix}`);
    lines.push('');
  }
  for (const n of r.notes) lines.push(`Note: ${n}`);
  const s = r.summary;
  lines.push(`${s.blockers} blocker${s.blockers === 1 ? '' : 's'}, ${s.warnings} warning${s.warnings === 1 ? '' : 's'}, ${s.info} info. Ran locally on ${s.filesScanned} files; nothing was uploaded.`);
  lines.push(FOOTER);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Minimal stdio MCP server (JSON-RPC 2.0, one JSON message per line)
// ---------------------------------------------------------------------------
const TOOL = {
  name: 'precheck_app',
  title: 'App Store pre-check',
  description: 'Check a local mobile app project (Xcode, Capacitor, Cordova, Expo/React Native, Flutter, Android) for common App Store and Google Play rejection causes. Reads files only, runs locally, needs no account.',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Absolute path to the app project folder.' } },
    required: ['path'],
    additionalProperties: false,
  },
  annotations: { title: 'App Store pre-check', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

export function handleMcpMessage(msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return msg && msg.id !== undefined ? { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32600, message: 'Invalid Request' } } : null;
  }
  const isRequest = msg.id !== undefined && msg.id !== null;
  const reply = (result) => (isRequest ? { jsonrpc: '2.0', id: msg.id, result } : null);
  const fail = (code, message) => (isRequest ? { jsonrpc: '2.0', id: msg.id, error: { code, message } } : null);
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'mavenhandle-precheck', title: 'App Store pre-check', version: VERSION },
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: [TOOL] });
    case 'tools/call': {
      const p = msg.params || {};
      if (p.name !== TOOL.name) return fail(-32602, `Unknown tool: ${p.name}`);
      const path = p.arguments && p.arguments.path;
      if (typeof path !== 'string' || !path.trim()) return reply({ content: [{ type: 'text', text: 'path is required: the absolute path to the app project folder.' }], isError: true });
      try {
        const r = runPrecheck(path);
        return reply({ content: [{ type: 'text', text: formatReport(r) }], structuredContent: r, isError: false });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: String(e && e.message || e) }], isError: true });
      }
    }
    default:
      if (msg.method.startsWith('notifications/')) return null;
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

function serveMcp() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); continue; }
      const out = handleMcpMessage(msg);
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const USAGE = `Usage: node precheck.mjs [projectDir] [--json]
       node precheck.mjs --mcp      (stdio MCP server, tool: precheck_app)

Checks a mobile app project for common App Store and Google Play rejection
causes. Local and read-only: no account, no network, project code is never run.
Exit code: 0 no blockers, 1 blockers found, 2 usage error.`;

function main(argv) {
  if (argv.includes('--mcp')) return serveMcp();
  if (argv.includes('--help') || argv.includes('-h')) { console.log(USAGE); return; }
  if (argv.includes('--version')) { console.log(VERSION); return; }
  const unknown = argv.filter((a) => a.startsWith('-') && a !== '--json');
  const dirs = argv.filter((a) => !a.startsWith('-'));
  if (unknown.length || dirs.length > 1) { console.error(USAGE); process.exitCode = 2; return; }
  let r;
  try { r = runPrecheck(dirs[0] || '.'); } catch (e) { console.error(e.message); process.exitCode = 2; return; }
  if (argv.includes('--json')) console.log(JSON.stringify(r, null, 2));
  else console.log(formatReport(r, { color: process.stdout.isTTY && !process.env.NO_COLOR }));
  process.exitCode = r.summary.blockers > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));

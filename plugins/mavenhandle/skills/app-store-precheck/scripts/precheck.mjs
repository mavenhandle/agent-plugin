#!/usr/bin/env node
// App Store / Google Play rejection pre-check. MIT licensed, part of
// https://github.com/mavenhandle/agent-plugin
//
// Zero dependencies, Node 18+. Reads files only: it never runs project code,
// never installs anything and never uses the network.
//
//   node precheck.mjs [projectDir] [--json|--markdown] [--fail-on blocker|warning|never]
//                                             one-shot report (exit 1 if blockers)
//   node precheck.mjs --mcp                   stdio MCP server, tool `precheck_app`

import { readdirSync, readFileSync, statSync, lstatSync, realpathSync } from 'node:fs';
import { join, relative, resolve, basename, extname, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

export const VERSION = '1.6.0';
export const MORE_URL = 'https://mavenhandle.com';
// What these local file checks do not look at; said once, in the closing line.
export const NOT_COVERED = Object.freeze([
  'App Store privacy labels and the Play Data safety form',
  'store listing and metadata',
  'deeper code paths and third-party SDK behaviour',
]);
const UTM_MEDIUMS = new Set(['cli', 'mcp', 'skill', 'action']);

/** Where the run came from, for the link's utm_medium. */
export function utmMedium({ mode = 'cli', env = {}, scriptPath = '' } = {}) {
  if (mode === 'mcp') return 'mcp';
  const forced = String(env.PRECHECK_UTM_MEDIUM || '').toLowerCase();
  if (UTM_MEDIUMS.has(forced)) return forced;
  // Run by a coding agent from an installed skill directory.
  const agent = env.CLAUDECODE || Object.keys(env).some((k) => k.startsWith('CODEX_'));
  if (agent && /[\\/]skills[\\/]app-store-precheck[\\/]/.test(scriptPath) && !/[\\/]node_modules[\\/]/.test(scriptPath)) return 'skill';
  return 'cli';
}

export function moreInfo(medium = 'cli') {
  const m = UTM_MEDIUMS.has(medium) ? medium : 'cli';
  return {
    url: `${MORE_URL}/?utm_source=precheck&utm_medium=${m}`,
    notCovered: [...NOT_COVERED],
  };
}

export function closingLine(medium) {
  const more = moreInfo(medium);
  return `Not checked here: ${NOT_COVERED.join('; ')}. MavenHandle's full scan goes further: ${more.url}`;
}

// Public mavenhandle.com pages on a finding's topic (each checked to return
// 200 with real content on 2026-12-02). Add one only after checking it.
const LEARN_MORE = {
  'remote-content-loader': 'https://mavenhandle.com/blog/apple-2-5-19-ai-builder-wrapper-rejections',
  'ats-arbitrary-loads': 'https://mavenhandle.com/app-compliance/insecure-network-transport',
  'unused-usage-description': 'https://mavenhandle.com/app-compliance/ios-usage-description-strings',
  'missing-usage-description': 'https://mavenhandle.com/app-compliance/ios-usage-description-strings',
  'default-usage-description': 'https://mavenhandle.com/app-permission-clearance/camera-permission-usage-description-rejection',
  'privacy-manifest-missing': 'https://mavenhandle.com/app-compliance/ios-privacy-manifest-compliance',
  'privacy-manifest-undeclared-api': 'https://mavenhandle.com/app-permission-clearance/required-reason-api-privacy-manifest',
  'privacy-manifest-expo': 'https://mavenhandle.com/app-compliance/ios-privacy-manifest-compliance',
  'export-compliance-key-missing': 'https://mavenhandle.com/launch-readiness-audit/app-store-connect-export-compliance-audit',
  'android-target-api': 'https://mavenhandle.com/app-compliance/google-play-target-api-level',
  'asc-age-rating-questions': 'https://mavenhandle.com/app-publishing/app-store-age-rating-shared-location-dating',
};
const learnMoreUrl = (id, medium) => (LEARN_MORE[id] ? `${LEARN_MORE[id]}?utm_source=precheck&utm_medium=${medium}&utm_content=${id}` : undefined);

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

/** Major Expo SDK from a package.json range such as "~51.0.28", or null. */
export function expoSdkMajor(range) {
  const m = typeof range === 'string' ? /(\d+)\.\d+/.exec(range) || /^\D*(\d+)\D*$/.exec(range) : null;
  return m ? Number(m[1]) : null;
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

// Purpose strings a dependency needs. Only keys its own docs say are required
// (Expo: the key its config plugin writes; Capacitor/Flutter: the plugin README).
// Apple's key reference: "This key is required if your app uses APIs that
// access ..." Without it App Store Connect reports ITMS-90683 (Missing Purpose
// String) and the app fails or crashes when it asks for access.
const keyDoc = (k) => `https://developer.apple.com/documentation/bundleresources/information-property-list/${k.toLowerCase()}`;
const PURPOSE_DEPS = [
  // Expo modules (keys from each module's config plugin, read 2026-12-02).
  { dep: 'expo-camera', keys: ['NSCameraUsageDescription'], kind: 'expo' },
  { dep: 'expo-image-picker', keys: ['NSPhotoLibraryUsageDescription', 'NSCameraUsageDescription'], kind: 'expo' },
  { dep: 'expo-location', keys: ['NSLocationWhenInUseUsageDescription'], kind: 'expo' },
  { dep: 'expo-av', keys: ['NSMicrophoneUsageDescription'], kind: 'expo' },
  { dep: 'expo-audio', keys: ['NSMicrophoneUsageDescription'], kind: 'expo' },
  { dep: 'expo-contacts', keys: ['NSContactsUsageDescription'], kind: 'expo' },
  { dep: 'expo-media-library', keys: ['NSPhotoLibraryUsageDescription'], kind: 'expo' },
  { dep: 'expo-calendar', keys: ['NSCalendarsUsageDescription'], kind: 'expo' },
  { dep: 'expo-tracking-transparency', keys: ['NSUserTrackingUsageDescription'], kind: 'expo' },
  { dep: 'react-native-vision-camera', keys: ['NSCameraUsageDescription'], kind: 'expo' },
  // Capacitor plugin docs (capacitorjs.com/docs/apis/camera, /geolocation).
  { dep: '@capacitor/camera', keys: ['NSCameraUsageDescription', 'NSPhotoLibraryUsageDescription', 'NSPhotoLibraryAddUsageDescription'], kind: 'capacitor' },
  { dep: '@capacitor/geolocation', keys: ['NSLocationWhenInUseUsageDescription', 'NSLocationAlwaysAndWhenInUseUsageDescription'], kind: 'capacitor' },
  // Flutter plugin READMEs on pub.dev (microphone only when recording, so not required here).
  { dep: 'image_picker', keys: ['NSPhotoLibraryUsageDescription', 'NSCameraUsageDescription'], kind: 'flutter' },
  { dep: 'camera', keys: ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription'], kind: 'flutter' },
  { dep: 'geolocator', keys: ['NSLocationWhenInUseUsageDescription'], kind: 'flutter' },
];

// Expo config plugins: the option that sets each key, the default text the
// plugin writes when neither the option nor ios.infoPlist sets it, and whether
// prebuild applies the plugin without it being listed in app.json `plugins`
// (@expo/prebuild-config legacyExpoPlugins / versioned plugins, applied when
// the package is installed). `false` as an option value removes the key.
const EXPO_PLUGINS = {
  'expo-camera': { auto: true, opts: { NSCameraUsageDescription: 'cameraPermission', NSMicrophoneUsageDescription: 'microphonePermission' }, defaults: { NSCameraUsageDescription: 'Allow $(PRODUCT_NAME) to access your camera', NSMicrophoneUsageDescription: 'Allow $(PRODUCT_NAME) to access your microphone' } },
  'expo-image-picker': { auto: true, opts: { NSPhotoLibraryUsageDescription: 'photosPermission', NSCameraUsageDescription: 'cameraPermission', NSMicrophoneUsageDescription: 'microphonePermission' }, defaults: { NSPhotoLibraryUsageDescription: 'Allow $(PRODUCT_NAME) to access your photos', NSCameraUsageDescription: 'Allow $(PRODUCT_NAME) to access your camera', NSMicrophoneUsageDescription: 'Allow $(PRODUCT_NAME) to access your microphone' } },
  'expo-location': { auto: true, opts: { NSLocationWhenInUseUsageDescription: 'locationWhenInUsePermission' }, defaults: { NSLocationWhenInUseUsageDescription: 'Allow $(PRODUCT_NAME) to access your location' } },
  'expo-av': { auto: true, opts: { NSMicrophoneUsageDescription: 'microphonePermission' }, defaults: { NSMicrophoneUsageDescription: 'Allow $(PRODUCT_NAME) to access your microphone' } },
  'expo-audio': { auto: false, opts: { NSMicrophoneUsageDescription: 'microphonePermission' }, defaults: { NSMicrophoneUsageDescription: 'Allow $(PRODUCT_NAME) to access your microphone' } },
  'expo-contacts': { auto: true, opts: { NSContactsUsageDescription: 'contactsPermission' }, defaults: { NSContactsUsageDescription: 'Allow $(PRODUCT_NAME) to access your contacts' } },
  'expo-media-library': { auto: true, opts: { NSPhotoLibraryUsageDescription: 'photosPermission' }, defaults: { NSPhotoLibraryUsageDescription: 'Allow $(PRODUCT_NAME) to access your photos' } },
  'expo-calendar': { auto: true, opts: { NSCalendarsUsageDescription: 'calendarPermission' }, defaults: { NSCalendarsUsageDescription: 'Allow $(PRODUCT_NAME) to access your calendars' } },
  'expo-tracking-transparency': { auto: false, opts: { NSUserTrackingUsageDescription: 'userTrackingPermission' }, defaults: { NSUserTrackingUsageDescription: 'Allow this app to collect app-related data that can be used for tracking you or your device.' } },
  'react-native-vision-camera': { auto: false, opts: { NSCameraUsageDescription: 'cameraPermissionText' }, defaults: { NSCameraUsageDescription: 'Allow $(PRODUCT_NAME) to access your camera' } },
};
const EXPO_PERMISSIONS_DOC = 'https://docs.expo.dev/guides/permissions/';

// The app's own Swift / Objective-C asking for access.
const NATIVE_PURPOSE_EVIDENCE = {
  NSCameraUsageDescription: /AVCaptureDevice\s*\.\s*(?:requestAccess|authorizationStatus)\s*\(\s*for:\s*\.video\b|requestAccessForMediaType:\s*AVMediaTypeVideo\b/,
  NSMicrophoneUsageDescription: /\brequestRecordPermission\b|AVCaptureDevice\s*\.\s*requestAccess\s*\(\s*for:\s*\.audio\b|requestAccessForMediaType:\s*AVMediaTypeAudio\b/,
  NSLocationWhenInUseUsageDescription: /\brequestWhenInUseAuthorization\b/,
  NSLocationAlwaysAndWhenInUseUsageDescription: /\brequestAlwaysAuthorization\b/,
  NSContactsUsageDescription: /\bCNContactStore\b/,
  NSPhotoLibraryUsageDescription: /PHPhotoLibrary\s*\.\s*requestAuthorization\b|\[PHPhotoLibrary\s+requestAuthorization/,
  NSUserTrackingUsageDescription: /ATTrackingManager\s*\.\s*requestTrackingAuthorization\b|\[ATTrackingManager\s+requestTrackingAuthorization/,
  NSBluetoothAlwaysUsageDescription: /\bCBCentralManager\s*\(|\[\[CBCentralManager\s+alloc\]|\bCBPeripheralManager\s*\(/,
};

// Libraries that use a required-reason API, from the PrivacyInfo.xcprivacy
// each one ships (read from the published package, 2026-12-02).
const RRA_DEPS = {
  '@react-native-async-storage/async-storage': ['NSPrivacyAccessedAPICategoryFileTimestamp'],
  'expo-file-system': ['NSPrivacyAccessedAPICategoryFileTimestamp', 'NSPrivacyAccessedAPICategoryDiskSpace'],
  'expo-media-library': ['NSPrivacyAccessedAPICategoryFileTimestamp'],
};
const EXPO_PRIVACY_DOC = 'https://docs.expo.dev/guides/apple-privacy/';

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------
const SEVERITY_ORDER = { blocker: 0, warning: 1, info: 2 };

export function runPrecheck(dir, { now = new Date(), medium = 'cli' } = {}) {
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
  const hasNativeIos = xcodeprojs.length > 0;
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

  // --- rule: purpose strings a dependency or the app's own code needs ------
  // Declared = a non-empty string in any Info.plist, pbxproj INFOPLIST_KEY_,
  // expo.ios.infoPlist, or an Expo config plugin's option for that key.
  const declaredKeys = new Set();
  for (const p of plists) for (const [k, v] of Object.entries(p.dict)) if (typeof v === 'string' && v.trim()) declaredKeys.add(k);
  const pluginOpt = (dep, key) => {
    const meta = EXPO_PLUGINS[dep];
    const entry = expoPlugins.find((x) => x.name === dep);
    if (!meta || !entry || !entry.options || typeof entry.options !== 'object') return undefined;
    return entry.options[meta.opts[key]];
  };
  for (const [dep, meta] of Object.entries(EXPO_PLUGINS)) {
    for (const key of Object.keys(meta.opts)) {
      const v = pluginOpt(dep, key);
      if (typeof v === 'string' && v.trim()) declaredKeys.add(key);
    }
  }
  // Which file iOS really reads: a committed native project wins over app.json.
  const managedExpo = isExpo && !hasNativeIos;
  const nativePlistSource = plists.some((p) => !p.expo);
  const dynamicExpoConfig = has('app.config.js') || has('app.config.ts');
  const needed = new Map(); // key -> [{ dep } | { file }]
  const need = (key, why) => { if (!needed.has(key)) needed.set(key, []); needed.get(key).push(why); };
  for (const r of PURPOSE_DEPS) {
    if (!depNames.has(r.dep)) continue;
    if (r.kind === 'capacitor' && !isCapacitor) continue;
    if (r.kind === 'flutter' && !isFlutter) continue;
    if (r.kind === 'expo' && !(isExpo || isReactNative)) continue;
    for (const key of r.keys) need(key, { dep: r.dep, kind: r.kind });
  }
  if (hasNativeIos) {
    for (const [key, re] of Object.entries(NATIVE_PURPOSE_EVIDENCE)) {
      const hit = sourceMatches(re, true);
      if (hit) need(key, { file: hit.file });
    }
  }
  const defaultsByDep = new Map(); // dep -> [{ key, text }]
  for (const [key, sources] of needed) {
    if (declaredKeys.has(key)) continue;
    const deps = sources.filter((x) => x.dep);
    if (managedExpo) {
      // Expo writes Info.plist at prebuild; a config plugin may fill the gap.
      if (deps.some((x) => pluginOpt(x.dep, key) === false)) continue; // removed on purpose
      const filler = deps.find((x) => EXPO_PLUGINS[x.dep] && (EXPO_PLUGINS[x.dep].auto || expoPlugins.some((e) => e.name === x.dep)));
      if (filler) {
        if (!defaultsByDep.has(filler.dep)) defaultsByDep.set(filler.dep, []);
        defaultsByDep.get(filler.dep).push({ key, text: EXPO_PLUGINS[filler.dep].defaults[key] });
        continue;
      }
    } else if (!nativePlistSource) {
      continue; // no iOS project to read yet (for example before `npx cap add ios`)
    }
    const by = sources.map((x) => x.dep || x.file);
    const unsure = managedExpo && dynamicExpoConfig;
    const optHint = deps.map((x) => EXPO_PLUGINS[x.dep] && EXPO_PLUGINS[x.dep].opts[key] ? `["${x.dep}", { "${EXPO_PLUGINS[x.dep].opts[key]}": "..." }]` : null).find(Boolean);
    add({
      id: 'missing-usage-description', severity: unsure ? 'warning' : 'blocker',
      file: managedExpo ? 'app.json' : (plists.find((p) => !p.expo && !p.buildSettings) || plists.find((p) => !p.expo) || { file: 'Info.plist' }).file,
      what: `${by.join(', ')} ${by.length === 1 ? 'needs' : 'need'} ${key}, but no ${managedExpo ? 'app.json setting (ios.infoPlist or a config plugin option)' : 'Info.plist'} declares it.${unsure ? ' (app.config.js/ts was not read and may set it.)' : ''}`,
      why: `Apple: "This key is required if your app uses APIs that access" the protected resource. App Store Connect reports ITMS-90683 (Missing Purpose String in Info.plist) for the build, and the app fails or crashes when it asks for access.`,
      fix: managedExpo
        ? `Add it in app.json: ${optHint ? `the plugin entry ${optHint} or ` : ''}expo.ios.infoPlist.${key}, with a sentence saying what the app does with it. Then rebuild.`
        : `Add <key>${key}</key> with a string that says what the app does with it to the app target's Info.plist${isCapacitor ? ' (ios/App/App/Info.plist), then `npx cap sync`' : isFlutter ? ' (ios/Runner/Info.plist)' : ''}.`,
      guideline: 'Apple ITMS-90683; Info.plist key reference',
      ref: keyDoc(key),
    });
  }
  for (const [dep, items] of defaultsByDep) {
    const meta = EXPO_PLUGINS[dep];
    const keys = items.map((i) => i.key);
    const extraMic = dep === 'expo-camera' && !declaredKeys.has('NSMicrophoneUsageDescription') && pluginOpt(dep, 'NSMicrophoneUsageDescription') !== false && !keys.includes('NSMicrophoneUsageDescription');
    const opts = keys.map((k) => `"${meta.opts[k]}": "<what the app does with it>"`).join(', ');
    add({
      id: 'default-usage-description', severity: 'warning', file: 'app.json',
      what: `${dep} is installed and app.json does not set ${keys.join(', ')}, so at prebuild its config plugin${meta.auto ? ' (applied automatically)' : ''} writes the generic default: ${items.map((i) => `"${i.text}"`).join('; ')}.`,
      why: 'The upload is accepted, but Apple asks that purpose strings "clearly and completely describe your use of the data" (5.1.1(ii)), and Expo\'s docs say the default messages "will most likely need to be tailored" for the app to be accepted.',
      fix: `In app.json plugins: ["${dep}", { ${opts} }].${extraMic ? ' expo-camera also writes a default microphone string; if the app never records video with sound, add "microphonePermission": false.' : ''}`,
      guideline: 'Apple 5.1.1(ii); Expo permissions',
      ref: EXPO_PERMISSIONS_DOC,
    });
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
    const libs = Object.entries(RRA_DEPS).filter(([d]) => depNames.has(d));
    const cats = [...new Set(libs.flatMap(([, c]) => c))];
    const sdk = expoSdkMajor(rootDeps.expo);
    // SDK 51+ templates turn on React Native's privacy manifest aggregation
    // (Podfile :privacy_file_aggregation_enabled, unless
    // apple.privacyManifestAggregationEnabled is "false"), which copies
    // library declarations into the app's manifest at pod install.
    const aggregated = sdk != null && sdk >= 51;
    const libText = libs.map(([d, c]) => `${d} (${c.map(shortCategory).join(', ')})`).join(', ');
    add({
      id: 'privacy-manifest-expo', severity: libs.length && !aggregated ? 'warning' : 'info', file: 'app.json',
      what: libs.length
        ? `expo.ios.privacyManifests is not set, and these dependencies use required-reason APIs: ${libText}.`
        : 'expo.ios.privacyManifests is not set.',
      why: libs.length
        ? (aggregated
          ? `Expo SDK ${sdk} generates the iOS project with React Native's privacy manifest aggregation on, which copies these libraries' declarations into the app's PrivacyInfo.xcprivacy at pod install. Expo's docs still warn that Apple does not correctly parse every manifest shipped by static CocoaPods dependencies.`
          : `${sdk != null ? `Expo SDK ${sdk}` : 'This Expo SDK'} does not aggregate library privacy manifests into the app's, and Expo's docs say Apple does not correctly parse every manifest shipped by static CocoaPods dependencies, so App Store Connect can report the categories as undeclared (ITMS-91053).`)
        : 'Expo writes PrivacyInfo.xcprivacy at prebuild. If your own native code or a library without its own manifest uses a required-reason API, App Store Connect refuses the upload.',
      fix: libs.length
        ? `${aggregated ? 'If App Store Connect emails a missing API declaration (ITMS-91053), add' : 'Add'} ${cats.join(', ')} with the reason codes from each library's PrivacyInfo.xcprivacy under expo.ios.privacyManifests.NSPrivacyAccessedAPITypes.`
        : 'If App Store Connect reports a missing API declaration (ITMS-91053), add the category under expo.ios.privacyManifests.NSPrivacyAccessedAPITypes.',
      guideline: 'Apple privacy manifest (required reason API)',
      ref: libs.length ? EXPO_PRIVACY_DOC : RRA_DOC,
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
  for (const f of findings) { const u = learnMoreUrl(f.id, medium); if (u) f.learn_more = u; }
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
    more: moreInfo(medium),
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
    if (f.learn_more) lines.push(`  More: ${f.learn_more}`);
    lines.push('');
  }
  for (const n of r.notes) lines.push(`Note: ${n}`);
  const s = r.summary;
  lines.push(`${s.blockers} blocker${s.blockers === 1 ? '' : 's'}, ${s.warnings} warning${s.warnings === 1 ? '' : 's'}, ${s.info} info. Ran locally on ${s.filesScanned} files; nothing was uploaded.`);
  lines.push(closingLine(r.more && r.more.url ? new URL(r.more.url).searchParams.get('utm_medium') : 'cli'));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Minimal stdio MCP server (JSON-RPC 2.0, one JSON message per line)
// ---------------------------------------------------------------------------
const TOOL = {
  name: 'precheck_app',
  title: 'App Store pre-check',
  description: 'Check a local mobile app project (Xcode, Capacitor, Cordova, Expo/React Native, Flutter, Android) for common App Store and Google Play rejection causes: missing or default Info.plist purpose strings (ITMS-90683), privacy manifest gaps, remote website loaders (2.5.19), open ATS, Play target API level. Reads files only, runs locally, needs no account.',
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
        const r = runPrecheck(path, { medium: 'mcp' });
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
const USAGE = `Usage: node precheck.mjs [projectDir] [--json | --markdown] [--fail-on blocker|warning|never]
       node precheck.mjs --mcp      (stdio MCP server, tool: precheck_app)

Checks a mobile app project for common App Store and Google Play rejection
causes. Local and read-only: no account, no network, project code is never run.
--markdown prints a Markdown report (for a CI job summary).
Exit code: 0 nothing at or above --fail-on (default: blocker), 1 found,
2 usage error.`;

export const FAIL_ON = Object.freeze(['blocker', 'warning', 'never']);

/** Exit code for a result: 1 if any finding is at or above `failOn`. */
export function exitCodeFor(r, failOn = 'blocker') {
  if (failOn === 'never') return 0;
  if (failOn === 'warning') return r.summary.blockers + r.summary.warnings > 0 ? 1 : 0;
  return r.summary.blockers > 0 ? 1 : 0;
}

export function parseArgs(argv) {
  const out = { json: false, markdown: false, failOn: 'blocker', dirs: [], error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--markdown') out.markdown = true;
    else if (a === '--fail-on' || a.startsWith('--fail-on=')) {
      const v = a === '--fail-on' ? argv[++i] : a.slice('--fail-on='.length);
      if (!FAIL_ON.includes(v)) out.error = `--fail-on must be one of ${FAIL_ON.join(', ')}`;
      else out.failOn = v;
    } else if (a.startsWith('-')) out.error = `Unknown option ${a}`;
    else out.dirs.push(a);
  }
  if (out.json && out.markdown) out.error = 'Use --json or --markdown, not both';
  if (out.dirs.length > 1) out.error = 'Give one project folder';
  return out;
}

const mdCell = (s) => String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function formatMarkdown(r) {
  const s = r.summary;
  const icon = { blocker: 'Blocker', warning: 'Warning', info: 'Info' };
  const lines = [];
  lines.push('## App Store / Google Play pre-check');
  lines.push('');
  lines.push(`Detected: ${r.projectTypes.join(', ') || 'no mobile project found'}${r.platforms.length ? ` (${r.platforms.join(', ')})` : ''}. **${s.blockers} blocker${s.blockers === 1 ? '' : 's'}, ${s.warnings} warning${s.warnings === 1 ? '' : 's'}, ${s.info} info.**`);
  lines.push('');
  if (!r.findings.length) lines.push('No problems found by these checks.');
  else {
    lines.push('| Severity | Check | File | What |');
    lines.push('|---|---|---|---|');
    for (const f of r.findings) lines.push(`| ${icon[f.severity]} | \`${f.id}\` | \`${mdCell(f.file)}\` | ${mdCell(f.what)} |`);
    lines.push('');
    for (const f of r.findings.filter((x) => x.severity !== 'info')) {
      lines.push(`<details><summary>${icon[f.severity]}: <code>${f.id}</code> in <code>${mdCell(f.file)}</code></summary>`);
      lines.push('');
      lines.push(`**Why:** ${f.why} [${f.guideline}]`);
      lines.push('');
      lines.push(`**Fix:** ${f.fix}`);
      if (f.learn_more) { lines.push(''); lines.push(`More: ${f.learn_more}`); }
      lines.push('');
      lines.push('</details>');
    }
  }
  for (const n of r.notes) { lines.push(''); lines.push(`Note: ${n}`); }
  lines.push('');
  lines.push(`Ran locally on ${s.filesScanned} files; nothing was uploaded. ${closingLine(new URL(r.more.url).searchParams.get('utm_medium'))}`);
  return lines.join('\n');
}

function main(argv) {
  if (argv.includes('--mcp')) return serveMcp();
  if (argv.includes('--help') || argv.includes('-h')) { console.log(USAGE); return; }
  if (argv.includes('--version')) { console.log(VERSION); return; }
  const args = parseArgs(argv);
  if (args.error) { console.error(`${args.error}\n\n${USAGE}`); process.exitCode = 2; return; }
  let r;
  const medium = utmMedium({ mode: 'cli', env: process.env, scriptPath: process.argv[1] || '' });
  try { r = runPrecheck(args.dirs[0] || '.', { medium }); } catch (e) { console.error(e.message); process.exitCode = 2; return; }
  if (args.json) console.log(JSON.stringify(r, null, 2));
  else if (args.markdown) console.log(formatMarkdown(r));
  else console.log(formatReport(r, { color: process.stdout.isTTY && !process.env.NO_COLOR }));
  process.exitCode = exitCodeFor(r, args.failOn);
}

// Run as a script, also through a symlink such as npm's node_modules/.bin entry.
const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return import.meta.url === pathToFileURL(resolve(process.argv[1])).href; }
})();
if (isMain) main(process.argv.slice(2));

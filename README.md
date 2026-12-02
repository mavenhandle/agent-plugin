# App Store pre-check: catch App Store and Google Play rejections before you submit

A free, open-source **pre-submission check** for mobile apps. It reads an **Expo**,
**React Native**, **Capacitor**, **Cordova**, **Flutter**, native iOS (Xcode) or Android
project and reports common **App Store rejection** and **Google Play** upload causes:
missing purpose strings (**ITMS-90683**), a missing or incomplete **privacy manifest**
(required reason API, ITMS-91053), webview wrappers that load a remote website
(**guideline 2.5.19** and 4.2), open App Transport Security, social login without Sign
in with Apple (**4.8**), card payments without in-app purchase (**3.1.1**), Android
components missing `android:exported`, Play restricted permissions, committed signing
keys, the Play target API level and more. It works on a single app or a monorepo. One zero-dependency Node script: no account, no API key, nothing uploaded.
Use it from the command line, as a coding-agent skill or MCP server, or in CI.

## Quickstart

Node 18 or newer:

```
npx github:mavenhandle/agent-plugin path/to/your-app
```

or download the single script and run it:

```
curl -fsSLO https://raw.githubusercontent.com/mavenhandle/agent-plugin/main/plugins/mavenhandle/skills/app-store-precheck/scripts/precheck.mjs
node precheck.mjs path/to/your-app            # --json or --markdown for other formats
```

Point it at the folder that holds the app (the one with `app.json`, `capacitor.config.*`,
`pubspec.yaml`, `ios/`, `android/` or the `.xcodeproj`), or at the root of a monorepo.
Exit code 1 means blockers (`--fail-on warning` or `--fail-on never` changes that); 2
means a bad path or option.

### Monorepos

Run it at the repository root and it finds every mobile app under it (for example
`apps/mobile`, `packages/app`, `mobile/`) by its `app.json`, `capacitor.config.*`,
`pubspec.yaml`, `config.xml`, `.xcodeproj` or `android/` project, checks each one on its
own, prints a one-line summary per app and labels each finding with its path:

```
App Store / Google Play pre-check  ./my-monorepo
Found 1 app:
  apps/mobile  React Native (ios, android): 1 blocker, 4 warnings, 0 info

== apps/mobile ==

BLOCKER  android-exported-missing  apps/mobile/android/app/src/main/AndroidManifest.xml:19
...
```

Server workspaces, tests (`test`, `__tests__`, `*.test.*`, `*.spec.*`), `e2e`,
`fixtures`, `mocks`, `seed`, `stories`, `benchmark` and `example` folders are never
checked and never count as evidence that the app uses something.

## What it checks

| Check | Severity | Based on |
|---|---|---|
| `missing-usage-description`: a dependency (expo-camera, expo-image-picker, expo-location, expo-av, expo-audio, expo-contacts, react-native-vision-camera, @capacitor/camera, @capacitor/geolocation, Flutter image_picker, camera, geolocator), a biometrics library (expo-local-authentication, react-native-biometrics, react-native-touch-id, capacitor-native-biometric, @aparajita/capacitor-biometric-auth, Flutter local_auth), a tracking-permission library or your own Swift/Objective-C needs an Info.plist purpose string that is not declared | blocker | Apple Info.plist key reference, ITMS-90683 |
| `default-usage-description`: an Expo config plugin will write its generic "Allow $(PRODUCT_NAME) to access your camera" text | warning | Apple 5.1.1(ii), Expo permissions guide |
| `unused-usage-description`: a purpose string with no matching library or API (heuristic; react-native-keychain and expo-secure-store count for Face ID) | warning | Apple 5.1.1(iii), 2.5.19 |
| `remote-content-loader`: Capacitor `server.url` or Cordova `<content src>` loads a website | blocker | Apple 2.5.19, 4.2 |
| `ats-arbitrary-loads`: `NSAllowsArbitraryLoads` is on | blocker next to a remote loader, else warning | Apple ATS docs |
| `privacy-manifest-missing` / `-undeclared-api`: your native code uses a required-reason API without a `PrivacyInfo.xcprivacy` entry | blocker | Apple required reason API |
| `privacy-manifest-expo`: managed Expo app, a dependency uses a required-reason API, no `ios.privacyManifests` | warning before SDK 51, else info | Apple, Expo privacy guide |
| `android-exported-missing`: an activity, service or receiver in `src/main/AndroidManifest.xml` has an `<intent-filter>` and no `android:exported` | blocker (warning while targetSdk < 31) | [Android 12 behavior changes](https://developer.android.com/about/versions/12/behavior-changes-12#exported) |
| `android-target-api`: `targetSdk` below what Google Play requires (36) | blocker | Google Play target API level |
| `play-restricted-permission`: the app manifest or Expo `android.permissions` asks for SMS / Call Log, `MANAGE_EXTERNAL_STORAGE`, `QUERY_ALL_PACKAGES`, `REQUEST_INSTALL_PACKAGES`, `ACCESS_BACKGROUND_LOCATION`, `USE_EXACT_ALARM`, `USE_FULL_SCREEN_INTENT`, `FOREGROUND_SERVICE_*` or `READ_MEDIA_IMAGES`/`VIDEO`; names the Play Console declaration (`tools:node="remove"` is respected) | warning | Google Play permission policies |
| `third-party-login-without-alternative`: Google Sign-In, Facebook Login (when `LoginManager`/`LoginButton` is used) or an expo-auth-session Google/Facebook provider, and no Sign in with Apple (library, entitlement or `ASAuthorizationAppleIDProvider`); the finding lists Apple's exceptions | warning | Apple 4.8 |
| `external-payments-without-iap`: Stripe, PayPal, Braintree or Razorpay client SDK and no in-app purchase library or StoreKit code (physical goods and services are exempt, and the finding says so) | warning | Apple 3.1.1, 3.1.3(e) |
| `ipad-orientations`: the iOS target includes iPad, its iPad orientations leave some out and `UIRequiresFullScreen` is not set (info when it relies on that deprecated key) | warning | Apple TN3192, ITMS-90474 |
| `signing-material-committed`: a release keystore, `.p12`, `.p8`, `key.properties` or gradle signing passwords, or a Google service account key is tracked in git (read from `.git/index`; the standard `debug.keystore` and `google-services.json` / `GoogleService-Info.plist` never count, and no value is printed) | warning | Android app signing, Flutter docs |
| `tracking-sdk-without-att`: an ads or attribution SDK and no `NSUserTrackingUsageDescription` (these SDKs work without ATT, so this only matters if you track) | info | Apple 5.1.2(i) |
| `export-compliance-key-missing`, `asc-age-rating-questions` | info | Apple docs and developer news |

Account deletion (5.1.1(v)) is not checked: whether an app "supports account creation"
and offers deletion cannot be told reliably from files, and a guess would be a false
positive or a false all-clear.

Expo apps are read the way prebuild writes them: a key set in `ios.infoPlist` or in a
config plugin option (for example `["expo-camera", { "cameraPermission": "..." }]`)
counts, and a module whose plugin adds a default string gets a warning, not a blocker.
Each finding cites the Apple guideline or Google Play policy it comes from. The checks
are file-based and conservative, and `app.config.js` is never run.

## Sample output

On a Capacitor webview wrapper (`test/fixtures/capacitor-bad`):

```
App Store / Google Play pre-check  ./wrapper-demo
Detected: Capacitor (ios, android)

BLOCKER  remote-content-loader  capacitor.config.json
  What: server.url is set to https://wrapper-demo.example.com, so the app opens that website instead of the web files bundled inside it.
  Why:  Apple rejects apps that load a hosted website as their content: it is a repackaged website (guideline 4.2) and, found by binary analysis, a feature App Review cannot see in the bundle (2.5.19, Oct 2026 rejections also cited 5.6). [Apple 2.5.19, 4.2]
  Fix:  Remove server.url (keep it only in a local live-reload config that is never committed), build the web app into webDir, then run `npx cap sync`.
  More: https://mavenhandle.com/blog/apple-2-5-19-ai-builder-wrapper-rejections?utm_source=precheck&utm_medium=cli&utm_content=remote-content-loader

BLOCKER  ats-arbitrary-loads  ios/App/App/Info.plist
BLOCKER  android-target-api  android/variables.gradle
WARNING  unused-usage-description  ios/App/App/Info.plist   (NSCameraUsageDescription, ...)
WARNING  privacy-manifest-missing  ios/App/App.xcodeproj
...
3 blockers, 4 warnings, 2 info. Ran locally on 8 files; nothing was uploaded.
Not checked here: App Store privacy labels and the Play Data safety form; store listing and metadata; deeper code paths and third-party SDK behaviour. MavenHandle's full scan goes further: https://mavenhandle.com/?utm_source=precheck&utm_medium=cli
```

With `--json` every finding has `id`, `severity`, `app` (its path, `.` for a single
app), `file`, `what`, `why`, `fix`, `guideline`, and where one exists a `line`, a `ref`
(the Apple or Google source) and a `learn_more` page. `apps` lists each app found with
its own summary.

## Use it from a coding agent

As a skill, so the agent runs it and fixes what it finds:
`npx skills add mavenhandle/agent-plugin --skill app-store-precheck` (or install the
plugin below, which includes it).

As a local stdio MCP server with one read-only tool, `precheck_app` (`{ "path": "<absolute folder>" }`):

Claude Code:

```
claude mcp add precheck -- node /absolute/path/to/precheck.mjs --mcp
```

Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.precheck]
command = "node"
args = ["/absolute/path/to/precheck.mjs", "--mcp"]
```

Cursor, in `.cursor/mcp.json`:

```json
{ "mcpServers": { "precheck": { "command": "node", "args": ["/absolute/path/to/precheck.mjs", "--mcp"] } } }
```

## Run in CI

As a GitHub Action. It writes the findings to the job summary and fails the step
on blockers by default:

```yaml
name: app-store-precheck
on: [push, pull_request]
jobs:
  precheck:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: mavenhandle/agent-plugin@main
        with:
          path: .            # the app folder
          fail-on: blocker   # blocker, warning or never
```

Outputs: `blockers` and `warnings` (counts). In any other CI, run
`node precheck.mjs <app> --markdown --fail-on blocker` and keep the output as a report.

Tests: `node --test plugins/mavenhandle/skills/app-store-precheck/test/precheck.test.mjs` (or `npm test`).

## Need more than the pre-check?

The pre-check reads files locally. It does not review App Store privacy labels or the
Google Play Data safety form, the store listing and metadata, or what your code and
SDKs do at run time. [MavenHandle](https://mavenhandle.com/?utm_source=github&utm_medium=readme)
scans the whole project for those as well and helps with fixes, builds and store
delivery; the plugin below connects it to Claude Code and Codex.

## The MavenHandle plugin

Check your mobile app for App Store and Google Play rejection risks from Claude Code or
OpenAI Codex. You need a free MavenHandle account; you can create one when you first connect.

What the agent can do: list your apps, add one, start a scan (it uses your account's
monthly scans) and read the results with the next step. Every blocker and critical finding
comes with what is wrong, why, and what to change where, so the agent can fix it in your
code. If you tick store access when you connect, it can also build an app whose store
delivery is set up and upload it to Google Play internal testing or TestFlight. It cannot
pay, download builds or fixed code, or send a build for review or to production. Those
steps are done on mavenhandle.com.
Disconnect any time under Account → Connected coding agents.

## Claude Code

```
/plugin marketplace add mavenhandle/agent-plugin
/plugin install mavenhandle@mavenhandle
```

Or add only the server: `claude mcp add --transport http mavenhandle https://mavenhandle.com/api/agent/v1/mcp`,
then run `/mcp` to sign in.

## Codex

```
codex plugin marketplace add mavenhandle/agent-plugin
```

then open `/plugins` in Codex and install MavenHandle. Or add only the server to
`~/.codex/config.toml`:

```toml
[mcp_servers.mavenhandle]
url = "https://mavenhandle.com/api/agent/v1/mcp"
```

and run `codex mcp login mavenhandle`.

## Other agents

Install only the skill with the open `skills` CLI:

```
npx skills add mavenhandle/agent-plugin --skill mavenhandle-launch
```

The skill needs the MCP server too. Add `https://mavenhandle.com/api/agent/v1/mcp` as a
remote (streamable HTTP) MCP server in your agent, and sign in when it asks.

## What is in this plugin

Two skills and the address of the MavenHandle MCP server (`.mcp.json`):
`skills/mavenhandle-launch/SKILL.md` (text only; its scans run on MavenHandle's servers)
and `skills/app-store-precheck/` (the local pre-check above: one Node script that reads
files and makes no network calls). `action.yml` (GitHub Action), `package.json` and
`server.json` (MCP registry entry) at the root package the same script.

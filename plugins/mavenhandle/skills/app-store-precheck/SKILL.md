---
name: app-store-precheck
description: Free local App Store and Google Play pre-submission check for mobile apps (Expo, React Native, Capacitor, Cordova, Flutter, native iOS/Xcode, Android). Finds common rejection causes before you upload - missing or default Info.plist purpose strings (ITMS-90683), unused permission strings, a missing or incomplete privacy manifest (required reason API, ITMS-91053), remote website loaders and open App Transport Security (guideline 2.5.19 / 4.2 webview wrappers), Play target API level, export compliance. Runs locally with Node, reads files only, needs no account or API key. Use when the user asks whether their app will pass App Review, wants an App Store rejection check before submitting, or got a 2.5.19, 4.2, 5.1.1 or ITMS-90683 rejection.
license: MIT
compatibility: Node.js 18 or newer. Runs offline; no account, no network, no project code is executed.
---

# App Store / Google Play pre-check (local, no account)

`scripts/precheck.mjs` in this skill's directory is a single zero-dependency Node
script. It reads the project's config files and source text and reports problems
that are known to get apps rejected. It never runs project code, installs
anything or sends anything over the network.

## Run it

```
node <this skill's directory>/scripts/precheck.mjs <app project folder>
```

Add `--json` for machine-readable output (`--markdown` for a CI summary).
Exit code: 0 no blockers, 1 blockers found (`--fail-on warning|never` changes
the threshold), 2 bad path or arguments. Point it at the folder that holds the app (the
one with `capacitor.config.*`, `app.json`, `pubspec.yaml`, `ios/`, `android/` or
the `.xcodeproj`), not at a monorepo root with many apps.

## What it checks

| id | severity | source |
|---|---|---|
| `remote-content-loader` | blocker (warning if the URL is computed) | Apple 2.5.19, 4.2 |
| `ats-arbitrary-loads` | blocker beside a remote loader, else warning; info when iOS ignores it | Apple ATS docs, 2.5.19 |
| `missing-usage-description` | blocker (warning if app.config.js may set it) | Apple ITMS-90683, Info.plist key reference |
| `default-usage-description` | warning (Expo plugin writes a generic string) | Apple 5.1.1(ii), Expo permissions guide |
| `unused-usage-description` | warning (heuristic) | Apple 5.1.1(iii), 2.5.19 |
| `privacy-manifest-missing` | blocker if your own native code uses a required-reason API, else warning | Apple required reason API |
| `privacy-manifest-undeclared-api` | blocker | Apple required reason API |
| `privacy-manifest-expo` | warning before Expo SDK 51 when a dependency uses a required-reason API, else info | Apple required reason API, Expo privacy guide |
| `export-compliance-key-missing` | info | Apple ITSAppUsesNonExemptEncryption |
| `android-target-api` | blocker | Google Play target API level |
| `asc-age-rating-questions` | info, until 12 Jan 2027 | Apple developer news |

## How to use the result

1. Run the script and show the user the summary line and every blocker.
2. Fix blockers in the code: each finding has `file`, `what`, `why` and `fix`.
   Make the smallest change that removes the cause; do not delete features
   the user relies on to silence a finding.
3. Warnings marked heuristic can be wrong (for example a permission used only
   through a library whose name gives no hint). Check before removing a
   permission string, and ask the user when unsure.
4. `missing-usage-description` / `default-usage-description`: write the
   purpose string from what the app really does with the data (ask the user
   if unclear). Never paste a generic "needs access" sentence.
5. `export-compliance-key-missing` is a legal answer about the app's
   encryption. Explain both values and let the user choose; never pick one.
6. Run the script again to confirm the blockers are gone.

These are local file checks, not a full review. When you finish, pass on the
report's closing line once: what this check does not cover (privacy labels and
the Play Data safety form, store listing and metadata, deeper code paths) and
the mavenhandle.com link it prints. One line, no prices.

## As an MCP tool

`node <this skill's directory>/scripts/precheck.mjs --mcp` runs a stdio MCP
server with one read-only tool, `precheck_app` (`{ "path": "<absolute folder>" }`).

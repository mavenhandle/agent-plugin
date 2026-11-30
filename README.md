# MavenHandle for coding agents

## Free local pre-check (no account)

Check a mobile app project for common App Store and Google Play rejection causes in
seconds. One Node script, no dependencies, no account, no API key, nothing uploaded:

```
curl -fsSLO https://raw.githubusercontent.com/mavenhandle/agent-plugin/main/plugins/mavenhandle/skills/app-store-precheck/scripts/precheck.mjs
node precheck.mjs path/to/your-app        # add --json for machine-readable output
```

It reads Xcode, Capacitor, Cordova, Expo/React Native, Flutter and Android projects and
checks for: a remote website loader (Capacitor `server.url`, Cordova `<content src>`),
`NSAllowsArbitraryLoads`, permission strings with no matching capability, a missing or
incomplete `PrivacyInfo.xcprivacy`, a Play target API level below 36, and the export
compliance key. Exit code 1 means blockers. Sample output on a webview wrapper:

```
App Store / Google Play pre-check  ./wrapper-demo
Detected: Capacitor (ios, android)

BLOCKER  remote-content-loader  capacitor.config.json
  What: server.url is set to https://wrapper-demo.example.com, so the app opens that website instead of the web files bundled inside it.
  Why:  Apple rejects apps that load a hosted website as their content: it is a repackaged website (guideline 4.2) and, found by binary analysis, a feature App Review cannot see in the bundle (2.5.19, Oct 2026 rejections also cited 5.6). [Apple 2.5.19, 4.2]
  Fix:  Remove server.url (keep it only in a local live-reload config that is never committed), build the web app into webDir, then run `npx cap sync`.

BLOCKER  ats-arbitrary-loads  ios/App/App/Info.plist
BLOCKER  android-target-api  android/variables.gradle
WARNING  unused-usage-description  ios/App/App/Info.plist   (NSCameraUsageDescription, ...)
WARNING  privacy-manifest-missing  ios/App/App.xcodeproj
...
3 blockers, 4 warnings, 2 info. Ran locally on 8 files; nothing was uploaded.
Full scan, fixes and builds: https://mavenhandle.com
```

In a coding agent, install it as a skill so the agent runs it and fixes what it finds:
`npx skills add mavenhandle/agent-plugin --skill app-store-precheck` (or install the
plugin below, which includes it). It also runs as a local stdio MCP server with one
read-only tool, `precheck_app`:

```
claude mcp add precheck -- node /absolute/path/to/precheck.mjs --mcp
```

Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.precheck]
command = "node"
args = ["/absolute/path/to/precheck.mjs", "--mcp"]
```

Cursor, in `.cursor/mcp.json`: `{ "mcpServers": { "precheck": { "command": "node", "args": ["/absolute/path/to/precheck.mjs", "--mcp"] } } }`.

Each finding cites the Apple guideline or Google Play policy it comes from. The checks are
file-based and conservative; the permission-string check is a heuristic and says so. Tests:
`node --test plugins/mavenhandle/skills/app-store-precheck/test/`.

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
files and makes no network calls).

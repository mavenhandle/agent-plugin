---
name: mavenhandle-launch
description: Check a mobile app (iOS or Android) for App Store and Google Play rejection risks with MavenHandle, fix what the scan finds in the user's code, rescan, and send a paid app's build to TestFlight or Google Play internal testing. Use when the user wants to know if their app will pass store review, asks for a pre-submission check, wants to fix a rejection risk, or mentions MavenHandle.
license: MIT
compatibility: Needs the MavenHandle MCP server (https://mavenhandle.com/api/agent/v1/mcp) and network access.
---

# Scan, fix and ship an app with MavenHandle

MavenHandle scans a mobile app's source for App Store and Google Play rejection risks and
runs the rest of the launch on its website. This skill uses the `mavenhandle` MCP tools.
The first time a tool is used, the user signs in (or creates a free account) in their
browser and approves the connection.

The loop is: find the app → scan → read the findings → fix them in the code → rescan →
build and upload for testing. Each step below says when to stop and hand over to the user.

## If the tools are not available

This skill may be installed on its own, without the server. If `list_apps` is not among
your tools, ask the user to add the server and sign in, then continue:
- Claude Code: `claude mcp add --transport http mavenhandle https://mavenhandle.com/api/agent/v1/mcp`,
  then `/mcp` to sign in.
- Codex: add `[mcp_servers.mavenhandle]` with `url = "https://mavenhandle.com/api/agent/v1/mcp"`
  to `~/.codex/config.toml`, then `codex mcp login mavenhandle`.

If the agent cannot open a browser to sign in, the user can create an API key on
mavenhandle.com (Account → Agent credits and activity), put it in an environment variable
themselves, and add the server with it as a header, for example
`claude mcp add --transport http mavenhandle https://mavenhandle.com/api/agent/v1/mcp --header "Authorization: Bearer $MAVENHANDLE_API_KEY"`.
A key is read-only unless the user ticked more when creating it.

Never ask for a password, API key or token in the chat, and never write one into a file.

## Credits

Each tool call that succeeds uses the account's agent credits: a read (`list_apps`,
`get_app`, `export_issues`, `list_builds`) 1, `add_app` 1, `scan_app` 10, `start_build` 20,
`upload_to_play_internal` 10, `stop_build` 0. A refused or failed call costs nothing.
Every account gets 100 free credits a month. So call `get_app` when you need the answer,
not in a tight loop: wait a few minutes between checks on a running scan or build.

## 1. Find the app

Call `list_apps`. If the app is not there, ask the user for its name and call `add_app`.
Use the `app_id` these return for every other call.

## 2. Make sure its source is connected

A new app needs its code connected on the website (GitHub, or a zip upload). `add_app` and
`get_app` return the link: give it to the user and wait until they say it is done.
Never paste or upload source code through the tools.

## 3. Scan

Call `scan_app`. Each scan counts against the account's monthly scans, so start one only
when the user asked for a check, or agreed to a rescan after fixes.

## 4. Read the findings

Call `get_app` a few minutes later. If `latest_scan.status` shows it is still running, wait
and call it again; do not start another scan.

Tell the user, in this order:
1. The verdict: `latest_scan.blockers`, `open_issues`, and whether `ready_to_submit` is true.
2. The blockers first, then the rest by `severity`.
3. The one `next_step`.

Each finding has a `title`, `severity` and `area`. When `details_locked` is false it also
has `explanation`, `how_to_fix` and `where` (a file and line). When it is true, only the
title is shown: the full detail is in the paid report, and `unlock_full_report` gives its
price and link. Show that link and price exactly as given.

If the user wants the issues as a file, for example to share with their developers, call
`export_issues` with `format` `markdown` (the default) or `csv`. It returns `filename` and
`content`: write `content` to that filename where the user asks, and do not paste the whole
file into the chat. It works only when the full report is unlocked. If it is refused, show
the user the `buy_on` link from the refusal.

## 5. Fix what you can, in the user's code

Work only on findings whose details are unlocked, and only in the user's own repository.

- Read the file at `where`, apply `how_to_fix`, and show the user the change.
- Fix one finding at a time and keep each change small. Do not delete or weaken tests to
  make a change pass.
- If `how_to_fix` is unclear for this codebase, say so and ask, rather than guessing.

Stop and hand the finding to the user, without changing code, when it:
- needs a statement about the business, such as what data the app collects, who it is
  shared with, a privacy policy, or a store form answer. Those are the user's legal
  statements; do not invent them.
- needs access you do not have: the App Store Connect or Play Console account, signing
  keys, or a server you cannot see.
- is locked (`details_locked: true`). Do not try to work out the hidden detail.
- shows `has_paid_fix_service: true` and the user would rather have it done for them. Point
  them to `portal_url`.

## 6. Rescan after fixing

The scan reads the connected source, not the local folder. Ask the user before you commit
or push anything. Once the fixes are on the connected branch (or a new zip is uploaded on
the website), and the user agrees to use another scan, call `scan_app` again and repeat
step 4. If the same finding comes back after one fix attempt, stop and tell the user
rather than looping.

## 7. Build and upload for testing (paid apps, store access only)

These tools work only if the user ticked store access when connecting, and only for an app
with paid store delivery.

1. `start_build` with `platform` `android` or `ios`. Use `version_bump` only if the user
   asked for a new version. The newest code on the connected source is fetched and checked
   first. Builds count against a daily allowance, so do not start one twice.
2. `list_builds` every few minutes until the build's `status` is final. Report `problem`
   and `next_step` if it failed. When `our_side` is true the failure is on MavenHandle's
   side: tell the user and do not retry in a loop.
3. iOS: a successful build of a paid app goes to TestFlight by itself (see `testflight`).
   Android: when `can_upload_to_play_internal` is true, call `upload_to_play_internal`,
   then `list_builds` to see when Google Play has it (`google_play`).
4. `stop_build` stops a queued or running build. Use it only when the user asks.

## Where the tools stop

Nothing here sends an app for review, moves a build to production or another track, or
pays for anything. Those steps are done by the user on mavenhandle.com: give them
`portal_url`. Never invent prices or links, and never try to work around a locked result.

## When a tool refuses

Read the `message` and do what it says.
- A `buy_on` link means the step is paid: show the link.
- `agent_allowance_exhausted`: the account is out of agent credits. Tell the user how many
  are left and when the free ones come back (`resets_at`), show the `buy_on` link, and stop
  calling tools until they say to continue.
- `store_access_not_granted`: the user must reconnect MavenHandle and tick store access on
  the approval page.
- `rate_limited`: wait `retry_after_minutes`, then try once more.
- `not_found` or `bad_app_id`: the app id is wrong, so call `list_apps` again.
- `too_many_launches`: the user must archive an app on the website first.

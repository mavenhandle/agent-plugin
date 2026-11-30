# MavenHandle for coding agents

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

Text only: one skill (`skills/mavenhandle-launch/SKILL.md`) and the address of the
MavenHandle MCP server (`.mcp.json`). There is no code to run on your machine. The checks
themselves run on MavenHandle's servers.

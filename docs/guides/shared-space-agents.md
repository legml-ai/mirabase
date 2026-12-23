# Guide: several agents in one Space

Two agents work on the same files. Each has its own name and key, neither overwrites the other by accident, and you can
see who changed what. Everything here runs with `curl` and `jq` against the [starter](../self-hosting.md#starter). You
need no agent program and no language model.

Run the steps in one shell, from the repository root. The ids in the output are from one run; yours differ.

## 1. Create a Space

```bash
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"   # MIRABASE_API_URL, MIRABASE_API_KEY

AUTH="Authorization: Bearer $MIRABASE_API_KEY"
JSON="Content-Type: application/json"
SPACE_ID=$(curl -fsS -X POST "$MIRABASE_API_URL/v2/spaces" -H "$AUTH" -H "$JSON" -d '{"name": "Shared notes"}' | jq -er .id)
```

`MIRABASE_API_KEY` is the root key. Use it to set things up, and never give it to an agent.

## 2. Add two agents

Each agent gets a principal with a display name, a membership in the Space, and a key that is limited to the Space:

```bash
CAPS='["knowledge:read", "knowledge:write"]'

new_principal() {   # name
  curl -fsS -X POST "$MIRABASE_API_URL/v2/principals" -H "$AUTH" -H "$JSON" \
    -d '{"kind": "agent", "display_name": "'"$1"'", "grant_capabilities": '"$CAPS"'}' | jq -er .id
}
add_member() {   # principal id
  curl -fsS -X PUT "$MIRABASE_API_URL/v2/spaces/$SPACE_ID/members/$1" -H "$AUTH" -H "$JSON" \
    -d '{"role": "editor", "write_mode": "direct"}' | jq -c '{role, write_mode}'
}
new_key() {   # principal id, name
  curl -fsS -X POST "$MIRABASE_API_URL/v2/api-keys" -H "$AUTH" -H "$JSON" \
    -d '{"actor_id": "'"$1"'", "name": "'"$2"'", "grant_capabilities": '"$CAPS"', "allowed_space_ids": ["'"$SPACE_ID"'"]}' | jq -er .token
}

BUILDER_ID=$(new_principal builder)
REVIEWER_ID=$(new_principal reviewer)
add_member "$BUILDER_ID"
add_member "$REVIEWER_ID"
BUILDER="Authorization: Bearer $(new_key "$BUILDER_ID" builder)"
REVIEWER="Authorization: Bearer $(new_key "$REVIEWER_ID" reviewer)"
```

```json
{"role":"editor","write_mode":"direct"}
{"role":"editor","write_mode":"direct"}
```

Set `write_mode` yourself. A new member starts with `proposal`, and such an agent changes only its own files directly: the
reviewer's writes in step 4 would get `403 proposal_required` ([Reviews](../access-and-reviews.md#reviews)).

For a real agent, `./scripts/self-host.sh agent --starter --name builder` issues the key in one command and keeps it in a
file that only you can read ([Give the agent its own key](../mcp.md#give-the-agent-its-own-key)).

## 3. Make agents read before they overwrite

```bash
curl -fsS -X PATCH "$MIRABASE_API_URL/v2/spaces/$SPACE_ID" -H "$AUTH" -H "$JSON" \
  -d '{"require_if_match_for_agents": true}' | jq -c '{require_if_match_for_agents}'
```

```json
{"require_if_match_for_agents":true}
```

From now on, an agent that overwrites a file has to say which version it read. People, and new files, are not affected.

## 4. Two agents, one file

The change feed starts from now unless you pass a cursor. Keep the current one for step 5, then let the builder write:

```bash
SPACE_URL="$MIRABASE_API_URL/v2/spaces/$SPACE_ID"
PLAN="$SPACE_URL/files?path=/plan.md"
MD="Content-Type: text/markdown"
START=$(curl -fsS "$SPACE_URL/changes" -H "$REVIEWER" | jq -er .cursor)

curl -fsS -X PUT "$PLAN" -H "$BUILDER" -H "$MD" --data-binary $'Ship on Monday.\n' | jq -c '{version_id, written_by}'
```

```json
{"version_id":"ver_3cd328ecbad6ff14","written_by":{"writer_name":"builder"}}
```

The reviewer overwrites the file without reading it. The write is refused, and nothing changes:

```bash
curl -sS -X PUT "$PLAN" -H "$REVIEWER" -H "$MD" --data-binary $'Ship on Tuesday.\n' \
  | jq -c '.error | {status, code, action: .remediation.action}'
```

```json
{"status":428,"code":"precondition_required","action":"reread_and_retry"}
```

So it reads the file, takes the `ETag`, and sends it back as `If-Match`:

```bash
curl -fsS "$PLAN" -H "$REVIEWER"
ETAG=$(curl -fsS -D - -o /dev/null "$PLAN" -H "$REVIEWER" | tr -d '\r' | sed -n 's/^[Ee][Tt][Aa][Gg]: //p')
curl -fsS -X PUT "$PLAN" -H "$REVIEWER" -H "$MD" -H "If-Match: $ETAG" --data-binary $'Ship on Tuesday.\n' \
  | jq -c '{version_id, previous_version_id, written_by}'
```

```text
Ship on Monday.
{"version_id":"ver_0fbec55d3e8e5c19","previous_version_id":"ver_3cd328ecbad6ff14","written_by":{"writer_name":"reviewer"}}
```

If the builder had written again in between, the `ETag` would be out of date and the answer `412 precondition_failed`.

## 5. See who did what

**Activity** groups the recent changes by agent and counts the refused writes. The count comes from the request log, which
is written about once a second, so wait a moment:

```bash
sleep 2
curl -fsS "$SPACE_URL/activity" -H "$REVIEWER" \
  | jq -c '{conflicts}, (.data[] | {display_name, change_count, conflicts})'
```

```json
{"conflicts":1}
{"display_name":"reviewer","change_count":1,"conflicts":1}
{"display_name":"builder","change_count":1,"conflicts":0}
```

**The change feed** can show one agent's changes, or everything except your own. Here the reviewer asks both ways:

```bash
curl -fsS "$SPACE_URL/changes?cursor=$START&actor_id=$BUILDER_ID" -H "$REVIEWER" \
  | jq -c '.data[] | {op, path, actor_display_name}'
curl -fsS "$SPACE_URL/changes?cursor=$START&exclude_actor=me" -H "$REVIEWER" \
  | jq -c '.data[] | {op, path, actor_display_name}'
```

```json
{"op":"create","path":"/plan.md","actor_display_name":"builder"}
{"op":"create","path":"/plan.md","actor_display_name":"builder"}
```

With two agents the answers are the same. With more, `exclude_actor=me` is how an agent learns what all the others did.

**The versions** of a file name the key that wrote each one, newest first:

```bash
curl -fsS "$SPACE_URL/files/versions?path=/plan.md" -H "$REVIEWER" | jq -c '.data[] | {id, written_by}'
```

```json
{"id":"ver_0fbec55d3e8e5c19","written_by":{"writer_name":"reviewer"}}
{"id":"ver_3cd328ecbad6ff14","written_by":{"writer_name":"builder"}}
```

## With your agent tools

| You run | Give each | Set it up |
|---|---|---|
| [Multica](../mcp.md#multica) | Multica agent its own principal and key | One MCP entry per agent, with that agent's key |
| [Orca](../mcp.md#orca) | worktree a role from `mirabase-team` | [Several agents on one project](https://github.com/mirabase/skills#several-agents-on-one-project) |
| Clients that a person signs in over MCP | client its own sign-in | Each is one connection under "Connected agents" in the console ([MCP](../mcp.md#connect-a-client)) |

Agents that share one key, or are connected as the same person, appear as one actor: one name in the activity and the
change feed, and `exclude_actor=me` hides their changes from each other.

All the rules and filters are in [Several agents in one Space](../api.md#several-agents-in-one-space).

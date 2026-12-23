import { afterEach, beforeEach, expect, test } from "vitest"

import { SAVE_RULE } from "../cloud-api/mcp/agent-guide.js"
import { ACCOUNT_VIEWER_LINE, VIEWER_LINE } from "../cloud-api/mcp/write-reach.js"
import { keyHeaders } from "./api-key-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"
import { candidateFact, entryIdOf, memoryPath, ok, openWorld, projectMemory, send, setMember, type World } from "./write-root-test-support.js"

// What a viewer is shown over MCP. The Agent (`principal-editor`) owns no Space and its key has every capability, so only
// its role in alice's Space decides. Real routes, real keys, a real database.

const AGENT = "principal-editor"
const PATHS = ["/mcp", "/mcp/lean"] as const

/** The tools a viewer cannot use: every one is called below and refused. */
const REFUSED = {
  "/mcp": [
    "mira.files.write", "mira.files.edit", "mira.files.delete", "mira.files.revert", "mira.files.move",
    "mira.memory.remember", "mira.memory.forget", "mira.memory.correct", "mira.memory.review", "mira.memory.restore",
    "mira.conversation.ingest", "mira.text.ingest", "mira.url.ingest",
    "mira.trash.restore", "mira.entries.delete", "mira.branches.change", "mira.proposals.review",
  ],
  "/mcp/lean": ["mira_save", "mira_forget"],
} as const

/** The ones a person who is only a viewer keeps: they work on account memory, which belongs to no Space. */
const OWN_MEMORY: Readonly<Record<Path, readonly string[]>> = {
  "/mcp": ["mira.memory.remember", "mira.memory.forget", "mira.memory.correct"],
  "/mcp/lean": ["mira_forget"],
}

type Path = (typeof PATHS)[number]
type Tool = { readonly name: string }
type ToolResult = { readonly isError?: boolean; readonly content: readonly { readonly text: string }[]; readonly _meta?: Record<string, unknown> }

let world: World

beforeEach(async () => {
  world = await openWorld()
}, 60_000)

afterEach(async () => {
  await world.fixture.close()
})

async function rpc<T>(path: Path, method: string, params: unknown, token: string): Promise<T> {
  const response = await world.app.request(path, {
    method: "POST", headers: keyHeaders(token, { "mcp-protocol-version": "2025-11-25" }), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
  const body = await response.json() as { readonly result?: T; readonly error?: unknown }
  expect(body.error, JSON.stringify(body.error)).toBeUndefined()
  return body.result as T
}

const list = async (path: Path, token: string): Promise<readonly Tool[]> => (await rpc<{ readonly tools: readonly Tool[] }>(path, "tools/list", {}, token)).tools
const names = (tools: readonly Tool[]): readonly string[] => tools.map((tool) => tool.name)
const call = (path: Path, name: string, args: unknown, token: string): Promise<ToolResult> => rpc<ToolResult>(path, "tools/call", { name, arguments: args }, token)
const instructions = async (path: Path, token: string): Promise<string> => (await rpc<{ readonly instructions: string }>(
  path, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } }, token,
)).instructions
const without = (tools: readonly Tool[], left: readonly string[]): readonly Tool[] => tools.filter((tool) => !left.includes(tool.name))

/** Arguments that work for someone who may write, on real files, memories and a proposal the Agent made itself. */
async function workingArguments(): Promise<Readonly<Record<string, unknown>>> {
  const memories = await Promise.all(["one", "two", "three"].map((word) => projectMemory(world, `Statement ${word}`)))
  await ok(await send(world, "DELETE", memoryPath(String(memories[2]))))
  const first = await world.files.write("/team/versions.md", "first")
  const second = await world.files.write("/team/versions.md", "second")
  await world.files.write("/team/trashed.md", "trashed")
  const trashed = await entryIdOf(world, "/team/trashed.md")
  await ok(await world.files.remove("/team/trashed.md"))
  await setMember(world, AGENT, { role: "editor", write_mode: "proposal" })
  const proposal = await ok<{ readonly proposal_id: string }>(
    await world.files.put("/team/in.md", "proposed", { prefer: "handling=proposal" }, world.agent.token), 202,
  )
  await setMember(world, AGENT, { role: "editor", write_mode: "direct" })
  const space = { space_id: TREE_SPACE }
  return {
    "mira.files.write": { ...space, path: "/team/new.md", content: "new" },
    "mira.files.edit": { ...space, path: "/team/in.md", edits: [{ old_text: "inside", new_text: "changed" }] },
    "mira.files.delete": { ...space, path: "/team/in.md" },
    "mira.files.revert": { ...space, path: "/team/versions.md", version_id: first.version_id, if_match: `"${second.version_id}"` },
    "mira.files.move": { ...space, operations: [{ op: "move", from: "/team/in.md", to: "/team/moved.md" }] },
    "mira.memory.remember": { ...space, scope: "agent", kind: "preference", text: "A note of my own" },
    "mira.memory.forget": { memory_id: memories[0] },
    "mira.memory.correct": { memory_id: memories[1], text: "Statement two, corrected" },
    "mira.memory.review": { memory_id: await candidateFact(world), decision: "confirm" },
    "mira.memory.restore": { memory_id: memories[2] },
    "mira.conversation.ingest": { ...space, session_id: "viewer-session", messages: [{ role: "user", content: "Hello" }] },
    "mira.text.ingest": { ...space, text: "Some text" },
    "mira.url.ingest": { ...space, url: "https://example.com/a" },
    "mira.trash.restore": { entry_id: trashed },
    "mira.entries.delete": { entry_id: await entryIdOf(world, "/team/sub/deep.md") },
    "mira.branches.change": { ...space, action: "open", name: "viewer-branch" },
    "mira.proposals.review": { proposal_id: proposal.proposal_id, decision: "withdraw" },
    mira_save: { space: TREE_SPACE, kind: "file", path: "/team/lean.md", content: "new" },
    mira_forget: { memory_id: memories[0] },
  }
}

test("a viewer is shown only tools it can use, on /mcp and /mcp/lean; an editor and the owner keep their lists", async () => {
  const args = await workingArguments()
  const agent = world.agent.token
  const readOnly = await world.fixture.seedKey({ principalId: AGENT, capabilities: ["knowledge:read", "knowledge:answer"] })
  const before = new Map<string, readonly Tool[]>()
  for (const path of PATHS) {
    before.set(`editor ${path}`, await list(path, agent))
    before.set(`owner ${path}`, await list(path, world.admin.token))
    expect(names(before.get(`editor ${path}`) ?? [])).toEqual(expect.arrayContaining([...REFUSED[path]]))
    expect(before.get(`editor ${path}`)).toEqual(before.get(`owner ${path}`))
  }

  await setMember(world, AGENT, { role: "viewer" })
  for (const path of PATHS) {
    const viewer = await list(path, agent)
    expect(viewer).toEqual(without(before.get(`editor ${path}`) ?? [], REFUSED[path]))
    // The same list as a key that was never allowed to write.
    expect(viewer).toEqual(await list(path, readOnly.token))
    const handshake = await world.app.request(path, { headers: keyHeaders(agent, { accept: "application/json" }) })
    expect(names((await handshake.json() as { readonly tools: readonly Tool[] }).tools)).toEqual(names(viewer))
    // What left the list is really refused, and for the role: a tool that works must not be hidden.
    for (const name of REFUSED[path]) {
      const result = await call(path, name, args[name], agent)
      expect(result.isError, name).toBe(true)
      expect(result._meta?.["dev.mirabase/error"], name).toMatchObject({ code: "forbidden", status: 403, message: "Space role does not authorize this write" })
    }
    expect(await list(path, world.admin.token)).toEqual(before.get(`owner ${path}`))
  }

  // The role is read for each list: the tools are back as soon as the agent is an editor again.
  await setMember(world, AGENT, { role: "editor", write_mode: "direct" })
  for (const path of PATHS) expect(await list(path, agent)).toEqual(before.get(`editor ${path}`))
}, 60_000)

test("one Space it can write to is enough to keep the tools; a key limited to the other Space loses them", async () => {
  const second = await ok<{ readonly id: string }>(await send(world, "POST", "/v2/spaces", { name: "Second" }))
  await ok(await send(world, "PUT", `/v2/spaces/${second.id}/members/${AGENT}`, { role: "editor", write_mode: "direct" }))
  await setMember(world, AGENT, { role: "viewer" })
  const limited = await world.fixture.seedKey({ principalId: AGENT, allowedSpaceIds: [TREE_SPACE] })
  for (const path of PATHS) {
    const all = await list(path, world.admin.token)
    expect(await list(path, world.agent.token)).toEqual(all)
    expect(await list(path, limited.token)).toEqual(without(all, REFUSED[path]))
  }
  expect((await call("/mcp", "mira.files.write", { space_id: second.id, path: "/a.md", content: "a" }, world.agent.token)).isError).not.toBe(true)
}, 60_000)

/** A person (not an Agent) with every capability, who is only a viewer in alice's Space and owns none. */
async function viewerPerson(): Promise<{ readonly token: string }> {
  await world.fixture.admin.query(`UPDATE principals SET capabilities = (SELECT capabilities FROM principals WHERE id = '${AGENT}') WHERE id = 'principal-reader'`)
  await setMember(world, "principal-reader", { role: "viewer" })
  return world.fixture.seedKey({ principalId: "principal-reader" })
}

test("a person who is only a viewer keeps the account memory tools, and they work; a Space of its own brings the rest back", async () => {
  const shared = await projectMemory(world, "Releases ship on Fridays")
  const person = await viewerPerson()
  for (const path of PATHS) {
    const refused = REFUSED[path].filter((name) => !OWN_MEMORY[path].includes(name))
    expect(await list(path, person.token)).toEqual(without(await list(path, world.admin.token), refused))
  }

  /** Calls a tool that must work and returns the memory it answers with. */
  const works = async (path: Path, name: string, args: unknown): Promise<string> => {
    const result = await call(path, name, args, person.token)
    expect(result.isError, `${name}: ${String(result.content[0]?.text)}`).not.toBe(true)
    return /mem_[0-9a-f]+/u.exec(result.content.map((part) => part.text).join("\n"))?.[0] ?? ""
  }
  const remember = (text: string): Promise<string> => works("/mcp", "mira.memory.remember", { scope: "account", kind: "preference", text })
  const kept = async (): Promise<readonly string[]> =>
    (await ok<{ readonly data: readonly { readonly text: string }[] }>(await send(world, "GET", "/v2/memories?scope=account", undefined, person.token))).data.map((memory) => memory.text)
  const corrected = await works("/mcp", "mira.memory.correct", { memory_id: await remember("I like tea"), text: "I like green tea" })
  expect(await kept()).toEqual(["I like green tea"])
  await works("/mcp", "mira.memory.forget", { memory_id: corrected })
  await works("/mcp/lean", "mira_forget", { memory_id: await remember("I like water") })
  expect(await kept()).toEqual([])

  // What stays hidden does not work on account memory either, and the listed tools still cannot change the Space.
  const refusedCalls: readonly (readonly [Path, string, unknown])[] = [
    ["/mcp", "mira.memory.restore", { memory_id: corrected }],
    ["/mcp/lean", "mira_save", { kind: "memory", content: "I like cake" }],
    ["/mcp", "mira.memory.remember", { scope: "project", space_id: TREE_SPACE, kind: "preference", text: "For everyone" }],
    ["/mcp", "mira.memory.forget", { memory_id: shared }],
  ]
  for (const [path, name, args] of refusedCalls) expect((await call(path, name, args, person.token)).isError, name).toBe(true)

  await ok(await send(world, "POST", "/v2/spaces", { name: "Own" }, person.token))
  for (const path of PATHS) expect(await list(path, person.token)).toEqual(await list(path, world.admin.token))
}, 60_000)

test("a person's key that cannot write account memory does not list its tools", async () => {
  await viewerPerson()
  const limited = await world.fixture.seedKey({ principalId: "principal-reader", allowedSpaceIds: [TREE_SPACE] })
  const unconfirmed = await world.fixture.seedKey({ principalId: "principal-reader", capabilities: ["knowledge:read", "knowledge:answer", "knowledge:write"] })
  for (const { token } of [limited, unconfirmed]) {
    expect((await call("/mcp", "mira.memory.remember", { scope: "account", kind: "preference", text: "I like tea" }, token)).isError).toBe(true)
    for (const path of PATHS) {
      expect(await list(path, token)).toEqual(without(await list(path, world.admin.token), REFUSED[path]))
      expect(await instructions(path, token)).toContain(VIEWER_LINE)
    }
  }
}, 60_000)

test("the instructions of a person who is only a viewer say that account memory can still be saved, and name only listed tools", async () => {
  const person = await viewerPerson()
  const full = await instructions("/mcp", person.token)
  expect(full).toContain(ACCOUNT_VIEWER_LINE)
  expect(full).not.toContain(VIEWER_LINE)
  expect(full).toContain("- Memory scopes this key can write: account (follows this person across Spaces).")
  // The one save rule, and that forgetting an account memory erases it.
  expect(full.split(SAVE_RULE)).toHaveLength(2)
  expect(full).toContain("An account memory is erased for good.")
  const lean = await instructions("/mcp/lean", person.token)
  // `mira_save` writes to a Space only, so here nothing can be saved.
  expect(lean).toContain(VIEWER_LINE)
  expect(lean).toContain("mira_forget when asked, only for this person's account memories")
  expect(lean.length).toBeLessThanOrEqual(1200)
  for (const [path, text, pattern] of [["/mcp", full, /mira(?:\.[a-z]+)+/gu], ["/mcp/lean", lean, /mira_[a-z_]+/gu]] as const) {
    const listed = names(await list(path, person.token))
    for (const name of text.match(pattern) ?? []) expect(listed, name).toContain(name)
  }
}, 60_000)

test("a viewer in several Spaces is told which they are, and nothing about where to save", async () => {
  const second = await ok<{ readonly id: string }>(await send(world, "POST", "/v2/spaces", { name: "Second" }))
  const join = async (role: Record<string, unknown>) => ok(await send(world, "PUT", `/v2/spaces/${second.id}/members/${AGENT}`, role))
  await setMember(world, AGENT, { role: "viewer" })
  await join({ role: "editor", write_mode: "direct" })
  for (const path of PATHS) {
    const text = await instructions(path, world.agent.token)
    expect(text).toContain(`- "Second" ${second.id} write`)
    expect(text).toContain("Save in: ")
    expect(text).not.toContain(VIEWER_LINE)
  }

  await join({ role: "viewer" })
  for (const path of PATHS) {
    const text = await instructions(path, world.agent.token)
    expect(text).toContain(`- "Second" ${second.id} read`)
    expect(text).toContain(VIEWER_LINE)
    expect(text).not.toContain("Save in: ")
  }
}, 60_000)

test("the instructions of a viewer name only listed tools and say who can change the role", async () => {
  const editor = new Map<Path, string>()
  for (const path of PATHS) editor.set(path, await instructions(path, world.agent.token))
  for (const text of editor.values()) expect(text).not.toContain(VIEWER_LINE)

  await setMember(world, AGENT, { role: "viewer" })
  for (const path of PATHS) {
    const text = await instructions(path, world.agent.token)
    expect(text).toContain(VIEWER_LINE)
    expect(text).not.toContain("read_only")
    for (const name of REFUSED[path]) expect(text, name).not.toContain(name)
  }
  expect((await instructions("/mcp/lean", world.agent.token)).length).toBeLessThanOrEqual(1200)

  await setMember(world, AGENT, { role: "editor", write_mode: "direct" })
  for (const path of PATHS) expect(await instructions(path, world.agent.token)).toBe(editor.get(path))
}, 60_000)

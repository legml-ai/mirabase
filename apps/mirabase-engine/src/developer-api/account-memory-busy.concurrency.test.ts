import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/model.js"
import { processUntilIdle } from "../ingest.js"
import { createAccountMemory } from "../memory-store/service.js"
import { openSharedSchema, type SharedSchema } from "../testing/concurrency.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Another connection holds the memory's entry, as a worker does while it processes or erases it. Each request is refused
// at once, says that trying again can help, and then succeeds unchanged. No sleeps.

const BUSY = "Memory evidence is busy; retry after the current write completes"
const ALICE: AuthContext = {
  principal_id: PrincipalIdSchema.parse("principal-alice"), tenant_id: TenantIdSchema.parse(TREE_TENANT), roles: ["member"], entitlements: [],
  capabilities: ["knowledge:read", "knowledge:write", "knowledge:manage", "memory:confirm"],
}

type Memory = { readonly id: string; readonly entry_id: string }

let schema: SharedSchema
let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let key: SeededApiKey
let holder: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, dataDir: schema.dataDir, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  app = fixture.appWithEnv(FILE_ENV)
  key = await fixture.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
})

afterEach(async () => {
  await Promise.allSettled([fixture.close()])
  await schema.dispose()
})

async function send(method: string, path: string, body?: unknown, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return app.request(path, { method, headers: keyHeaders(key.token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function ok<T>(response: Response, status: number): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

async function remember(text: string): Promise<Memory> {
  const memory = await ok<Memory>(await send("POST", "/v2/memories", { scope: "account", kind: "preference", text }), 201)
  await processUntilIdle(fixture.engine)
  return memory
}

/** A file in `spaceId` and an account memory that quotes it, so that erasing the file erases the memory too. */
async function rememberFromFile(spaceId: string): Promise<{ readonly fileEntry: string; readonly memoryId: string; readonly memoryEntry: string }> {
  const quote = "I take the early train"
  const file = await ok<{ readonly entry_id: string }>(await send("POST", `/v2/spaces/${spaceId}/ingest`, { kind: "text", text: `${quote} on Mondays.` }), 202)
  await processUntilIdle(fixture.engine)
  const memory = await createAccountMemory(fixture.engine, ALICE, {
    kind: "preference", text: "Takes the early train", mode: "explicit", idempotency_key: "busy-test", source: { kind: "entry", entry_id: file.entry_id, quote },
  })
  await processUntilIdle(fixture.engine)
  expect(memory).toMatchObject({ status: "active" })
  return { fileEntry: file.entry_id, memoryId: memory.memory_id, memoryEntry: memory.entry_id ?? "" }
}

async function hold(entryId: string): Promise<void> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  expect((await holder.query("SELECT id FROM entries WHERE id = $1 FOR UPDATE", [entryId])).rows).toHaveLength(1)
}

async function statusOf(memoryId: string): Promise<string | undefined> {
  return (await fixture.admin.query<{ readonly status: string }>("SELECT status FROM account_memory_items WHERE id = $1", [memoryId])).rows[0]?.status
}

/** Refused with `retryable: true` while `entryId` is held, with nothing changed; the same request then answers `status`. */
async function refusedThenDone(memoryId: string, entryId: string, request: () => Promise<Response>, status: number): Promise<void> {
  await hold(entryId)
  const refused = await ok<{ readonly error: Record<string, unknown> }>(await request(), 409)
  expect(refused.error).toMatchObject({ code: "conflict", field: "memory_id", message: BUSY, retryable: true })
  expect(await statusOf(memoryId)).toBe("active")
  await holder.exec("COMMIT")
  await ok(await request(), status)
  expect(await statusOf(memoryId)).toBe("forgotten")
}

test("forgetting an account memory that another write holds: retryable, and the same request then works", async () => {
  const memory = await remember("I like green tea")
  await refusedThenDone(memory.id, memory.entry_id, () => send("DELETE", `/v2/memories/${memory.id}`), 200)
})

test("an agent reads the same in the reply of mira_forget", async () => {
  const memory = await remember("I like black coffee")
  await hold(memory.entry_id)
  const reply = await ok<{ readonly result: { readonly isError: boolean; readonly content: readonly { readonly text: string }[] } }>(
    await send("POST", "/mcp/lean", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mira_forget", arguments: { memory_id: memory.id } } }, { "mcp-protocol-version": "2025-11-25" }), 200)
  await holder.exec("COMMIT")
  expect(reply.result.isError).toBe(true)
  expect(reply.result.content[0]?.text).toContain(`${BUSY} (code: conflict; retryable: true`)
})

test("undoing an account memory that another write holds: the same", async () => {
  const memory = await remember("I like oolong tea")
  await refusedThenDone(memory.id, memory.entry_id, () => send("POST", `/v2/memories/${memory.id}/undo`), 200)
})

test("purging a file that such a memory quotes: the same, also with the same Idempotency-Key", async () => {
  const { fileEntry, memoryId, memoryEntry } = await rememberFromFile(TREE_SPACE)
  await refusedThenDone(memoryId, memoryEntry, () => send("POST", `/v2/entries/${fileEntry}/purge`, undefined, { "idempotency-key": "purge-1" }), 202)
})

test("deleting the Space of a file that such a memory quotes: the same", async () => {
  const space = await ok<{ readonly id: string }>(await send("POST", "/v2/spaces", { name: "Trips" }), 201)
  const { memoryId, memoryEntry } = await rememberFromFile(space.id)
  await refusedThenDone(memoryId, memoryEntry, () => send("DELETE", `/v2/spaces/${space.id}`), 200)
})

test("a conflict that trying again cannot solve still says so", async () => {
  const memory = await remember("I like white tea")
  await fixture.admin.query("UPDATE account_memory_items SET undo_expires_at = now() - interval '1 minute' WHERE id = $1", [memory.id])
  const refused = await ok<{ readonly error: Record<string, unknown> }>(await send("POST", `/v2/memories/${memory.id}/undo`), 409)
  expect(refused.error).toMatchObject({ code: "conflict", field: "memory_id", retryable: false })
})

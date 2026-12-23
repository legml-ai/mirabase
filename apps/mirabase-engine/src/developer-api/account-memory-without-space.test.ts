import { afterEach, beforeEach, expect, test } from "vitest"

import type { Capability } from "../access/auth/index.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Account memory belongs to a person, not to a Space: someone who owns none can save it. People are added through
// `POST /v2/principals`, as the console's Members page does, so they start without a Space. Real routes, a real database.

const TEXT = "I prefer short answers"
const PERSON: readonly Capability[] = ["knowledge:read", "knowledge:write", "memory:confirm"]

type Json = Record<string, unknown>
type Answer = { readonly status: number; readonly body: Json }
type Space = { readonly id: string; readonly is_default: boolean; readonly access_role: string }

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let owner: SeededApiKey

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  owner = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
})

afterEach(async () => {
  await fixture.close()
})

async function send(method: string, path: string, token: string, body?: unknown): Promise<Answer> {
  const response = await app.request(path, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: response.status, body: await response.json() as Json }
}

async function addPerson(capabilities: readonly Capability[] = PERSON): Promise<{ readonly id: string; readonly token: string }> {
  const created = await send("POST", "/v2/principals", owner.token, { kind: "human", grant_capabilities: capabilities })
  expect(created.status, JSON.stringify(created.body)).toBe(201)
  const id = String(created.body["id"])
  return { id, token: (await fixture.seedKey({ principalId: id, capabilities })).token }
}

const save = (token: string, text = TEXT): Promise<Answer> => send("POST", "/v2/memories", token, { scope: "account", kind: "preference", text })
const spacesOf = async (token: string): Promise<readonly Space[]> => (await send("GET", "/v2/spaces", token)).body["data"] as readonly Space[]
const memoriesOf = async (token: string): Promise<readonly string[]> =>
  ((await send("GET", "/v2/memories?scope=account", token)).body["data"] as readonly { readonly text: string }[]).map((memory) => memory.text).toSorted()

async function expectSaved(token: string, text = TEXT): Promise<void> {
  const saved = await save(token, text)
  expect(saved.status, JSON.stringify(saved.body)).toBe(201)
  expect(saved.body).toMatchObject({ scope: "account", status: "confirmed", text })
}

test("a person who owns no Space saves account memories, sees only their own, and still owns no Space", async () => {
  const person = await addPerson()
  const other = await addPerson()
  await expectSaved(person.token)
  await expectSaved(person.token, "I work in Lyon")
  expect(await memoriesOf(person.token)).toEqual([TEXT, "I work in Lyon"].toSorted())
  expect(await memoriesOf(other.token)).toEqual([])
  expect(await memoriesOf(owner.token)).toEqual([])
  expect(await spacesOf(person.token)).toEqual([])
  expect((await send("GET", "/v2/spaces/default", person.token)).status).toBe(404)
})

test("two first memories saved at once are both kept", async () => {
  const person = await addPerson()
  await Promise.all([expectSaved(person.token, "One"), expectSaved(person.token, "Two")])
  expect(await memoriesOf(person.token)).toEqual(["One", "Two"])
})

test("an editor of someone else's Space saves one, and `default` still names that Space", async () => {
  const editor = await addPerson()
  expect((await send("PUT", `/v2/spaces/${TREE_SPACE}/members/${editor.id}`, owner.token, { role: "editor" })).status).toBe(200)
  const before = await spacesOf(editor.token)
  await expectSaved(editor.token)
  expect(await spacesOf(editor.token)).toEqual(before)
  expect((await send("GET", "/v2/spaces/default", editor.token)).body).toMatchObject({ id: TREE_SPACE, access_role: "editor" })
  expect(await memoriesOf(owner.token)).toEqual([])
})

test("a person who may create Spaces saves one before the first Space, which is then still their default", async () => {
  const creator = await addPerson([...PERSON, "knowledge:manage"])
  await expectSaved(creator.token)
  const first = await send("POST", "/v2/spaces", creator.token, { name: "first" })
  expect(first.status, JSON.stringify(first.body)).toBe(201)
  expect(first.body).toMatchObject({ is_default: true })
  expect((await send("POST", "/v2/spaces", creator.token, { name: "second" })).body).toMatchObject({ is_default: false })
  expect((await send("GET", "/v2/spaces/default", creator.token)).body).toMatchObject({ id: first.body["id"] })
  await expectSaved(creator.token, "I work in Lyon")
  expect(await memoriesOf(creator.token)).toEqual([TEXT, "I work in Lyon"].toSorted())
})

test("control: the owner of the default Space saves one as before, and an agent is still refused", async () => {
  const before = await spacesOf(owner.token)
  await expectSaved(owner.token)
  expect(await memoriesOf(owner.token)).toEqual([TEXT])
  expect(await spacesOf(owner.token)).toEqual(before)
  expect((await send("GET", "/v2/spaces/default", owner.token)).body).toMatchObject({ id: TREE_SPACE, is_default: true })

  const agent = await send("POST", "/v2/principals", owner.token, { kind: "agent", grant_capabilities: PERSON })
  const key = await fixture.seedKey({ principalId: String(agent.body["id"]), capabilities: PERSON })
  expect(await save(key.token)).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } })
})

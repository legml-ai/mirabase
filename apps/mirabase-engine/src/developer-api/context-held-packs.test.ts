import { afterEach, beforeEach, expect, test } from "vitest"

import { DeveloperContextResponseSchema, type DeveloperContextResponse } from "../cloud-api/resources/developer-retrieval-contract.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, fileUrl, type FileClient } from "./file-test-support.js"

// `have_pack_ids` on `POST /v2/retrieval/context`, through real routes, a real key and a real database: a passage that a
// named pack delivered in full is not sent again. The rule itself is tested in `context-router/held-passages.test.ts`.

const CONTEXT = "/v2/retrieval/context"
const TASK = "Who signs off the Quokka release and when does it ship?"
const PLAN = "# Quokka release plan\n\nThe Quokka release ships on Monday. Ada owns the release and signs it off.\n"

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
})

afterEach(async () => {
  await fixture.close()
})

function post(body: unknown, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(CONTEXT, { method: "POST", headers: keyHeaders(token), body: JSON.stringify(body) }))
}

async function ask(body: Readonly<Record<string, unknown>> = {}, token?: string): Promise<DeveloperContextResponse> {
  const response = await post({ task: TASK, render: "compact", ...body }, token)
  expect(response.status, await response.clone().text()).toBe(200)
  return DeveloperContextResponseSchema.parse(await response.json())
}

async function writeRelease(): Promise<void> {
  await files.write("/release/plan.md", PLAN)
  await files.write("/release/rollback.md", "# Quokka rollback\n\nTo roll back the Quokka release, deploy version 1.4 again. Lin is on call for the release.\n")
  await files.write("/release/budget.md", "# Quokka budget\n\nThe Quokka release has a budget of two days of testing.\n")
  await processUntilIdle(fixture.engine)
}

const paths = (list: readonly { readonly path?: string | undefined }[] | undefined): readonly (string | undefined)[] => (list ?? []).map(({ path }) => path).toSorted()
const inFull = (pack: DeveloperContextResponse) => pack.items.filter((item) => item.detail === "full")
const heldRules = (pack: DeveloperContextResponse): readonly string[] => pack.route.rules_fired.filter((rule) => rule.startsWith("held:"))

test("the second ask is cheaper than the first: what the caller has is named, not sent", async () => {
  await writeRelease()
  const first = await ask()
  expect(paths(inFull(first))).toEqual(["/release/budget.md", "/release/plan.md", "/release/rollback.md"])
  expect(first.held).toBeUndefined()

  const second = await ask({ have_pack_ids: [first.pack_id] })
  expect(second.tokens_used).toBeLessThan(first.tokens_used / 2)
  expect(second.items).toEqual([])
  expect(second.omitted.held).toBe(3)
  expect(second.held?.map(({ pack_id, citation_id }) => `${pack_id} ${citation_id}`).toSorted())
    .toEqual(first.items.map(({ citation_id }) => `${first.pack_id} ${citation_id}`).toSorted())
  expect(second.route.sources.find(({ source }) => source === "knowledge")?.why).toBe("already_held")

  // The model is told where to look, and the line is paid for.
  const plan = first.items.find(({ path }) => path === "/release/plan.md")
  expect(second.rendered?.text).toContain("Still relevant from earlier packs: ")
  expect(second.rendered?.text).toContain(`[${String(plan?.citation_id)}] /release/plan.md`)
  expect(second.rendered?.text).not.toContain("Nothing relevant was found.")
  expect(second.rendered?.tokens).toBe(second.tokens_used)

  // The same request gives the same text, and nothing is remembered for a caller that names no pack.
  expect((await ask({ have_pack_ids: [first.pack_id] })).rendered?.text).toBe(second.rendered?.text)
  expect((await ask()).rendered?.text).toBe(first.rendered?.text)
})

test("a file that changed is sent again in its new version; the others stay held", async () => {
  await writeRelease()
  const first = await ask()
  await files.write("/release/plan.md", PLAN.replace("Monday", "Tuesday"))

  const pending = await ask({ have_pack_ids: [first.pack_id] })
  expect(pending.items.map(({ path, freshness }) => [path, freshness])).toEqual([["/release/plan.md", "pending_index"]])
  expect(pending.items[0]?.text).toContain("Tuesday")

  await processUntilIdle(fixture.engine)
  const indexed = await ask({ have_pack_ids: [first.pack_id] })
  expect(paths(indexed.items)).toEqual(["/release/plan.md"])
  expect(indexed.items[0]?.text).toContain("Tuesday")
  expect(paths(indexed.held)).toEqual(["/release/budget.md", "/release/rollback.md"])

  const both = await ask({ have_pack_ids: [first.pack_id, indexed.pack_id] })
  expect(both.items).toEqual([])
  expect(both.held?.find(({ path }) => path === "/release/plan.md")?.pack_id).toBe(indexed.pack_id)
})

test("a pointer does not count as seen: it stays a pointer for the same task, and comes in full when a task is about it", async () => {
  const areas = ["login", "payments", "search", "exports", "invites", "emails", "history", "phones"]
  for (const area of areas) await files.write(`/checks/${area}.md`, `# Quokka check: ${area}\n\nBefore the Quokka release ships, the ${area} team signs off its own part.\n`)
  await processUntilIdle(fixture.engine)

  const first = await ask()
  const pointer = first.items.find(({ detail }) => detail === "pointer")
  if (pointer === undefined) throw new Error("need a pointer")

  const again = await ask({ have_pack_ids: [first.pack_id] })
  expect(inFull(again)).toEqual([])
  expect(paths(again.held)).toEqual(paths(inFull(first)))
  expect(paths(again.items)).toEqual(paths(first.items.filter(({ detail }) => detail === "pointer")))
  expect(again.tokens_used).toBeLessThan(first.tokens_used)

  const area = areas.find((name) => pointer.path === `/checks/${name}.md`)
  const about = await ask({ task: `What does the ${String(area)} team sign off before the Quokka release ships?`, have_pack_ids: [first.pack_id, again.pack_id] })
  expect(paths(inFull(about))).toContain(pointer.path)
  const before = new Set(paths(inFull(first)))
  expect(paths(inFull(about)).filter((path) => before.has(path))).toEqual([])
})

test("a pack that is unknown, someone else's or built for an answer looks the same: a whole pack and a count", async () => {
  await writeRelease()
  const first = await ask()
  const foreign = await ask()
  await fixture.admin.query("UPDATE recall_traces SET principal_id = 'principal-carol' WHERE id = $1", [foreign.pack_id])
  const answered = await ask()
  await fixture.admin.query("UPDATE recall_traces SET retrieval = retrieval::jsonb || '{\"answer\": true}'::jsonb WHERE id = $1", [answered.pack_id])

  for (const id of ["trc_missing", foreign.pack_id, answered.pack_id]) {
    const pack = await ask({ have_pack_ids: [id] })
    expect(pack.rendered?.text).toBe(first.rendered?.text)
    expect(pack.held).toBeUndefined()
    expect(heldRules(pack)).toEqual(["held:unknown_packs:1"])
  }
  // One bad id does not spoil the good one.
  const mixed = await ask({ have_pack_ids: [first.pack_id, "trc_missing", foreign.pack_id] })
  expect(mixed.items).toEqual([])
  expect(heldRules(mixed)).toEqual(["held:unknown_packs:2"])
})

test("a key with a metadata scope can name only the packs it built itself", async () => {
  const written = await app.request(fileUrl("/release/plan.md", `&metadata=${encodeURIComponent(JSON.stringify({ customer: "bob" }))}`), {
    method: "PUT", headers: keyHeaders(admin.token, { "content-type": "text/markdown" }), body: PLAN,
  })
  expect(written.status, await written.clone().text()).toBe(201)
  await processUntilIdle(fixture.engine)
  const scoped = await fixture.seedKey({ principalId: "principal-alice" })
  await fixture.admin.query("UPDATE api_keys SET metadata_scope = '[[\"customer=bob\"]]'::jsonb WHERE id = $1", [scoped.id])

  const byAnotherKey = await ask()
  const own = await ask({ have_pack_ids: [byAnotherKey.pack_id] }, scoped.token)
  expect(paths(own.items)).toEqual(["/release/plan.md"])
  expect(heldRules(own)).toEqual(["held:unknown_packs:1"])

  const next = await ask({ have_pack_ids: [own.pack_id] }, scoped.token)
  expect(next.items).toEqual([])
  expect(heldRules(next)).toEqual([])
})

test("the trace keeps where the text was, never the text", async () => {
  await writeRelease()
  const first = await ask()
  const row = (await fixture.admin.query<{ readonly citations: readonly { readonly sent?: unknown }[] }>(
    "SELECT citations FROM recall_traces WHERE id = $1", [first.pack_id])).rows[0]
  expect(row?.citations.map(({ sent }) => sent)).toEqual(first.items.map(() => ({ start: expect.any(Number), end: expect.any(Number) })))
  expect(JSON.stringify(row?.citations)).not.toContain("Quokka")
  const trace = await Promise.resolve(app.request(`/v2/retrieval/traces/${first.pack_id}`, { headers: keyHeaders(admin.token) }))
  expect(trace.status).toBe(200)
  expect(await trace.text()).not.toContain("\"sent\"")
})

test("at most 20 packs", async () => {
  const ids = Array.from({ length: 21 }, (_, index) => `trc_${String(index)}`)
  expect((await post({ task: TASK, have_pack_ids: ids })).status).toBe(422)
  expect((await post({ task: TASK, have_pack_ids: ids.slice(0, 20) })).status).toBe(200)
})

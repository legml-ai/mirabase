import { describe, expect, test } from "vitest"

import type { EntryPath } from "../../paths/resolve.js"
import type { ChunkHit } from "../chunk-hit.js"
import type { EvidenceLedger } from "../evidence-ledger.js"
import type { FreshTextHit } from "../fresh-text.js"
import { assembleContextPack, type AssembleInput, type RoutedContext, type RoutedItem } from "./assemble.js"
import { renderCompactContext } from "./compact-render.js"
import { WHOLE_TEXT, withoutWholeTextWhereMasked } from "./graded-detail.js"
import { assembleWithoutHeld, sentTextOf, type HeldCitation } from "./held-passages.js"
import { ITEM_ORIGIN } from "./item-origin.js"
import { planContext, type ContextPlanInput } from "./plan.js"

// The rule behind `have_pack_ids`, without a database. The route is tested in `developer-api/context-held-packs.test.ts`.

const TASK = "When does the Quokka release ship?"

/** A file cut into one chunk per paragraph (ASCII, so bytes and characters agree). */
function file(id: string, paragraphs: readonly string[], extra: Partial<ChunkHit> = {}): readonly ChunkHit[] {
  const content = paragraphs.join("\n\n")
  return paragraphs.map((text, seq): ChunkHit => {
    const charStart = content.indexOf(text)
    return {
      chunk_id: `chk-${id}-${String(seq)}`, entry_id: `ent-${id}`, version_id: `ver-${id}`, seq, text, title: id,
      source_type: "file", source_id: null, space_id: "col-a", tier: "knowledge", content_role: null, user_relation: null,
      relation_reason: null, score: 0.9,
      locator: { charStart, charEnd: charStart + text.length, page: null, startMs: null, endMs: null, modality: "text", dom: null, region: null },
      context: { content, meta: {}, currentVersionId: `ver-${id}`, supersededBy: null, canonicalUrl: null, folderIds: [], grantId: null },
      ...extra,
    }
  })
}

function inputOf(hits: readonly ChunkHit[], overrides: Partial<AssembleInput> = {}, planned: Partial<ContextPlanInput> = {}): AssembleInput {
  const task = overrides.task ?? TASK
  return {
    plan: planContext({ task, capabilities: { agentCaller: false }, allowedSpaces: ["col-a"], purpose: "task", metering: "compact", ...planned }),
    task, packId: "trc_next", hits, taskChunkIds: new Set(hits.map((hit) => hit.chunk_id)), pinnedChunkIds: new Set(), namedEntryIds: new Set(),
    changes: new Map(), skills: new Map(), profileChunkIds: new Set(), fresh: [],
    paths: new Map(hits.map((hit) => [hit.entry_id, { path: `/${String(hit.title)}.md` } as EntryPath])),
    memoryView: undefined, rerankMinScore: 0.1, rerankApplied: true, floorRemoved: 0, partial: false, ledger: undefined,
    ...overrides,
  }
}

/** What a pack leaves on record, as `readHeldPacks` gives it back. */
function recordOf(pack: RoutedContext, packId = "trc_first"): readonly HeldCitation[] {
  return pack.items.flatMap((item) => {
    const sent = sentTextOf(item)
    return sent === undefined ? [] : [{ packId, citationId: item.citation_id, entryId: item.entry_id, versionId: item.version_id, sent }]
  })
}

/** The caller holds the whole file. */
const wholeFile = (id: string): HeldCitation => ({ packId: "trc_first", citationId: "c1", entryId: `ent-${id}`, versionId: `ver-${id}`, sent: { start: 0, end: 100_000 } })
const textsOf = (pack: RoutedContext): readonly string[] => pack.items.map((item) => item.text)

const PLAN = file("plan", ["The Quokka release ships on Monday.", "Ada owns the Quokka release and signs it off."])
const BUDGET = file("budget", ["The Quokka release has two days of testing."])

describe("what an item leaves on record", () => {
  const origin = { versionId: "ver-plan", chunkIds: ["chk-plan-0"], factIds: [], textOffset: { start: 0, end: 35 } }
  const full: RoutedItem = { entry_id: "ent-plan", version_id: "ver-plan", title: "plan", text: "The Quokka release ships on Monday.", citation_id: "c1", source: "knowledge", detail: "full", [ITEM_ORIGIN]: origin }

  test("a passage delivered in full: where it was", () => {
    expect(sentTextOf(full)).toEqual({ start: 0, end: 35 })
  })

  test("a pointer, a card, an excerpt with gaps and changed text: nothing", () => {
    expect(sentTextOf({ ...full, detail: "pointer" })).toBeUndefined()
    expect(sentTextOf({ ...full, detail: "card" })).toBeUndefined()
    expect(sentTextOf({ ...full, [WHOLE_TEXT]: `${full.text} More of it.` })).toBeUndefined()
    const { [ITEM_ORIGIN]: _origin, ...rewritten } = full
    expect(sentTextOf(rewritten)).toBeUndefined()
  })

  test("text that is not indexed yet: a hash that ignores line breaks", () => {
    const fresh = { ...full, freshness: "pending_index" as const }
    expect(sentTextOf(fresh)).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{32}$/u) })
    expect(sentTextOf({ ...fresh, text: full.text.replaceAll(" ", "\n") })).toEqual(sentTextOf(fresh))
    expect(sentTextOf({ ...fresh, text: "Something else." })).not.toEqual(sentTextOf(fresh))
  })
})

describe("what is left out", () => {
  test("no packs named: the same pack as before", () => {
    const input = inputOf([...PLAN, ...BUDGET])
    expect(assembleWithoutHeld(input, []).context).toEqual(assembleContextPack(input))
  })

  test("a passage already sent goes, the paragraph next to it that was not sent stays", () => {
    const first = assembleWithoutHeld(inputOf(PLAN.slice(0, 1)), []).context
    expect(textsOf(first)).toEqual(["The Quokka release ships on Monday."])
    const next = assembleWithoutHeld(inputOf([...PLAN, ...BUDGET]), recordOf(first))
    expect(textsOf(next.context).toSorted()).toEqual(["Ada owns the Quokka release and signs it off.", "The Quokka release has two days of testing."])
    expect(next.context.held).toEqual([{ pack_id: "trc_first", citation_id: "c1", path: "/plan.md" }])
    expect(next.context.omitted.held).toBe(1)
    expect(next.heldItems.map((item) => item.text)).toEqual(["The Quokka release ships on Monday."])
  })

  test("a passage of which only a part was sent is sent whole", () => {
    const partly: HeldCitation = { ...wholeFile("budget"), sent: { start: 0, end: 10 } }
    const next = assembleWithoutHeld(inputOf(BUDGET), [partly]).context
    expect(textsOf(next)).toEqual(["The Quokka release has two days of testing."])
    expect(next.held).toBeUndefined()
    expect(next.omitted).not.toHaveProperty("held")
  })

  test("a long passage that the budget cuts to the same part again is not repeated", () => {
    const long = file("long", [Array.from({ length: 200 }, (_, index) => `The Quokka release has step number ${String(index)}.`).join(" ")])
    const input = inputOf(long, {}, { budgetTokens: 500 })
    const first = assembleWithoutHeld(input, []).context
    expect(first.items[0]?.text.length).toBeLessThan(long[0]?.text.length ?? 0)
    const next = assembleWithoutHeld(input, recordOf(first)).context
    expect(next.items).toEqual([])
    expect(next.omitted.held).toBe(1)
  })

  test("a held file does not come back as a recent change", () => {
    const pinned = PLAN[1]
    if (pinned === undefined) throw new Error("need two chunks")
    const input = inputOf(PLAN, {
      taskChunkIds: new Set(["chk-plan-0"]), pinnedChunkIds: new Set([pinned.chunk_id]), rerankApplied: false,
      changes: new Map([["ent-plan", { op: "update", at: "2026-12-23T00:00:00Z" }]]), hits: PLAN.map((hit) => ({ ...hit, ftsMatch: true })),
    })
    expect(assembleWithoutHeld(input, []).context.items.map((item) => item.source)).toEqual(["knowledge"])
    expect(assembleWithoutHeld(input, [{ ...wholeFile("plan"), sent: { start: 0, end: 35 } }]).context.items).toEqual([])
  })

  test("text that is not indexed yet is held by its words, and still hides the version before it", () => {
    const fresh: FreshTextHit = {
      entryId: "ent-plan", versionId: "ver-plan-2", spaceId: "col-a", sourceType: "file", title: "plan", text: "The Quokka release ships on Tuesday.",
      score: 1, ftsMatch: true, ftsStrong: true, freshness: "pending_index",
    }
    const input = inputOf(PLAN, { fresh: [fresh] })
    const first = assembleWithoutHeld(input, []).context
    expect(textsOf(first)).toEqual(["The Quokka release ships on Tuesday."])
    const next = assembleWithoutHeld(input, recordOf(first)).context
    expect(next.items).toEqual([])
    expect(next.held).toEqual([{ pack_id: "trc_first", citation_id: "c1", path: "/plan.md" }])
    const changed = assembleWithoutHeld(inputOf(PLAN, { fresh: [{ ...fresh, versionId: "ver-plan-3", text: "The Quokka release ships on Friday." }] }), recordOf(first)).context
    expect(textsOf(changed)).toEqual(["The Quokka release ships on Friday."])
  })

  test("what ranked below a held passage does not move up into its place, so a later ask costs less", () => {
    const hits = Array.from({ length: 12 }, (_, index) => file(`note-${String(index)}`, [
      `The Quokka release has note ${String(index)}. ${`Team ${String(index)} wrote it down for later. `.repeat(12).trim()}`,
    ], { score: 1 - index / 100 })).flat()
    const input = inputOf(hits)
    const first = assembleWithoutHeld(input, []).context
    const full = first.items.filter((item) => item.detail === "full")
    const pointers = first.items.filter((item) => item.detail === "pointer").map((item) => item.entry_id)
    expect(full).toHaveLength(input.plan.fullItems)
    expect(pointers.length).toBeGreaterThan(0)
    const next = assembleWithoutHeld(input, recordOf(first)).context
    expect(next.items.filter((item) => item.detail === "full")).toEqual([])
    // Nor do more pointers come: a pack without excerpts would otherwise have more slots for them.
    expect(next.items.map((item) => item.entry_id)).toEqual(pointers)
    expect(next.held?.map((name) => name.citation_id)).toEqual(full.map((item) => item.citation_id))
    expect(next.tokens_used).toBeLessThan(first.tokens_used)
  })

  test("where the budget had cut the pack, the free tokens go to passages the caller has not seen", () => {
    const hits = Array.from({ length: 12 }, (_, index) => file(`note-${String(index)}`, [
      `The Quokka release has note ${String(index)}. ${`Team ${String(index)} wrote it down for later. `.repeat(12).trim()}`,
    ], { score: 1 - index / 100 })).flat()
    const input = inputOf(hits, {}, { detail: "full", budgetTokens: 800 })
    const first = assembleWithoutHeld(input, []).context
    expect(first.items.length).toBeGreaterThan(0)
    expect(first.items.length).toBeLessThan(hits.length)
    const next = assembleWithoutHeld(input, recordOf(first)).context
    // The last passage of the first pack was cut to fit: only a part of it was sent, so it may come again, longer.
    const lengthIn = (pack: RoutedContext, id: string): number => pack.items.find((item) => item.entry_id === id)?.text.length ?? 0
    const whole = first.items.filter((item) => hits.some((hit) => hit.entry_id === item.entry_id && hit.text === item.text)).map((item) => item.entry_id)
    expect(whole.length).toBeGreaterThan(0)
    expect(next.items.filter((item) => whole.includes(item.entry_id))).toEqual([])
    for (const item of next.items) expect(item.text.length).toBeGreaterThan(lengthIn(first, item.entry_id))
    expect(next.items.some((item) => lengthIn(first, item.entry_id) === 0)).toBe(true)
    expect(next.tokens_used).toBeLessThanOrEqual(next.budget_tokens)
  })

  test("naming many held passages stays small: the best are named, the rest counted, and the budget holds", () => {
    const hits = Array.from({ length: 60 }, (_, index) => file(`notes-about-the-quokka-release-${String(index)}`, [`The Quokka release has note ${String(index)}.`], { score: 1 - index / 100 })).flat()
    const record = hits.map((hit, index): HeldCitation => ({ ...wholeFile(String(hit.title)), citationId: `c${String(index + 1)}` }))
    const input = inputOf([...hits, ...BUDGET], {}, { detail: "full", budgetTokens: 8_000 })
    const next = assembleWithoutHeld(input, record).context
    const named = next.held ?? []
    expect(textsOf(next)).toEqual(["The Quokka release has two days of testing."])
    expect(next.omitted.held).toBe(60)
    expect(named.length).toBeGreaterThan(0)
    expect(named.length).toBeLessThan(60)
    expect(named.map((name) => name.citation_id)).toEqual(record.slice(0, named.length).map(({ citationId }) => citationId))
    expect(renderCompactContext(next)).toContain(`; ${String(60 - named.length)} more\n`)
    expect(next.tokens_used).toBeLessThan(300)
    expect(next.tokens_used).toBeLessThanOrEqual(next.budget_tokens)
  })
})

describe("sent again although the caller has the text", () => {
  const held = [wholeFile("plan"), wholeFile("budget")]
  const sentAgain = (input: AssembleInput): readonly string[] => assembleWithoutHeld(input, held).context.items.map((item) => item.entry_id).toSorted()

  test("control: without a reason, neither is", () => {
    expect(sentAgain(inputOf([...PLAN, ...BUDGET]))).toEqual([])
  })

  test("it is an older version now", () => {
    const older = PLAN.map((hit) => ({ ...hit, context: { ...hit.context!, currentVersionId: "ver-plan-2" } }))
    expect(sentAgain(inputOf([...older, ...BUDGET]))).toEqual(["ent-plan"])
  })

  test("it conflicts with another passage: both ends are sent", () => {
    const ledger = { qualifying: [], excluded: [], conflictPairs: [["chk-plan-0", "chk-budget-0"]] } as unknown as EvidenceLedger
    expect(sentAgain(inputOf([...PLAN.slice(0, 1), ...BUDGET], { ledger }))).toEqual(["ent-budget", "ent-plan"])
  })

  test("the memory on it has ended", () => {
    const factMemories = new Map([["chk-budget-0", { id: "mem_1", kind: "fact", text: "Testing takes two days." }]])
    expect(sentAgain(inputOf([...PLAN, ...BUDGET], { factMemories }))).toEqual([])
    expect(sentAgain(inputOf([...PLAN, ...BUDGET], { factMemories, endedMemoryIds: new Set(["mem_1"]) }))).toEqual(["ent-budget"])
  })

  test("a forget request covers a sentence of it since", () => {
    // As the router masks: an item whose text changed loses its origin.
    const maskItems = (items: readonly RoutedItem[]): RoutedItem[] =>
      withoutWholeTextWhereMasked(items, items.map((item) => ({ ...item, text: item.text.replace("two days", "[removed]") })))
    const next = assembleWithoutHeld(inputOf([...PLAN, ...BUDGET], { maskItems }), held).context
    expect(textsOf(next)).toEqual(["The Quokka release has [removed] of testing."])
  })

  test("a newer source states another value: the old and the new one are sent together", () => {
    const task = "What is the current cache TTL?"
    const old = file("plan", ["The cache TTL is 300 seconds."])
    const now = file("budget", ["The cache TTL is 120 seconds."])
    const times = new Map([
      ["ver-plan", { occurred_at: "2026-01-05T00:00:00Z", modified_at: "2026-12-01T00:00:00Z" }],
      ["ver-budget", { occurred_at: "2026-12-05T00:00:00Z", modified_at: "2026-12-05T00:00:00Z" }],
    ])
    expect(sentAgain(inputOf([...old, ...now], { task }))).toEqual([])
    expect(sentAgain(inputOf([...old, ...now], { task, times }))).toEqual(["ent-budget", "ent-plan"])
  })

  test("table rows, which are cut for the question", () => {
    const evidence = { locators: [{ type: "table_cell" }] } as unknown as NonNullable<ChunkHit["evidence"]>
    expect(sentAgain(inputOf([...PLAN, ...BUDGET.map((hit) => ({ ...hit, evidence }))]))).toEqual(["ent-budget"])
  })
})

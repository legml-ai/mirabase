import { createHash } from "node:crypto"

import { countContextTokens } from "../../adapters/context-tokenizer.js"
import type { ChunkHit } from "../chunk-hit.js"
import { contextPassages, type ContextPassage } from "../context-passages.js"
import { contextSourceIndex } from "../context-source-index.js"
import { assembleContextPack, offeredFresh, offeredPassages, PASSAGE_SOURCES, type AssembleInput, type RoutedContext, type RoutedItem } from "./assemble.js"
import { heldLine } from "./compact-render.js"
import { needTerms } from "./coverage.js"
import { markSuperseded, pointerSlots, wholeTextOf, type WHOLE_TEXT } from "./graded-detail.js"
import { ITEM_ORIGIN, originOf } from "./item-origin.js"

/**
 * Passages the caller already holds (`have_pack_ids`): the packs it names are resolved to what they delivered, and a
 * passage that lies inside text one of them delivered in full is left out. The caller gets the pack it would have got
 * without naming any, minus what it holds (`placesOf`).
 *
 * Leaving out something the caller never saw costs a wrong answer, sending twice costs tokens. So a passage is sent
 * whenever it is not certain that the caller has it, and also when the pack would say something about it that the
 * earlier one did not: an older version, a conflict, a newer source, a memory that ended, a sentence masked since.
 */

/** The text an item delivered in full: a range of its version in code points, or a hash when the version had no index. */
export type SentText = { readonly start: number; readonly end: number } | { readonly hash: string }

/** One citation of a pack the caller holds. */
export type HeldCitation = {
  readonly packId: string
  readonly citationId: string
  readonly entryId: string
  readonly versionId: string
  readonly sent: SentText
}

/** A passage left out: the pack and the citation that delivered it, and the origin its label showed there. */
export type HeldPassage = {
  readonly pack_id: string
  readonly citation_id: string
  readonly path?: string
  readonly url?: string
  readonly title?: string
}

export type HeldBack = {
  /** The ones the pack names, best first, within `HELD_NAMES_SHARE` of the budget. */
  readonly named: readonly HeldPassage[]
  /** How many of the passages the pack would have shown were left out, named or not. */
  readonly count: number
  /** The passages left out, as items. In-process only: they still answer a need of the task (`coverage.ts`). */
  readonly items: readonly RoutedItem[]
}

/** Most of the budget, and most tokens, that naming the held passages may take. The rest are only counted. */
const HELD_NAMES_SHARE = 0.1
const HELD_NAMES_MAX_TOKENS = 200

/** Whitespace is ignored: text that is not indexed yet comes back on one line (`makeSnippet`). */
function hashOf(text: string): string {
  return createHash("sha256").update(text.replace(/\s+/gu, " ").trim(), "utf8").digest("hex").slice(0, 32)
}

/**
 * What a delivered item leaves on record, or nothing when it did not deliver its passage in full: a pointer, a card, an
 * excerpt with gaps, and an item without an origin (a table, a computed result, text a hook or a forget request changed).
 */
export function sentTextOf(
  item: Pick<RoutedItem, "text" | "detail" | "freshness" | typeof WHOLE_TEXT | typeof ITEM_ORIGIN>,
): SentText | undefined {
  if (item.detail !== "full") return undefined
  if (item.freshness !== undefined) return { hash: hashOf(item.text) }
  return wholeTextOf(item) === item.text ? originOf(item)?.textOffset : undefined
}

type Range = { readonly start: number; readonly end: number }
type Holder = (item: Pick<RoutedItem, "entry_id" | "version_id" | "text">, range: Range | undefined) => HeldCitation | undefined

function holderOf(citations: readonly HeldCitation[]): Holder {
  const byVersion = Map.groupBy(citations, (citation) => `${citation.entryId}\0${citation.versionId}`)
  return (item, range) => byVersion.get(`${item.entry_id}\0${item.version_id}`)?.find(({ sent }) => "hash" in sent
    ? sent.hash === hashOf(item.text)
    : range !== undefined && sent.start <= range.start && range.end <= sent.end)
}

/** Where a passage is in its version, in code points, as `contextLocations` records it for a packed item. */
function rangeOf({ hit, text, start }: ContextPassage): Range | undefined {
  if (start === undefined || hit.context === undefined) return undefined
  const index = contextSourceIndex(hit.context)
  return { start: index.codePointAt(start), end: index.codePointAt(start + text.trimEnd().length) }
}

type Held = { readonly item: RoutedItem; readonly by: HeldCitation; readonly chunkIds: readonly string[]; readonly score: number }

/**
 * Chunks that are sent even when the caller holds their text: table rows and totals, which are cut for the question,
 * and chunks about which the pack says more than their text.
 */
function alwaysSent(input: AssembleInput): (hit: ChunkHit) => boolean {
  const chunks = new Set([
    ...(input.ledger?.conflictPairs ?? []).flat(),
    ...(input.ledger?.excluded ?? []).flatMap((item) => item.reason === "stale_or_superseded" ? [item.chunkId] : []),
    ...(input.wholeSheets ?? []).flatMap((option) => [option.hit.chunk_id, ...option.covers]),
    ...(input.computedTables ?? []).map((option) => option.hit.chunk_id),
  ])
  return (hit) => {
    const memory = input.factMemories?.get(hit.chunk_id)
    return chunks.has(hit.chunk_id) || hit.context?.currentVersionId !== hit.version_id
      || hit.context.staleSources === true || hit.context.supersededBy != null
      || hit.evidence?.locators.some((locator) => locator.type === "table_cell" || locator.type === "table-cell") === true
      || (memory !== undefined && input.endedMemoryIds?.has(memory.id) === true)
  }
}

/** The held passages among the candidates, before anything is packed. */
function heldCandidates(input: AssembleInput, holder: Holder): readonly Held[] {
  const always = alwaysSent(input)
  const offered = offeredPassages(input)
  const passages = contextPassages(offered.map(({ hit }) => hit))
  const candidates = [
    ...offered.map(({ hit, item }, index) => {
      const passage = passages[index] ?? { hit, text: hit.text }
      const chunkIds = [hit.chunk_id]
      const whole: RoutedItem = { ...item, text: passage.text, [ITEM_ORIGIN]: { versionId: hit.version_id, chunkIds, factIds: [] } }
      return { item: whole, chunkIds, score: hit.score, by: always(hit) ? undefined : holder(whole, rangeOf(passage)) }
    }),
    ...offeredFresh(input).map((item) => ({ item, chunkIds: [], score: Infinity, by: holder(item, undefined) })),
  ].map((candidate, index) => ({ ...candidate, item: { ...candidate.item, citation_id: `c${String(index + 1)}` } }))
  if (candidates.every(({ by }) => by === undefined)) return []
  const items = candidates.map(({ item }) => item)
  const masked = input.maskItems?.(items) ?? items
  // Both ends of a "newer source" note are sent: the caller has to see which of the two values is the old one.
  const compared = new Set((input.plan.time === "current" ? markSuperseded(items, input.task, needTerms(input.task)) : [])
    .flatMap((item) => item.newer_source === undefined ? [] : [item.citation_id, item.newer_source]))
  return candidates.flatMap(({ by, ...candidate }, index) =>
    by === undefined || compared.has(candidate.item.citation_id) || masked[index]?.text !== candidate.item.text ? [] : [{ ...candidate, by }])
}

const WARNINGS: ReadonlySet<string> = new Set(["stale", "superseded", "conflict"])

/**
 * Items of a finished pack that repeat held text all the same: the candidate was longer than what the caller holds, but
 * the budget cut it to the same part again.
 */
function heldItems(items: readonly RoutedItem[], holder: Holder): readonly Held[] {
  const pointedAt = new Set(items.flatMap((item) => [
    ...(item.newer_source === undefined ? [] : [item.newer_source]),
    ...(item.flags ?? []).flatMap((flag) => flag.type === "conflict" ? [flag.citation_id] : []),
  ]))
  return items.flatMap((item) => {
    const origin = originOf(item)
    if (origin === undefined || !PASSAGE_SOURCES.includes(item.source) || item.is_current_version === false
        || item.newer_source !== undefined || pointedAt.has(item.citation_id) || item.flags?.some((flag) => WARNINGS.has(flag.type)) === true) return []
    const by = holder(item, origin.textOffset)
    return by === undefined ? [] : [{ item, by, chunkIds: origin.chunkIds, score: Infinity }]
  })
}

/** Like the label of an item in the compact text: its path, else its URL, else its title. */
function nameOf({ item, by }: Held): HeldPassage {
  const origin = item.path !== undefined ? { path: item.path } : item.url !== undefined ? { url: item.url }
    : { title: item.title === "" ? item.entry_id : item.title }
  return { pack_id: by.packId, citation_id: by.citationId, ...origin }
}

function namesTokens(plan: AssembleInput["plan"], names: readonly HeldPassage[], count: number): number {
  return countContextTokens(plan.metering === "compact" ? heldLine(names, count) : JSON.stringify(names))
}

/** Several chunks can lie in one citation: a citation is named and counted once. */
function heldBack(held: readonly Held[], plan: AssembleInput["plan"]): Omit<HeldBack, "items"> {
  const best = held.toSorted((left, right) => left.score === right.score ? 0 : right.score - left.score)
  const names = [...new Map(best.toReversed().map((one) => [`${one.by.packId}\0${one.by.citationId}`, nameOf(one)])).values()].toReversed()
  const room = Math.min(HELD_NAMES_MAX_TOKENS, Math.floor(plan.budgetTokens * HELD_NAMES_SHARE))
  let named = names
  while (named.length > 0 && namesTokens(plan, named, names.length) > room) named = named.slice(0, -1)
  return { named, count: names.length }
}

/**
 * The places the held passages have in `usual`, the pack built without `have_pack_ids`. Only the ones it shows are named.
 * Each keeps its slot, so what ranked below a passage shown in full stays a pointer and no further pointers come: if the
 * slots were given away, every ask would be filled up with the next best passages and a session would cost more than before. Tokens
 * are not kept: where the budget and not the slots had cut the pack, they go to the next passages.
 */
function placesOf(held: readonly Held[], usual: RoutedContext, plan: AssembleInput["plan"]): {
  readonly shown: readonly Held[]
  readonly fullItems: number
  readonly wholeItems: number
  readonly maxPointers: number
} {
  const chunks = new Set(held.flatMap(({ chunkIds }) => chunkIds))
  const fresh = new Set(held.flatMap(({ item }) => item.freshness === undefined ? [] : [item.entry_id]))
  const shows = (item: RoutedItem, { item: passage, chunkIds }: Held): boolean => {
    if (item.entry_id !== passage.entry_id || item.version_id !== passage.version_id) return false
    // A pointer to a passage the budget cut, and a card, have no origin; there is one per entry.
    const ids = originOf(item)?.chunkIds
    return ids === undefined || chunkIds.some((id) => ids.includes(id))
  }
  const isHeld = (item: RoutedItem): boolean => {
    if (item.freshness !== undefined) return fresh.has(item.entry_id)
    const ids = originOf(item)?.chunkIds
    return ids === undefined ? item.detail !== "full" && held.some((one) => shows(item, one)) : ids.every((id) => chunks.has(id))
  }
  const brief = usual.items.filter((item) => item.detail === "pointer" || item.detail === "card")
  const full = usual.items.filter((item) => item.detail === "full" && PASSAGE_SOURCES.includes(item.source))
  return {
    shown: held.filter((one) => usual.items.some((item) => shows(item, one))),
    fullItems: Math.max(0, plan.fullItems - full.filter(isHeld).length),
    wholeItems: Math.max(0, plan.wholeItems - full.slice(0, plan.wholeItems).filter(isHeld).length),
    maxPointers: Math.max(0, pointerSlots(plan, usual.items) - brief.filter(isHeld).length),
  }
}

/** The same input without the held passages, with room set aside for naming them. */
function without(input: AssembleInput, held: readonly Held[], usual: RoutedContext): AssembleInput {
  const chunks = new Set(held.flatMap(({ chunkIds }) => chunkIds))
  const entries = new Set(held.map(({ item }) => item.entry_id))
  const fresh = new Set(held.flatMap(({ item }) => item.freshness === undefined ? [] : [item.entry_id]))
  const offered = new Set(offeredPassages(input).map(({ hit }) => hit.chunk_id))
  const { shown, ...places } = placesOf(held, usual, input.plan)
  const back = { ...heldBack(shown, input.plan), items: held.map(({ item }) => item) }
  const naming = back.count === 0 ? 0 : namesTokens(input.plan, back.named, back.count)
  return {
    ...input,
    plan: { ...input.plan, ...places, envelopeTokens: input.plan.envelopeTokens + naming },
    hits: input.hits.filter((hit) => !chunks.has(hit.chunk_id)
      // Chunks of the version before the one not indexed yet: that one hides them, and still does when it is held.
      && !fresh.has(hit.entry_id)
      // A file that has a passage for the task is not listed as a recent change too; that holds for a held passage.
      && !(entries.has(hit.entry_id) && !offered.has(hit.chunk_id) && input.changes.has(hit.entry_id) && input.pinnedChunkIds.has(hit.chunk_id))),
    fresh: input.fresh.filter((hit) => !fresh.has(hit.entryId)),
    held: back,
  }
}

/** Packs the input without the passages the caller holds. Without any, the pack is the one `assembleContextPack` gives. */
export function assembleWithoutHeld(
  input: AssembleInput, citations: readonly HeldCitation[],
): { readonly context: RoutedContext; readonly heldItems: readonly RoutedItem[] } {
  const holder = holderOf(citations)
  const usual = assembleContextPack(input)
  let held = citations.length === 0 ? [] : heldCandidates(input, holder)
  for (;;) {
    const context = held.length === 0 ? usual : assembleContextPack(without(input, held, usual))
    const known = new Set(held.flatMap(({ chunkIds }) => chunkIds))
    // Every round takes at least one more chunk out, so this ends.
    const repeated = heldItems(context.items, holder).filter(({ chunkIds }) => chunkIds.some((id) => !known.has(id)))
    if (repeated.length === 0) return { context, heldItems: held.map(({ item }) => item) }
    held = [...held, ...repeated]
  }
}

# Design: do not send an agent what it already has

For [issue #228](https://github.com/mirabase/mirabase/issues/228). It changes the public API, so upstream needs an accepted
RFC first ([GOVERNANCE.md](../../GOVERNANCE.md)). This note can serve as its draft.

## The problem

An agent asks for context many times in one session. Each pack is built on its own, so a passage the agent already has is
sent again, and paid for again.

## What the caller does

It names the packs it still has in its conversation:

```json
{ "task": "Who signs off the release?", "have_pack_ids": ["trc_1", "trc_2"] }
```

At most 20 ids. The server remembers nothing by itself: when the agent drops a pack from its conversation, it stops naming
it, and those passages can be sent again.

## What comes back

- `items` has only passages the agent does not have.
- `held` names what was left out and still fits the task, best first:
  `[{ "pack_id": "trc_1", "citation_id": "c1", "path": "/release/plan.md" }]`.
- `omitted.held` is how many passages this pack would have shown and left out because the agent has them. `held` can name
  fewer: the names may take a tenth of the budget, and at most 200 tokens.
- The prompt text gets one line with the same names, so the model knows to look back:
  `Still relevant from earlier packs: [c1] /release/plan.md`. The line counts in `tokens_used`.

Citation ids start again at `c1` in every pack, so the line gives the path as well. An agent that cites by number alone can
still mix up two packs. [#427](https://github.com/mirabase/mirabase/issues/427) (ids that name their source) would help.

The agent gets the pack it would have got, minus what it has. A held passage keeps its place in the order, so what ranked
below it stays a pointer, and no further pointers are added. Only where the budget had cut the pack do further passages take
the free tokens.

The issue proposes to give the whole place to the next candidates. We built that first and measured it: no passage came
twice, but every pack was filled up again with weaker passages, and the sessions cost more tokens than before. With the rule
above they cost 38% less ([session.mjs](session.mjs), development engine, offline `hash` embeddings):

| Four sessions, sixteen asks | As before | Freed place filled again | Place kept (this design) |
|---|---|---|---|
| Tokens | 7,016 | 7,773 (+11%) | 4,344 (-38%) |
| Passages sent in full | 64 | 64 | 30 |
| Of these, sent before | 34 | 0 | 0 |
| Facts given, of 23 | 22 | 23 | 22 |
| Median time per ask | 60 ms | 61 ms | 63 ms |

**The saving has a price.** The 23rd fact (when the card has expired, finance sends a bank transfer) came back only when the
freed place was filled again. We chose the saving. This design gives the 22 facts that packs give today, and not the 23rd.

**The sample is small.** It has sixteen short files, and we chose the rule while looking at the same questions. It shows that
the rule works, not what a real project will save. The issue asks for 30% on questions kept apart for the test, and that is
not measured yet.

## When a passage counts as held

All of these must be true:

1. It is from the same file and the same version, and that version is still the current one.
2. The agent got its full text. A pointer (one sentence), a card or an excerpt with gaps does not count.
3. The new passage lies inside the text that was sent. If only a part of it was sent, it is sent whole.

When in doubt, the passage is sent. Sending twice costs tokens; leaving out something the agent never saw costs a wrong
answer. So these are always sent:

- a file that changed since, even if this passage did not;
- a passage whose attached memory is no longer true, because the agent has to hear that;
- table rows and computed totals, because they depend on the question;
- text that a forget request or a deployment's hook changed on the way out.

## Where it is kept

Every pack already leaves a row in `recall_traces` with its citations. Each citation now also records which part of the
version was sent in full: a start and an end, or a hash of the text for a file that was not indexed yet. No text is stored
and no migration is needed.

The rows are deleted after 90 days (`MIRABASE_HISTORY_RETENTION_DAYS`), and when a file they cite is purged. After that the
pack id is unknown.

## Whose packs

Only packs of the same principal, by the rule that context feedback uses: a key limited by metadata can name only the packs
it built itself. A pack made for `/v2/retrieval/answer` does not count, because the caller never saw its passages.

An id that is unknown, expired or someone else's is not an error. The three look the same: the pack is built without it, and
`route.rules_fired` says how many ids were not used.

## Not in this change

- Search and answer.
- Remembering packs for the caller.
- Finding the same words in a new version of a file. A changed file is sent again.

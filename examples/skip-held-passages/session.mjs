// Does an agent pay twice for what it already has? Four sessions of four asks each, over sixteen short project files.
// Every ask is made twice: as before, and with `have_pack_ids` naming the packs the session already got.
//
// From the repository root, against an engine built from this checkout (`pnpm dev`):
//   pnpm --filter @mirabase/sdk build
//   (eval "$(scripts/dev/stack.sh env)"; node examples/skip-held-passages/session.mjs)
//
// No model writes an answer here. For each ask the script checks that the facts it needs are in the pack, or in a
// passage of an earlier pack that this one names in `held`.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Mirabase } from "../../sdk/dist/index.js";

const { MIRABASE_API_URL: baseUrl, MIRABASE_API_KEY: apiKey } = process.env;
if (!baseUrl || !apiKey) throw new Error("Load MIRABASE_API_URL and MIRABASE_API_KEY first (see the top of this file).");

const files = {
  "/release/plan.md": "# Quokka release plan\n\nThe Quokka release ships on Monday 11 January at 09:00 UTC. Ada owns the release and signs it off once every team has reported.\n\nThe release goes to one region first. The other regions follow after two hours without a new alert, and the whole rollout takes one working day.",
  "/release/checklist.md": "# Quokka release checklist\n\nBefore the Quokka release, freeze the main branch on Thursday evening and run the full test suite twice. A failed run blocks the release until its cause is known.\n\nEach team checks its own dashboards and writes its result in the release channel before noon on Friday.",
  "/release/rollback.md": "# Quokka rollback\n\nTo roll back the Quokka release, deploy version 1.4 again and turn off the new-checkout flag. The database needs no change, because the release only adds columns.\n\nLin is on call during the release and decides on a rollback alone. Ada is told afterwards.",
  "/release/announcement.md": "# Quokka announcement\n\nCustomers hear about the Quokka release by email one hour after the last region is live. Marketing sends it from the product address, never from a personal one.\n\nThe announcement names three changes: faster checkout, saved carts and the new search page. It gives no numbers.",
  "/payments/provider.md": "# Payment provider\n\nQuokka takes card payments through Northpay. The contract runs until the end of June, and a price change needs sixty days of notice.\n\nNorthpay charges 1.4 percent per card payment. Bank transfers cost a fixed 20 cents and arrive on the next working day.",
  "/payments/refunds.md": "# Refunds of payments\n\nA customer can ask for a refund of a payment within 30 days. Support approves refunds up to 200 euros, and the finance team approves larger ones.\n\nA refund goes back to the card that paid. When that card has expired, finance sends a bank transfer instead.",
  "/payments/failures.md": "# Failed payments\n\nA failed card payment is tried again after one hour and after one day. After the third failure the order is cancelled and the customer gets an email.\n\nAn alert fires when more than 3 percent of card payments fail within ten minutes. Omar answers payment alerts.",
  "/payments/invoices.md": "# Invoices for payments\n\nInvoices for payments are created at midnight UTC and kept for ten years. A wrong invoice is never edited: a credit note cancels it and a new invoice replaces it.\n\nBusiness customers add their tax number in the account page, and it appears on the next invoice.",
  "/search/ranking.md": "# Search ranking\n\nThe search page ranks products by words first and by sales second. A product that is out of stock goes to the end of the results, but it is never hidden.\n\nMei owns the search ranking. A change to it needs a comparison on last month's 500 most frequent queries.",
  "/search/index.md": "# Search index\n\nThe search index is rebuilt every night at 02:00 UTC and takes 40 minutes. A product changed during the day reaches the search index within five minutes.\n\nIf a rebuild fails, the search page keeps the index of the day before, and nobody is woken up for it.",
  "/search/latency.md": "# Search latency\n\nA search must answer within 200 milliseconds for 95 of 100 requests. Above that for ten minutes, the search page drops the sales signal and ranks by words alone.\n\nThe slowest searches are the ones with a single letter, so the search box waits for the second one.",
  "/search/languages.md": "# Search languages\n\nSearch works in English, French and German. Accents are ignored, and a compound German word is also found by its parts.\n\nA search in another language still matches product names. Spanish is planned for the spring, after the ranking comparison is done.",
  "/support/hours.md": "# Support hours\n\nThe support team answers from 08:00 to 18:00 UTC on working days. Outside these hours an automatic reply names the next opening time.\n\nSara leads the support team. On public holidays two people share the day and take turns every four hours.",
  "/support/priorities.md": "# Support priorities\n\nA support ticket about a payment or a lost account is urgent and gets an answer within one hour. Every other support ticket gets one within one working day.\n\nA ticket that waits longer than its limit moves to the support lead, who answers it before any new one.",
  "/support/escalation.md": "# Support escalation\n\nSupport escalates a ticket to engineering when three customers report the same problem, or when data may be lost. The engineer on call replies within 30 minutes.\n\nAn escalated ticket stays with the support person who opened it, who tells the customer what was found.",
  "/support/templates.md": "# Support reply templates\n\nSupport reply templates live in the shared folder and start with the customer's name. A template never promises a date and never blames another team.\n\nA new template is read by a second person before it is used, and templates nobody used for a year are deleted.",
};

const PLAN = "/release/plan.md";
/** Each ask with the facts it needs: the file, and words that must be in the text. `edit` happens before the ask. */
const sessions = {
  release: [
    { task: "Prepare the Quokka release. When does it ship and who signs it off?", needs: [[PLAN, "Monday 11 January"], [PLAN, "Ada owns the release"]] },
    { task: "Write the to-do list for the Quokka release: what must happen before it ships?", needs: [["/release/checklist.md", "freeze the main branch"]] },
    { task: "What do we do if the Quokka release goes wrong, and who decides on a rollback?", needs: [["/release/rollback.md", "deploy version 1.4 again"], ["/release/rollback.md", "Lin is on call"]] },
    {
      task: "Draft the email to customers about the Quokka release. When does it ship?",
      edit: [PLAN, "Monday 11 January", "Tuesday 12 January"],
      needs: [[PLAN, "Tuesday 12 January"], ["/release/announcement.md", "one hour after the last region is live"]],
    },
  ],
  payments: [
    { task: "A card payment failed. What happens next, and who answers payment alerts?", needs: [["/payments/failures.md", "tried again after one hour"], ["/payments/failures.md", "Omar answers payment alerts"]] },
    { task: "The customer wants a refund of a payment of 350 euros. Who approves it?", needs: [["/payments/refunds.md", "finance team approves larger ones"]] },
    { task: "The card of the refunded payment has expired. How does the customer get the refund?", needs: [["/payments/refunds.md", "finance sends a bank transfer instead"]] },
    { task: "What does a card payment cost us compared with a bank transfer?", needs: [["/payments/provider.md", "1.4 percent"], ["/payments/provider.md", "fixed 20 cents"]] },
  ],
  search: [
    { task: "The search page is slow. What is the limit for a search and what happens above it?", needs: [["/search/latency.md", "within 200 milliseconds"], ["/search/latency.md", "drops the sales signal"]] },
    { task: "How does the search page rank products, and who owns the ranking?", needs: [["/search/ranking.md", "by words first and by sales second"], ["/search/ranking.md", "Mei owns the search ranking"]] },
    { task: "I changed a product. When does the search index show it?", needs: [["/search/index.md", "within five minutes"]] },
    { task: "What must be done before we change the search ranking?", needs: [["/search/ranking.md", "500 most frequent queries"]] },
  ],
  support: [
    { task: "A support ticket about a lost account came in. How fast must support answer?", needs: [["/support/priorities.md", "within one hour"]] },
    { task: "Three customers report the same problem. Does support escalate the ticket?", needs: [["/support/escalation.md", "three customers report the same problem"]] },
    { task: "Who tells the customer what was found in an escalated support ticket?", needs: [["/support/escalation.md", "stays with the support person who opened it"]] },
    { task: "Write the reply to the customer with a support template. What may it not say?", needs: [["/support/templates.md", "never promises a date"]] },
  ],
};

const mb = new Mirabase({ baseUrl, apiKey });
const space = await mb.spaces.create({ name: "Example: skip held passages" });
const write = (path, text) => mb.files.write(path, text, { space: space.id, contentType: "text/markdown" });
const build = (task, options) => mb.context(task, { spaces: [space.id], render: "compact", ...options });
async function indexed() {
  while ((await build("Quokka")).pending_processing) await sleep(300);
}

const has = (item, path, words) => item?.path === path && item.text.includes(words);
/** The pack gives the fact, or names the passage of an earlier pack that gave it. */
function gives(pack, earlier, [path, words]) {
  return pack.items.some((item) => has(item, path, words)) || (pack.held ?? []).some((held) =>
    has(earlier.find((one) => one.pack_id === held.pack_id)?.items.find((item) => item.citation_id === held.citation_id), path, words));
}
const full = (pack) => pack.items.filter((item) => item.detail === "full");
const keyOf = (item) => `${item.version_id} ${item.text}`;

function newTally() {
  return { tokens: 0, facts: 0, sent: 0, repeated: 0, ms: [] };
}
function count(tally, pack, earlier, needs, ms) {
  const before = new Set(earlier.flatMap(full).map(keyOf));
  tally.tokens += pack.tokens_used;
  tally.facts += needs.filter((need) => gives(pack, earlier, need)).length;
  tally.sent += full(pack).length;
  tally.repeated += full(pack).filter((item) => before.has(keyOf(item))).length;
  tally.ms.push(ms);
}
async function timed(work) {
  const start = performance.now();
  return [await work(), performance.now() - start];
}

await Promise.all(Object.entries(files).map(([path, text]) => write(path, text)));
await indexed();
console.log("Space", space.id);

const total = { before: newTally(), after: newTally(), needed: 0 };
for (const [name, asks] of Object.entries(sessions)) {
  const plain = [];
  const lean = [];
  for (const [index, { task, needs, edit }] of asks.entries()) {
    if (edit !== undefined) {
      const [path, from, to] = edit;
      await write(path, files[path].replace(from, to));
      await indexed();
    }
    const [old, oldMs] = await timed(() => build(task));
    const [next, nextMs] = await timed(() => build(task, { have_pack_ids: lean.map((pack) => pack.pack_id) }));
    count(total.before, old, plain, needs, oldMs);
    count(total.after, next, lean, needs, nextMs);
    total.needed += needs.length;
    for (const need of needs) if (!gives(next, lean, need)) console.log(`  missing with have_pack_ids: ${need.join(" · ")}`);
    for (const need of needs) if (!gives(old, plain, need)) console.log(`  missing without: ${need.join(" · ")}`);
    console.log(`${name.padEnd(9)} ask ${index + 1}   ${String(old.tokens_used).padStart(4)} → ${String(next.tokens_used).padStart(4)} tokens   ${full(next).length} passages, ${next.omitted.held ?? 0} already held`);
    plain.push(old);
    lean.push(next);
  }
}

const median = (values) => Math.round(values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]);
const { before, after, needed } = total;
console.log(`
                          as before   have_pack_ids
tokens                    ${String(before.tokens).padStart(9)}   ${String(after.tokens).padStart(13)}   (${Math.round((after.tokens / before.tokens - 1) * 100)}%)
passages sent in full     ${String(before.sent).padStart(9)}   ${String(after.sent).padStart(13)}
of these, sent before     ${String(before.repeated).padStart(9)}   ${String(after.repeated).padStart(13)}
facts given, of ${String(needed).padStart(2)}        ${String(before.facts).padStart(9)}   ${String(after.facts).padStart(13)}
median time, ms           ${String(median(before.ms)).padStart(9)}   ${String(median(after.ms)).padStart(13)}`);
assert.equal(after.repeated, 0, "A passage was sent twice.");
assert.ok(after.facts >= before.facts, "Naming the earlier packs lost a fact.");

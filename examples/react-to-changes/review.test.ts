// The real SDK and the real reviewer, over a Space kept in memory: no engine, no key, no network.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Mirabase } from "@mirabase/sdk/developer";
import { DRAFT, REVIEW, review } from "./review.ts";

type Version = { id: string; text: string; metadata: Record<string, unknown> };
type Change = { seq: number; op: string; entry_id: string; path: string; version_id: string; actor_principal_id: string };

/** The requests the two agents make. The key says who is asking, as in Mirabase. */
function memorySpace() {
  const files = new Map<string, Version[]>(); // Each file's versions, oldest first.
  const feed: Change[] = [];
  const written = new EventEmitter();
  const seenByReviewer: Change[] = [];
  let expiredUpTo = 0;
  const refuse = (status: number, code: string) =>
    Response.json({ error: { code, status, message: code, retryable: false } }, { status });

  const transport: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    const { pathname, searchParams: query } = new URL(request.url);
    const actor = request.headers.get("authorization")?.replace("Bearer mb_live_", "") ?? "";
    const path = query.get("path") ?? "/";
    const versions = files.get(path);

    switch (`${request.method} ${pathname.replace("/v2/spaces/spc_test/", "")}`) {
      case "GET files": {
        const wanted = query.get("version");
        const found = wanted === null ? versions?.at(-1) : versions?.find(({ id }) => id === wanted);
        if (found === undefined) return refuse(404, "not_found");
        if (query.get("view") === "meta") return Response.json({ metadata: found.metadata });
        return new Response(found.text, { headers: { etag: `"${found.id}"`, "mirabase-version-id": found.id } });
      }
      case "PUT files": {
        const text = await request.text();
        const seq = feed.length + 1;
        const id = `ver_${seq}`;
        files.set(path, [...(files.get(path) ?? []), { id, text, metadata: JSON.parse(query.get("metadata") ?? "{}") }]);
        const op = versions === undefined ? "create" : "update";
        feed.push({ seq, op, entry_id: `ent_${path}`, path, version_id: id, actor_principal_id: actor });
        written.emit("change");
        return Response.json({ version_id: id });
      }
      case "GET files/versions":
        return versions === undefined ? refuse(404, "not_found") : Response.json({ data: versions.toReversed() });
      case "GET tree":
        return Response.json({
          data: [...files].map(([name, all]) => ({ kind: "file", path: name, version_id: all.at(-1)?.id })),
          changes_cursor: `c${feed.length}`,
        });
      case "GET changes": {
        const after = Number(query.get("cursor")?.slice(1) ?? feed.length);
        if (after < expiredUpTo) return refuse(410, "cursor_expired");
        const hidden = query.get("exclude_actor") === "me" ? actor : undefined;
        const news = () => feed.slice(after).filter((change) => change.actor_principal_id !== hidden);
        // A long poll: the answer waits for a change, or for the caller to hang up.
        while (news().length === 0) await once(written, "change", { signal: request.signal });
        const data = news();
        seenByReviewer.push(...data);
        return Response.json({ data, cursor: `c${feed.length}`, has_more: false });
      }
      default:
        return refuse(404, "no_such_route");
    }
  };

  return {
    seenByReviewer,
    client: (who: string) =>
      new Mirabase({ apiKey: `mb_live_${who}`, baseUrl: "http://127.0.0.1:4010", spaceId: "spc_test", fetch: transport }),
    /** Which version of the draft each review answers, in the order the reviews were written. */
    answers: () => (files.get(REVIEW) ?? []).map(({ metadata }) => metadata.reviewed_version),
    /** Drops the feed so far, as Mirabase does after 90 days. */
    expireFeed: () => {
      expiredUpTo = feed.length;
    },
  };
}

async function setUp(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), "react-to-changes-"));
  t.after(() => rm(folder, { recursive: true }));
  const cursorFile = join(folder, "cursor");
  const space = memorySpace();
  const writer = space.client("writer");
  const log: string[] = [];
  return {
    ...space,
    cursorFile,
    log,
    write: async (text: string) => (await writer.files.write(DRAFT, text)).version_id,
    /** Returns once the reviewer follows the feed, so that a write after it arrives as a change. */
    async startReviewer() {
      const stop = new AbortController();
      const earlier = log.length;
      const running = review(space.client("reviewer"), cursorFile, { signal: stop.signal, log: (line) => log.push(line) });
      while (!log.includes(`watching ${DRAFT}`, earlier)) await sleep(5);
      return {
        async stop() {
          stop.abort();
          await running;
        },
      };
    },
    async untilAnswered(version: string) {
      while (space.answers().at(-1) !== version) await sleep(5);
    },
  };
}

const timeout = 10_000;

test("answers each new version, and never sees its own writes", { timeout }, async (t) => {
  const { answers, seenByReviewer, startReviewer, untilAnswered, write } = await setUp(t);
  const reviewer = await startReviewer();
  const first = await write("Owner: Ada");
  await untilAnswered(first);
  const second = await write("Owner: Ada, Date: Monday, Rollback: 1.4");
  await untilAnswered(second);
  await reviewer.stop();

  assert.deepEqual(answers(), [first, second]);
  assert.deepEqual(seenByReviewer.map((change) => change.version_id), [first, second]);
});

test("answers what changed while it was stopped, once", { timeout }, async (t) => {
  const { answers, startReviewer, untilAnswered, write } = await setUp(t);
  let reviewer = await startReviewer();
  const before = await write("one");
  await untilAnswered(before);
  await reviewer.stop();

  const missed = [await write("two"), await write("three")];
  reviewer = await startReviewer();
  await untilAnswered(missed[1]);
  await reviewer.stop();

  reviewer = await startReviewer();
  const after = await write("four");
  await untilAnswered(after);
  await reviewer.stop();
  assert.deepEqual(answers(), [before, ...missed, after]);
});

test("killed after the answer but before the cursor was saved: the change comes again and is skipped", { timeout }, async (t) => {
  const { answers, cursorFile, seenByReviewer, startReviewer, untilAnswered, write } = await setUp(t);
  let reviewer = await startReviewer();
  const first = await write("one");
  await untilAnswered(first);
  await reviewer.stop();
  const oldCursor = await readFile(cursorFile, "utf8");

  reviewer = await startReviewer();
  const second = await write("two");
  await untilAnswered(second);
  await reviewer.stop();
  await writeFile(cursorFile, oldCursor);

  reviewer = await startReviewer();
  const third = await write("three");
  await untilAnswered(third);
  await reviewer.stop();
  assert.equal(seenByReviewer.filter((change) => change.version_id === second).length, 2);
  assert.deepEqual(answers(), [first, second, third]);
});

test("a cursor that is too old: reads the current files and goes on", { timeout }, async (t) => {
  const { answers, expireFeed, log, startReviewer, untilAnswered, write } = await setUp(t);
  let reviewer = await startReviewer();
  const first = await write("one");
  await untilAnswered(first);
  await reviewer.stop();

  await write("two"); // Replaced before anyone looked, and its change is gone from the feed.
  const current = await write("three");
  expireFeed();
  reviewer = await startReviewer();
  await untilAnswered(current);
  const next = await write("four");
  await untilAnswered(next);
  await reviewer.stop();

  assert.ok(log.includes("the saved cursor is too old: reading the current files again"));
  assert.deepEqual(answers(), [first, current, next]);
});

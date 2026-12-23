// The part to take with you: follow a Space, react when another agent changes a file, and survive a restart.
import { readFile, rename, writeFile } from "node:fs/promises";
import { type Mirabase, MirabaseError, MirabaseNotFoundError } from "@mirabase/sdk/developer";

export const DRAFT = "/drafts/plan.md";
export const REVIEW = "/reviews/plan.md";

/** What the reviewer thinks of a plan. A fixed rule, so the example needs no model: call yours here. */
export function opinion(plan: string): string {
  const missing = ["Owner", "Date", "Rollback"].filter((part) => !plan.includes(`${part}:`));
  return missing.length === 0 ? "Ready to go." : `Still missing: ${missing.join(", ")}.`;
}

/**
 * Answers every new version of the draft until `signal` aborts. `cursorFile` keeps the place in the change feed, so a
 * reviewer that was stopped picks up the changes it missed.
 */
export async function review(
  mb: Mirabase,
  cursorFile: string,
  { signal, log = console.log }: { signal?: AbortSignal; log?: (line: string) => void } = {},
): Promise<void> {
  async function answer(version: string): Promise<void> {
    if (!(await isUnanswered(mb, version))) return;
    const plan = await orUndefined(mb.files.read(DRAFT, { version }));
    if (plan === undefined) return; // Deleted a moment ago.
    const text = opinion(plan.text());
    // The review and the version it answers are one write: there is never one without the other.
    await mb.files.write(REVIEW, `# Review of ${DRAFT}\n\nVersion ${version}\n\n${text}\n`, {
      contentType: "text/markdown",
      metadata: { reviewed_version: version },
    });
    log(`answered ${version}: ${text}`);
  }

  /** Without a usable cursor: answer the draft as it is now, and follow the Space from there. */
  async function readCurrentFiles(): Promise<string> {
    // The cursor is taken before the files are listed, so nothing falls between the two.
    const { nodes, changesCursor } = await mb.tree.snapshot("/", { recursive: true });
    const draft = nodes.find((node) => node.path === DRAFT);
    if (draft?.version_id !== undefined) await answer(draft.version_id);
    await saveCursor(cursorFile, changesCursor);
    return changesCursor;
  }

  let cursor = (await loadCursor(cursorFile)) ?? (await readCurrentFiles());
  log(`watching ${DRAFT}`);
  while (signal?.aborted !== true) {
    // `excludeActor: "me"` leaves out what this agent writes. It works because each agent has a key of its own.
    const changes = mb.changes.watch({ cursor, excludeActor: "me", signal });
    try {
      for await (const change of changes) {
        if (change.path === DRAFT && change.op !== "delete" && change.version_id !== undefined) {
          await answer(change.version_id);
        }
        // `changes.cursor` moves at the end of a page, so after a crash the last changes come again. `answer` skips them.
        await saveCursor(cursorFile, changes.cursor ?? cursor);
      }
      await saveCursor(cursorFile, changes.cursor ?? cursor); // Stopped on purpose: the last page is done as well.
    } catch (error) {
      if (!(error instanceof MirabaseError && error.code === "cursor_expired")) throw error;
      log("the saved cursor is too old: reading the current files again");
      cursor = await readCurrentFiles();
    }
  }
}

/** The version of the draft that the current review answers. */
export async function reviewedVersion(mb: Mirabase): Promise<unknown> {
  const current = await orUndefined(mb.files.read(REVIEW, { view: "meta" }));
  return current?.metadata?.reviewed_version;
}

/** Whether a version of the draft is newer than the one the review answers. */
async function isUnanswered(mb: Mirabase, version: string): Promise<boolean> {
  const answered = await reviewedVersion(mb);
  try {
    // Newest first: whichever of the two comes up first is the newer one.
    for await (const { id } of mb.files.versions(DRAFT)) {
      if (id === answered) return false;
      if (id === version) return true;
    }
  } catch (error) {
    if (!(error instanceof MirabaseNotFoundError)) throw error;
  }
  return false; // The draft was deleted or replaced since.
}

async function orUndefined<T>(request: Promise<T>): Promise<T | undefined> {
  return request.catch((error: unknown) => {
    if (error instanceof MirabaseNotFoundError) return undefined;
    throw error;
  });
}

async function loadCursor(file: string): Promise<string | undefined> {
  const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return text.trim() || undefined;
}

/** Through a second file, so a process that is killed here leaves the old cursor or the new one, never half of one. */
async function saveCursor(file: string, cursor: string): Promise<void> {
  await writeFile(`${file}.new`, `${cursor}\n`);
  await rename(`${file}.new`, file);
}

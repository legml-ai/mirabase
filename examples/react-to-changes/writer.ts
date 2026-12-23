// Agent 1, the writer: adds one line to the plan, which makes a new version of the file, and exits.
import { MirabaseNotFoundError } from "@mirabase/sdk/developer";
import { clientOf, say } from "./agents.ts";
import { DRAFT } from "./review.ts";

const line = process.argv.slice(2).join(" ");
if (line === "") throw new Error('Pass the line to add, for example "Owner: Ada".');

const mb = await clientOf("writer");
const plan = await mb.files.read(DRAFT).catch((error: unknown) => {
  if (error instanceof MirabaseNotFoundError) return undefined;
  throw error;
});
// Written only if the plan is still the one that was read, so two writers cannot undo each other's line.
const { version_id } = await mb.files.write(DRAFT, `${plan?.text() ?? "# Plan\n\n"}${line}\n`, {
  contentType: "text/markdown",
  ...(plan === undefined ? { createOnly: true } : { ifMatch: plan.etag }),
});
say("writer", `wrote ${version_id}: ${line}`);

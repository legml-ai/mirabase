// The whole story in one command, each agent in a process of its own. They share nothing but the Space.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { clientOf, issueAgents } from "./agents.ts";
import { DRAFT, REVIEW, reviewedVersion } from "./review.ts";

await issueAgents();
delete process.env.MIRABASE_API_KEY; // The owner's key ends here: the two agents get only their own.
const mb = await clientOf("writer");

const start = (script: string, ...args: string[]) =>
  spawn(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], { stdio: "inherit" });

async function write(line: string): Promise<void> {
  const [code] = await once(start("writer.ts", line), "exit");
  if (code !== 0) throw new Error("The writer failed.");
}

async function answered(reviewer: ChildProcess): Promise<void> {
  const { versionId } = (await mb.files.read(DRAFT)).stat;
  while ((await reviewedVersion(mb)) !== versionId) {
    if (reviewer.exitCode !== null) throw new Error("The reviewer stopped before it answered.");
    await sleep(200);
  }
}

let reviewer = start("reviewer.ts");
try {
  await write("Ship the Quokka release.");
  await answered(reviewer);
  await write("Owner: Ada");
  await answered(reviewer);

  const stopped = once(reviewer, "exit");
  reviewer.kill();
  await stopped;
  await write("Date: Monday"); // Nobody is watching now.
  reviewer = start("reviewer.ts");
  await answered(reviewer);
  await write("Rollback: put version 1.4 back");
  await answered(reviewer);
} finally {
  reviewer.kill();
}
if (reviewer.exitCode === null) await once(reviewer, "exit");

console.log(`\n${REVIEW} now says:\n\n${(await mb.files.read(REVIEW)).text()}`);

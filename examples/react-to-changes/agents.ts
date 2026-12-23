// An identity for each agent. With one key for both, `excludeActor: "me"` would hide the writer from the reviewer too.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Mirabase } from "@mirabase/sdk/developer";

export type AgentName = "writer" | "reviewer";
type Saved = { baseUrl: string; spaceId: string; keys: Record<AgentName, string> };

const STATE = fileURLToPath(new URL(".state/", import.meta.url));
const AGENTS_FILE = `${STATE}agents.json`;
export const CURSOR_FILE = `${STATE}cursor`;

/** Makes a new Space and two agents that can use only that Space. Nothing else here needs the owner's key. */
export async function issueAgents(): Promise<void> {
  const baseUrl = process.env.MIRABASE_API_URL;
  if (!baseUrl || !process.env.MIRABASE_API_KEY) {
    throw new Error("Load MIRABASE_API_URL and MIRABASE_API_KEY from the local starter first (see README.md).");
  }
  const owner = new Mirabase({ baseUrl });
  const space = await owner.spaces.create({ name: "Example: react to changes" });

  async function issue(name: AgentName): Promise<string> {
    const agent = await owner.principals.create({
      kind: "agent",
      display_name: `Plan ${name}`,
      grant_capabilities: ["knowledge:read", "knowledge:write"],
    });
    await owner.spaces.members.set(agent.id, { role: "editor", write_mode: "direct" }, { spaceId: space.id });
    const key = await owner.keys.create({
      actor_id: agent.id,
      name: `Plan ${name}`,
      grant_capabilities: ["knowledge:read", "knowledge:write"],
      allowed_space_ids: [space.id],
      expires_at: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      revealable: false,
    });
    if (!key.token) throw new Error(`No new key was issued for the ${name}.`);
    return key.token;
  }

  const saved: Saved = {
    baseUrl,
    spaceId: space.id,
    keys: { writer: await issue("writer"), reviewer: await issue("reviewer") },
  };
  // A cursor belongs to one Space, so the one of an earlier run goes too.
  await rm(STATE, { recursive: true, force: true });
  await mkdir(STATE, { mode: 0o700 });
  await writeFile(AGENTS_FILE, JSON.stringify(saved), { mode: 0o600 });
}

/** The client of one agent, with its own key. */
export async function clientOf(name: AgentName): Promise<Mirabase> {
  const text = await readFile(AGENTS_FILE, "utf8").catch(() => {
    throw new Error("There are no agents yet. Run `pnpm -C examples/react-to-changes start` once first.");
  });
  const { baseUrl, spaceId, keys } = JSON.parse(text) as Saved;
  return new Mirabase({ baseUrl, spaceId, apiKey: keys[name] });
}

/** Prints a line of the story with the process it happened in. */
export function say(who: AgentName, what: string): void {
  console.log(`${who.padEnd(8)} (process ${process.pid})  ${what}`);
}

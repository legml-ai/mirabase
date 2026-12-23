import type { Queryable } from "@mirabase/database"

import { hasCapability, type AuthContext, type Capability } from "../../access/auth/index.js"
import { AGENT_ROLE } from "../../access/auth/model.js"
import { authContentNarrowed } from "../../access/space-access.js"
import { isViewerEverywhere } from "../../access/tenant-scope.js"
import { log } from "../../observability/logger.js"
import { MCP_WRITE_CAPABILITIES, oauthGrantOf } from "./oauth-scopes.js"

/**
 * A capability is not enough to write: a viewer's writes to a Space are refused whatever its key grants. So the tool
 * lists and the handshake instructions leave the write tools out for a caller that is a viewer in every Space it
 * reaches. This decides what is listed, never what may be called: an unlisted tool called by name gets the route's own
 * 403.
 *
 * Account memory is the exception: it belongs to a person and to no Space, so a person who is only a viewer keeps the
 * tools that work on it (`ACCOUNT_MEMORY_TOOLS`).
 */
export type ViewerCheck = (auth: AuthContext) => Promise<boolean>

/** The handshake line for such a caller. The `read_only` hint would ask for another key, which does not help. */
export const VIEWER_LINE = "You are only a viewer in every Space this connection reaches, so nothing can be saved. If asked to save, say so, and that a Space owner can make this connection an editor."

/** The same for a person whose list has `mira.memory.remember`: their own account memory can still be saved. */
export const ACCOUNT_VIEWER_LINE = "You are only a viewer in every Space this connection reaches, so nothing can be saved to a Space, only to this person's account memory. If asked to save anything else, say so, and that a Space owner can make this connection an editor."

/**
 * The write tools that work on account memory. Not `mira.memory.restore`: forgetting an account memory is final. Not
 * `mira.memory.review`: no `/v2` route leaves an account memory waiting for review. Not `mira_save`: it writes to a Space.
 */
const ACCOUNT_MEMORY_TOOLS: readonly string[] = ["mira.memory.remember", "mira.memory.correct", "mira.memory.forget", "mira_forget"]

/**
 * Reads the roles as they are now, so a changed role shows in the next list. A key without a write capability needs no
 * query: the capability filter already leaves the write tools out. An OAuth connection is listed tools it can ask more
 * scope for, so its roles are always read. A failed read never fails the handshake, as in `readSpaceDirectory`: the list
 * is then what the capabilities allow.
 */
export async function isViewerOnly(db: Queryable, auth: AuthContext): Promise<boolean> {
  if (oauthGrantOf(auth) === undefined && !MCP_WRITE_CAPABILITIES.some((capability) => hasCapability(auth, capability))) return false
  try {
    return await isViewerEverywhere(db, auth)
  } catch (error) {
    log.warn("mcp.viewer_check_unavailable", {}, error)
    return false
  }
}

/**
 * Whether the caller may write account memory: the rule of `authorizeAccountMemory`. An OAuth connection can still ask
 * for the missing scope, so for one only the person counts.
 */
function writesAccountMemory(auth: AuthContext): boolean {
  return !auth.roles.includes(AGENT_ROLE) && !authContentNarrowed(auth)
    && (oauthGrantOf(auth) !== undefined || hasCapability(auth, "memory:confirm"))
}

export function worksForViewer(tool: { readonly name: string; readonly requiredCapability: Capability }, auth: AuthContext): boolean {
  return !MCP_WRITE_CAPABILITIES.includes(tool.requiredCapability)
    || (ACCOUNT_MEMORY_TOOLS.includes(tool.name) && writesAccountMemory(auth))
}

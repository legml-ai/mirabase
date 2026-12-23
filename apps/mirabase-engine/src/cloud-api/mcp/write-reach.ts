import type { Queryable } from "@mirabase/database"

import { hasCapability, type AuthContext, type Capability } from "../../access/auth/index.js"
import { isViewerEverywhere } from "../../access/tenant-scope.js"
import { log } from "../../observability/logger.js"
import { MCP_WRITE_CAPABILITIES, oauthGrantOf } from "./oauth-scopes.js"

/**
 * A capability is not enough to write: a viewer's writes are refused whatever its key grants. So the tool lists and the
 * handshake instructions leave the write tools out for a caller that is a viewer in every Space it reaches. This decides
 * what is listed, never what may be called: an unlisted tool called by name gets the route's own 403.
 *
 * Account memory belongs to no Space and is still no exception: storing it takes a default Space of one's own, and a
 * caller that owns a Space its key reaches is not a viewer everywhere.
 */
export type ViewerCheck = (auth: AuthContext) => Promise<boolean>

/** The handshake line for such a caller. The `read_only` hint would ask for another key, which does not help. */
export const VIEWER_LINE = "You are only a viewer in every Space this connection reaches, so nothing can be saved. If asked to save, say so, and that a Space owner can make this connection an editor."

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

export function worksForViewer(tool: { readonly requiredCapability: Capability }): boolean {
  return !MCP_WRITE_CAPABILITIES.includes(tool.requiredCapability)
}

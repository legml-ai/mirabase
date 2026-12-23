import { TENANT_TEARDOWN_GUC } from "@mirabase/database"
import { auditGovernance, type GovernanceTx, type LockedSpaces } from "./tx.js"

/**
 * Space ownership. The rules this file owns (and nobody else may restate):
 * - an owner of active Spaces has exactly one active default (migration 0043, deferred to COMMIT); the hidden Space of
 *   a person's account memories does not count as one (core migration `account-memory-default-space`);
 * - a default Space is never reassigned or un-defaulted (`collections_default_protected_ck`) except under the tenant
 *   teardown setting, which this file sets for one statement only and clears right after it succeeds. On failure the
 *   transaction is aborted and the transaction-local setting goes with it: no cleanup may run then, or its "current
 *   transaction is aborted" error would replace the real one;
 * - every ownership change bumps `revision` and is audited `space.transfer_owner` + `acl.remove` (old owner) +
 *   `acl.set` (new owner). The owner ACL row follows by trigger (`collections_owner_membership_sync`, migration 0048).
 */

export type TransferableSpace = {
  readonly id: string
  readonly is_default: boolean
  readonly state: string
}

export type SpaceTransfer = { readonly transferred: number; readonly spaceIds: readonly string[]; readonly defaultSpaceId?: string }

/**
 * Hands locked Spaces from `from` to `to`. The first live Space becomes `to`'s default when `to` has none. `mark`
 * merges `{<mark>: true}` into each Space's metadata in the same statement (the hosted team marks Spaces it holds for
 * the team).
 */
export async function transferSpaceOwnership(
  g: GovernanceTx,
  locked: LockedSpaces,
  spaces: readonly TransferableSpace[],
  owners: { readonly from: string; readonly to: string },
  options: { readonly mark?: string | undefined } = {},
): Promise<SpaceTransfer> {
  const held = new Set<string>(locked)
  for (const space of spaces) if (!held.has(space.id)) throw new Error(`governance: Space ${space.id} is not locked`)
  if (options.mark !== undefined && !/^[a-z_]+$/u.test(options.mark)) throw new Error("governance: a Space mark is a lower-case word")
  let defaultSpaceId: string | undefined
  let heirHasDefault = (await g.tx.query(
    "SELECT 1 FROM collections WHERE tenant = $1 AND owner_principal_id = $2 AND is_default AND state = 'active'",
    [g.tenant, owners.to],
  )).rows.length > 0
  const handOver = options.mark !== undefined
    ? `UPDATE collections SET owner_principal_id = $3, is_default = $4, revision = revision + 1, updated_at = now(),
         metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('${options.mark}', true)
        WHERE tenant = $1 AND id = $2`
    : `UPDATE collections SET owner_principal_id = $3, is_default = $4, revision = revision + 1, updated_at = now()
        WHERE tenant = $1 AND id = $2`
  for (const space of spaces) {
    const becomesDefault = space.state === "active" && !heirHasDefault
    if (space.is_default) {
      defaultSpaceId = space.id
      await g.tx.query("SELECT set_config($1, $2, TRUE)", [TENANT_TEARDOWN_GUC, g.tenant])
      await g.tx.query(handOver, [g.tenant, space.id, owners.to, becomesDefault])
      await g.tx.query("SELECT set_config($1, '', TRUE)", [TENANT_TEARDOWN_GUC])
    } else {
      await g.tx.query(handOver, [g.tenant, space.id, owners.to, becomesDefault])
    }
    if (becomesDefault) heirHasDefault = true
    await auditGovernance(g, "space.transfer_owner", "space", space.id, space.id, { before: { owner_id: owners.from }, after: { owner_id: owners.to } })
    await auditGovernance(g, "acl.remove", "principal", owners.from, space.id)
    await auditGovernance(g, "acl.set", "principal", owners.to, space.id)
  }
  return { transferred: spaces.length, spaceIds: spaces.map((space) => space.id), ...(defaultSpaceId === undefined ? {} : { defaultSpaceId }) }
}

/**
 * After Spaces left `principal`: if she still owns live Spaces but none is her default, the oldest (account memory
 * last) becomes it, so the deferred invariant of migration 0043 holds at COMMIT.
 */
export async function ensureDefaultSpace(g: GovernanceTx, principal: string): Promise<void> {
  await g.tx.query(
    `UPDATE collections SET is_default = TRUE, revision = revision + 1, updated_at = now()
      WHERE tenant = $1 AND id = (
        SELECT id FROM collections
         WHERE tenant = $1 AND owner_principal_id = $2 AND state = 'active'
           AND NOT EXISTS (SELECT 1 FROM collections AS d
                            WHERE d.tenant = $1 AND d.owner_principal_id = $2 AND d.state = 'active' AND d.is_default)
         ORDER BY COALESCE(metadata ->> 'account_memory', 'false') = 'true', created_at, id
         LIMIT 1)`,
    [g.tenant, principal],
  )
}

/**
 * Merges `{<mark>: true}` into the metadata of Spaces `owner` still owns (no revision bump: metadata marks are not
 * content). Used by the hosted one-off sweep that marks Spaces held for the team.
 */
export async function markOwnedSpaces(g: GovernanceTx, mark: string, owner: string, spaceIds: readonly string[]): Promise<void> {
  if (!/^[a-z_]+$/u.test(mark)) throw new Error("governance: a Space mark is a lower-case word")
  if (spaceIds.length === 0) return
  await g.tx.query(
    `UPDATE collections SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('${mark}', true)
      WHERE tenant = $1 AND id = ANY($2::text[]) AND owner_principal_id = $3`,
    [g.tenant, spaceIds, owner],
  )
}

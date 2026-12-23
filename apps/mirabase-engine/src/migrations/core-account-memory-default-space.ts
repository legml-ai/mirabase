/**
 * Core migration `account-memory-default-space` (`ACCOUNT_MEMORY_DEFAULT_SPACE_VERSION`): a person who owns no Space can
 * keep account memories.
 *
 * Account memories are stored in a hidden Space of the person (`accountEvidenceSpace` in `memory-store/service.ts`),
 * created without the default flag. `assert_one_active_default_space` counted it like any other Space, so for someone
 * who owns no other Space the first account memory was refused at COMMIT and answered 500.
 *
 * The function is rewritten whole; only what counts as owning a Space changes: the hidden Space no longer does. The
 * default is still looked for among all of the owner's Spaces, because `ensureDefaultSpace` can have made the hidden
 * one the default. So the rule only widens: every state it accepted before is still accepted, and no row is read or
 * changed by the migration.
 *
 * Not declared backward compatible: it rewrites a trigger's function, and `backward-compatibility.ts` lets a migration
 * declare additions only. Requires a downtime upgrade, like core/3 and `job-run-retention`. An older engine would in
 * fact keep working on the new function, which refuses nothing the old one accepted; that is an argument for the
 * reviewer, not something the check can verify.
 *
 * Renumbering: as in `core-capture-size-columns.ts`.
 */
import { MEMORY_CHANGE_EVENTS_VERSION } from "./core-memory-change-events.js"
import type { Transaction } from "../db/db-contract.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const ACCOUNT_MEMORY_DEFAULT_SPACE_VERSION = MEMORY_CHANGE_EVENTS_VERSION + 1

export const ACCOUNT_MEMORY_DEFAULT_SPACE_SQL = `
CREATE OR REPLACE FUNCTION assert_one_active_default_space(p_tenant text, p_owner text) RETURNS void
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
DECLARE
  own_spaces INTEGER;
  active_defaults INTEGER;
BEGIN
  IF p_owner IS NULL THEN
    RETURN;
  END IF;
  SELECT count(*) FILTER (WHERE COALESCE(metadata ->> 'account_memory', 'false') <> 'true')::int,
         count(*) FILTER (WHERE is_default)::int
    INTO own_spaces, active_defaults
    FROM collections
   WHERE tenant = p_tenant
     AND owner_principal_id = p_owner
     AND state = 'active';
  IF own_spaces = 0 THEN
    RETURN;
  END IF;
  IF active_defaults <> 1 THEN
    RAISE EXCEPTION 'principal % in tenant % must have exactly one active default Space',
      p_owner, p_tenant
      USING ERRCODE = '23514', CONSTRAINT = 'collections_active_default_exactly_one_ck';
  END IF;
END;
$$;
`

// Frozen by core-account-memory-default-space.test.ts.
export const ACCOUNT_MEMORY_DEFAULT_SPACE_CHECKSUM = "5fbf9152084396f184d7f5c15f95ac89fc528c383fa0fd46db4fb786fbbe2fbe"

async function verifyAccountMemoryDefaultSpace(tx: Transaction): Promise<void> {
  const rows = (await tx.query<{ readonly body: string }>(
    `SELECT p.prosrc AS body FROM pg_proc p
      WHERE p.pronamespace = current_schema()::regnamespace AND p.proname = 'assert_one_active_default_space'`,
  )).rows
  if (rows.length !== 1 || !(rows[0]?.body ?? "").includes("'account_memory'")) {
    throw new MigrationVerificationError(ACCOUNT_MEMORY_DEFAULT_SPACE_VERSION, "assert_one_active_default_space")
  }
}

export const ACCOUNT_MEMORY_DEFAULT_SPACE_MIGRATION: Migration = {
  version: ACCOUNT_MEMORY_DEFAULT_SPACE_VERSION,
  name: "account-memory-default-space",
  sql: ACCOUNT_MEMORY_DEFAULT_SPACE_SQL,
  checksum: ACCOUNT_MEMORY_DEFAULT_SPACE_CHECKSUM,
  verify: verifyAccountMemoryDefaultSpace,
}

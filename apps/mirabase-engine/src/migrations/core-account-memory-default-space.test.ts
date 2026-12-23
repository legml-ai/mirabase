import { expect, test } from "vitest"

import { bindDbToScope } from "@mirabase/database"
import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import {
  ACCOUNT_MEMORY_DEFAULT_SPACE_CHECKSUM, ACCOUNT_MEMORY_DEFAULT_SPACE_MIGRATION, ACCOUNT_MEMORY_DEFAULT_SPACE_SQL,
  ACCOUNT_MEMORY_DEFAULT_SPACE_VERSION,
} from "./core-account-memory-default-space.js"
import { CORE_BASELINE_SQL } from "./core-baseline.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/21 `account-memory-default-space` is frozen, registered in order and not backward compatible: it replaces a function", () => {
  expect(ACCOUNT_MEMORY_DEFAULT_SPACE_VERSION).toBe(21)
  expect(migrationChecksum(ACCOUNT_MEMORY_DEFAULT_SPACE_SQL)).toBe(ACCOUNT_MEMORY_DEFAULT_SPACE_CHECKSUM)
  expect(CORE_MIGRATIONS[ACCOUNT_MEMORY_DEFAULT_SPACE_VERSION - 1]).toBe(ACCOUNT_MEMORY_DEFAULT_SPACE_MIGRATION)
  expect(ACCOUNT_MEMORY_DEFAULT_SPACE_MIGRATION.backwardCompatible).toBeUndefined()
  expect(backwardCompatibilityViolations({ ...ACCOUNT_MEMORY_DEFAULT_SPACE_MIGRATION, backwardCompatible: true })).not.toEqual([])
})

test("the function is the baseline's except for which Spaces count", () => {
  const baseline = ACCOUNT_MEMORY_DEFAULT_SPACE_SQL.trim()
    .replace("CREATE OR REPLACE FUNCTION", "CREATE FUNCTION")
    .replace("count(*) FILTER (WHERE COALESCE(metadata ->> 'account_memory', 'false') <> 'true')::int", "count(*)::int")
    .replaceAll("own_spaces", "active_spaces")
  expect(CORE_BASELINE_SQL).toContain(baseline)
})

test("the hidden account memory Space needs no default beside it; every other Space still does", async () => {
  const db = await openDb()
  try {
    const admin = bindDbToScope(db, { kind: "all", reason: "test-fixture" })
    let serial = 0
    const owner = async (): Promise<string> => {
      serial += 1
      const id = `prn-default-rule-${String(serial)}`
      await admin.query("INSERT INTO principals (id, tenant, roles, capabilities) VALUES ($1, 'tenant-default-rule', ARRAY['member'], ARRAY['memory:confirm'])", [id])
      return id
    }
    // Each statement commits on its own, which is when the deferred rule is checked.
    const space = (principal: string, kind: "hidden" | "real", isDefault: boolean): Promise<unknown> => admin.query(
      `INSERT INTO collections (id, tenant, name, owner_principal_id, is_default, state, metadata)
       VALUES ($1, 'tenant-default-rule', $2, $3, $4, 'active', $5::jsonb)`,
      [`col-${principal}-${kind}`, kind, principal, isDefault, JSON.stringify(kind === "hidden" ? { account_memory: true } : {})],
    )
    const RULE = /must have exactly one active default Space/u

    const person = await owner()
    await space(person, "hidden", false)
    await expect(space(person, "real", false)).rejects.toThrow(RULE)
    await space(person, "real", true)

    await expect(space(await owner(), "real", false)).rejects.toThrow(RULE)

    // `ensureDefaultSpace` can have made the hidden Space the default: it still satisfies the rule for the others.
    const held = await owner()
    await space(held, "hidden", true)
    await space(held, "real", false)
  } finally {
    await db.close()
  }
}, 120_000)

import type { Queryable } from "@mirabase/database"
import { expect, test } from "vitest"

import type { AuthContext } from "../../access/auth/index.js"
import { isViewerOnly } from "./write-reach.js"

// When the roles are read, and what a failed read does. Which roles make a viewer, and what it is then shown, is covered
// on a real database by `developer-api/mcp-viewer-tools.test.ts`.

const auth = (...capabilities: string[]): AuthContext =>
  ({ principal_id: "p", tenant_id: "t", roles: [], entitlements: [], capabilities, api_key: { key_id: "key_1" } }) as unknown as AuthContext

/** Answers the one statement with `viewer`, or fails. */
function database(viewer: boolean | Error): { readonly db: Queryable; readonly asked: () => number } {
  let asked = 0
  const query = async () => {
    asked += 1
    if (viewer instanceof Error) throw viewer
    return { rows: [{ viewer }] }
  }
  return { db: { query } as unknown as Queryable, asked: () => asked }
}

test("a key that cannot write is not looked up: it has no write tool to leave out", async () => {
  const { db, asked } = database(true)
  expect(await isViewerOnly(db, auth("knowledge:read", "knowledge:answer"))).toBe(false)
  expect(asked()).toBe(0)
  expect(await isViewerOnly(db, auth("knowledge:read", "knowledge:write"))).toBe(true)
  expect(asked()).toBe(1)
})

test("roles that cannot be read leave the list to the capabilities, and the handshake works", async () => {
  expect(await isViewerOnly(database(new Error("down")).db, auth("knowledge:read", "knowledge:write"))).toBe(false)
})

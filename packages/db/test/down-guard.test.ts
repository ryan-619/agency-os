/**
 * Reverting 0018 drops `users.revoked_at`, and code from before 0018 has no
 * notion of revocation — so every teammate an owner offboarded could request
 * a sign-in link and get back in. The down file cannot be edited (§10: never
 * edit a shipped migration), so the migrator refuses the revert while any
 * revoked user exists, names how many, and goes ahead only when the caller
 * says in so many words that it means to restore their access.
 *
 * Review round 3, finding [18].
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/pglite'
import {
  FORGETS_PURGED_MESSAGES_FLAG, RESTORES_REVOKED_ACCESS_FLAG, migrateDown, migrationStatus,
} from '../src/migrator.js'
import { schema, type AgencyDb } from '../src/index.js'
import { migratedDb, migrations, type TestDb } from './helpers.js'

describe('reverting 0018 while somebody has revoked access', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    const [org] = await db.insert(schema.orgs).values({ name: 'Agency' }).returning({ id: schema.orgs.id })
    orgId = org!.id
    await db.insert(schema.users).values([
      { orgId, email: 'owner@agency.test', role: 'owner' },
      { orgId, email: 'gone@agency.test', revokedAt: new Date('2026-09-01T00:00:00Z') },
      { orgId, email: 'also-gone@agency.test', revokedAt: new Date('2026-09-02T00:00:00Z') },
    ])
  }, 30_000)

  afterEach(async () => {
    await test?.close()
  })

  /** How many migrations stand above 0018, so `down N` reaches it whatever is added later. */
  const toReach0018 = (): number => migrations().filter((m) => m.version >= '0018').length

  const applied = async (): Promise<string[]> =>
    (await migrationStatus(test.driver, migrations())).filter((r) => r.applied).map((r) => r.version)

  it('refuses, naming how many people it would let back in and the flag that overrides it', async () => {
    const before = await applied()
    const err = await migrateDown(test.driver, migrations(), toReach0018()).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(err).toBeInstanceOf(Error)
    expect(err!.message).toContain('0018')
    expect(err!.message).toContain('2 users have revoked access')
    expect(err!.message).toContain('sign in again')
    expect(err!.message).toContain(RESTORES_REVOKED_ACCESS_FLAG)
    // Refused BEFORE anything was reverted — not halfway down the list.
    expect(await applied()).toEqual(before)
    const [col] = await test.driver.select<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'revoked_at'`,
    )
    expect(col!.n).toBe(1)
  })

  it('refuses any partial revert that reaches 0018, however many steps it takes', async () => {
    await expect(migrateDown(test.driver, migrations(), toReach0018() + 3)).rejects.toThrow(/revoked access/)
  })

  it('does not refuse "down all": that drops the users table too, so nobody is let back in', async () => {
    const undone = await migrateDown(test.driver, migrations(), 'all')
    expect(undone).toContain('0001')
    const [t] = await test.driver.select<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'users'`,
    )
    expect(t!.n).toBe(0)
  })

  it('reverts when the caller says it means to restore their access', async () => {
    const undone = await migrateDown(test.driver, migrations(), toReach0018(), () => {}, { restoresRevokedAccess: true })
    expect(undone).toContain('0018')
    expect(await applied()).not.toContain('0018')
  })

  it('says one user in the singular', async () => {
    await test.driver.select(`UPDATE users SET revoked_at = NULL WHERE email = 'also-gone@agency.test'`)
    await expect(migrateDown(test.driver, migrations(), toReach0018())).rejects.toThrow(/1 user has revoked access/)
  })

  it('reverts without the flag when nobody is revoked', async () => {
    await test.driver.select(`UPDATE users SET revoked_at = NULL`)
    const undone = await migrateDown(test.driver, migrations(), toReach0018())
    expect(undone).toContain('0018')
  })

  it('does not ask when the revert stops short of 0018', async () => {
    const above = migrations().filter((m) => m.version > '0018').length
    if (above === 0) {
      // Nothing above 0018 yet: a revert of zero steps is not a revert. The
      // guard is keyed on 0018 being IN the list, which the first test pins.
      expect(toReach0018()).toBe(1)
      return
    }
    const undone = await migrateDown(test.driver, migrations(), above)
    expect(undone).not.toContain('0018')
  })
})

/**
 * Reverting 0032 drops `purged_messages`: what "Delete everywhere" kept of
 * each email that went, so its unsubscribe link and a "stop" reply to it
 * still record the opt-out. Dropped, each of those opt-outs is recorded
 * nowhere — and applying 0032 again cannot rebuild the records. Review of the
 * 0032 fix, 2026-10-22: the down ran with no refusal, and its comment said a
 * click then took the loud path, which neither the code before 0032 nor 0032's
 * own did.
 */
describe('reverting 0032 while Delete everywhere keeps a record of an email that went', () => {
  let test: TestDb
  let orgId: string

  beforeEach(async () => {
    test = await migratedDb()
    const db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    orgId = (await db.insert(schema.orgs).values({ name: 'Agency' }).returning({ id: schema.orgs.id }))[0]!.id
    await db.insert(schema.purgedMessages).values([
      { orgId, touchId: '11111111-1111-4111-8111-111111111111', providerId: '<m1@agency.test>', recipient: 'jo@rentman.io' },
      { orgId, touchId: '22222222-2222-4222-8222-222222222222', providerId: null, recipient: 'priya@rentman.io' },
    ])
  }, 30_000)

  afterEach(async () => {
    await test?.close()
  })

  /** How many migrations stand above 0032, so `down N` reaches it whatever is added later. */
  const toReach0032 = (): number => migrations().filter((m) => m.version >= '0032').length
  const applied = async (): Promise<string[]> =>
    (await migrationStatus(test.driver, migrations())).filter((r) => r.applied).map((r) => r.version)
  const tableExists = async (): Promise<boolean> => {
    const [t] = await test.driver.select<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'purged_messages'`,
    )
    return t!.n === 1
  }

  it('refuses, naming how many records would go and the flag that overrides it, before anything is reverted', async () => {
    const before = await applied()
    const err = await migrateDown(test.driver, migrations(), toReach0032()).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(err).toBeInstanceOf(Error)
    expect(err!.message).toContain('0032')
    expect(err!.message).toContain('keeps 2 emails')
    expect(err!.message).toContain('recorded nowhere')
    expect(err!.message).toContain(FORGETS_PURGED_MESSAGES_FLAG)
    expect(err!.message).toContain('Nothing was reverted')
    expect(await applied()).toEqual(before)
    expect(await tableExists()).toBe(true)
  })

  it('refuses a longer revert that passes 0032, even one the 0018 flag allows', async () => {
    await expect(
      migrateDown(test.driver, migrations(), toReach0032() + 3, () => {}, { restoresRevokedAccess: true }),
    ).rejects.toThrow(/purged_messages/)
    expect(await tableExists()).toBe(true)
  })

  it('says one email in the singular', async () => {
    await test.driver.select(`DELETE FROM purged_messages WHERE provider_id IS NULL`)
    await expect(migrateDown(test.driver, migrations(), toReach0032())).rejects.toThrow(/keeps 1 email /)
  })

  it('reverts when the caller says it means to forget them', async () => {
    const undone = await migrateDown(test.driver, migrations(), toReach0032(), () => {}, { forgetsPurgedMessages: true })
    expect(undone).toContain('0032')
    expect(await tableExists()).toBe(false)
  })

  it('reverts without the flag once nothing is kept — the prune has run', async () => {
    await test.driver.select(`DELETE FROM purged_messages`)
    expect(await migrateDown(test.driver, migrations(), toReach0032())).toContain('0032')
  })

  it('does not refuse "down all": that drops the suppression list and every org too', async () => {
    expect(await migrateDown(test.driver, migrations(), 'all')).toContain('0001')
  })
})

describe('the CLI', () => {
  const cli = readFileSync(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'utf8')

  it('passes the flag through on down and on reset, and nowhere is it the default', () => {
    expect(cli).toContain('RESTORES_REVOKED_ACCESS_FLAG')
    expect(cli.match(/restoresRevokedAccess/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
    expect(cli).not.toMatch(/restoresRevokedAccess:\s*true/)
  })

  it('passes 0032’s flag through too, and never by default', () => {
    expect(cli).toContain('FORGETS_PURGED_MESSAGES_FLAG')
    expect(cli).toContain('MIGRATE_DOWN_FLAGS')
    expect(cli.match(/forgetsPurgedMessages/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
    expect(cli).not.toMatch(/forgetsPurgedMessages:\s*true/)
  })
})

/**
 * What the assistant changed in an opener (0031): the template beside the
 * words, one row per draft, in the draft's own org, gone with it — and the
 * database holds the shape, so a row that says nothing changed, or names
 * another org's message, cannot be stored.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { eq } from 'drizzle-orm'
import { expectRejection, migratedDb, type TestDb } from './helpers.js'
import * as schema from '../src/schema.js'
import type { AgencyDb } from '../src/repository.js'
import { draftOriginalsFor } from '../src/draft-originals.js'

describe('draft_originals', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string
  let otherOrgId: string
  let touchId: string
  let otherTouchId: string

  const draft = async (org: string): Promise<string> => {
    const [company] = await db.insert(schema.companies).values({ orgId: org, domain: `${org.slice(0, 8)}.example` }).returning({ id: schema.companies.id })
    const [campaign] = await db
      .insert(schema.campaigns)
      .values({ orgId: org, name: 'Openers', channel: 'email', autoSend: false, dailyCap: 25, status: 'active' })
      .returning({ id: schema.campaigns.id })
    const [touch] = await db
      .insert(schema.touches)
      .values({
        orgId: org, companyId: company!.id, campaignId: campaign!.id, channel: 'email', direction: 'out',
        status: 'awaiting_approval', subject: 'A note', body: 'Hi, the polished words.',
      })
      .returning({ id: schema.touches.id })
    return touch!.id
  }

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    orgId = (await db.insert(schema.orgs).values({ name: 'Accemy' }).returning({ id: schema.orgs.id }))[0]!.id
    otherOrgId = (await db.insert(schema.orgs).values({ name: 'Other' }).returning({ id: schema.orgs.id }))[0]!.id
    touchId = await draft(orgId)
    otherTouchId = await draft(otherOrgId)
  }, 30_000)
  afterEach(async () => {
    await test.close()
  })

  const insert = (org: string, touch: string, templateBody: string, polishedBody: string) =>
    test.pg.query('INSERT INTO draft_originals (org_id, touch_id, template_body, polished_body) VALUES ($1, $2, $3, $4)', [
      org, touch, templateBody, polishedBody,
    ])

  it('refuses each shape that would not be a record of a change, by name', async () => {
    expect(await expectRejection(() => insert(orgId, touchId, '', 'words'))).toMatch(/draft_originals_bodies_are_bounded/)
    expect(await expectRejection(() => insert(orgId, touchId, 'words', 'x'.repeat(4001)))).toMatch(/draft_originals_bodies_are_bounded/)
    expect(await expectRejection(() => insert(orgId, touchId, 'same words', 'same words'))).toMatch(/draft_originals_words_changed/)
    // 4,000 code points is the bound, as DRAFT_BODY_MAX counts them.
    await insert(orgId, touchId, 'Hi, the template.', '🙂'.repeat(4000))
    expect(await expectRejection(() => insert(orgId, touchId, 'Hi, again.', 'Hi, twice.'))).toMatch(/draft_originals_one_per_message/)
  })

  it('refuses a row naming another org’s message', async () => {
    expect(await expectRejection(() => insert(orgId, otherTouchId, 'template', 'polished'))).toMatch(/draft_originals_touch_in_org/)
  })

  it('goes with its draft', async () => {
    await insert(orgId, touchId, 'Hi, the template.', 'Hi, the polished words.')
    await db.delete(schema.touches).where(eq(schema.touches.id, touchId))
    expect(await db.select().from(schema.draftOriginals)).toEqual([])
  })

  it('reads this org’s rows only, and asks nothing for an empty list', async () => {
    await insert(orgId, touchId, 'Hi, the template.', 'Hi, the polished words.')
    await insert(otherOrgId, otherTouchId, 'Theirs, the template.', 'Theirs, polished.')
    const mine = await draftOriginalsFor(db, orgId, [touchId, otherTouchId])
    expect([...mine.keys()]).toEqual([touchId])
    expect(mine.get(touchId)).toEqual({ touchId, templateBody: 'Hi, the template.', polishedBody: 'Hi, the polished words.' })
    expect((await draftOriginalsFor(db, orgId, [])).size).toBe(0)
  })
})

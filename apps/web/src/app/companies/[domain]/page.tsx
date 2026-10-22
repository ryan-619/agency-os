import { notFound, redirect } from 'next/navigation'
import {
  PROPOSAL_RESCORE_SENTENCE, isStale, parseIcpDefinition, proposalNeedsRescore, staleAfterDaysOf,
} from '@agency/core'
import { auth, signOut } from '@/auth'
import { Shell } from '@/components/shell'
import { Sparkles } from 'lucide-react'
import { askAboutCompany, askLink } from '@/lib/ask-link'
import { contactAddressSources } from '@/lib/address-source'
import { can, isNoSiteDomain } from '@agency/core'
import {
  companyThread, linkedinThreadWithheld, listContactsForCompany, meetingsForCompany, meetingsThatReplacedOne, openDealFor,
  proposalsForCompany, type AgencyDb, type LinkedinThreadWithheld,
} from '@agency/db/queries'
import { CompanyEditSlot } from '@/components/company/edit'
import { EvidencePanelsSlot } from '@/components/company/evidence'
import { InformationalSlot } from '@/components/company/informational'
import { NotesSlot } from '@/components/company/notes'
import { OpportunitiesSlot } from '@/components/company/opportunities'
import { QuotesSlot } from '@/components/company/quotes'
import { ShareSlot } from '@/components/company/share'
import { SummarySlot } from '@/components/company/summary'
import { ResearchSlot } from '@/components/company/research'
import type { CompanySlotProps } from '@/components/company/slot'
import { ContactsPanel } from '@/components/outreach/contacts'
import { CompanyActions } from '@/components/pipeline/company-actions'
import { DeleteCompany } from '@/components/company/delete-company'
import { DeleteEverywhere } from '@/components/company/delete-everywhere'
import { DeleteButton } from '@/components/delete/delete-button'
import { CONFIRM_WORDS, PURGE_KEEPS_SENT_DAYS, mayDeleteMeeting, mayDeleteProposal } from '@/lib/delete-view'
import { When } from '@/components/when'
import { getDb } from '@/lib/db'
import { deliveryLine } from '@/lib/delivery-view'
import { inZone } from '@/lib/format'
import { companyByDomain, icpForOrg, scanWithFindings } from '@/lib/queries'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

function evidenceLines(evidence: unknown): Array<[string, string]> {
  if (!evidence || typeof evidence !== 'object') return []
  return Object.entries(evidence as Record<string, unknown>).map(([k, v]) => [
    k,
    typeof v === 'string' ? v : JSON.stringify(v),
  ])
}

/**
 * What the Conversation panel prints in place of LinkedIn words /tasks would
 * not show (review round 3). The rule is /tasks' own
 * (`linkedinThreadWithheld`); this only words it.
 */
const LINKEDIN_HELD: Record<Exclude<LinkedinThreadWithheld, 'not_handed'>, string> = {
  refused: 'the send rules now refuse this person',
  paused: 'the contact is paused',
  unchecked: 'the rules cannot be checked — the contact or the campaign is gone',
  expired: 'it was handed over more than a day ago',
}

function linkedinHeldLine(why: LinkedinThreadWithheld, status: string): string {
  if (why !== 'not_handed') return `Words withheld: ${LINKEDIN_HELD[why]}. They are shown in /tasks when the rules allow.`
  if (status === 'awaiting_approval') {
    return 'The words are on /approvals for a person to approve; after that they are shown in /tasks when the rules allow.'
  }
  if (status === 'approved' || status === 'queued' || status === 'sending') {
    return 'Words shown in /tasks when the rules allow — Start checks every send rule at that moment.'
  }
  return 'Not sent, so the words are not shown here. A LinkedIn message’s words are shown in /tasks when the rules allow.'
}

export default async function CompanyDetail({ params }: { params: Promise<{ domain: string }> }) {
  const session = await auth()
  if (!session?.user) redirect('/signin')
  const user = session.user

  const { domain } = await params
  const company = await companyByDomain(user.orgId, decodeURIComponent(domain))
  if (!company) notFound()

  const db = getDb() as unknown as AgencyDb
  const [found, icpRow, contacts, thread, deal, meetings, proposals] = await Promise.all([
    scanWithFindings(user.orgId, company.id),
    icpForOrg(user.orgId),
    listContactsForCompany(db, user.orgId, company.id),
    companyThread(db, user.orgId, company.id, 30),
    openDealFor(db, user.orgId, company.id),
    meetingsForCompany(db, user.orgId, company.id),
    proposalsForCompany(db, user.orgId, company.id),
  ])
  // LinkedIn words this panel may not print — /tasks' rule, read once.
  const withheld = await linkedinThreadWithheld(db, user.orgId, thread)
  // A meeting that replaced a rescheduled one is cancelled, never deleted:
  // the original points at it (`meetingDelete` refuses it too).
  const replacements = await meetingsThatReplacedOne(db, user.orgId, meetings.map((m) => m.id))
  // A profile that does not parse is read as no profile, as every other page
  // reads it: one bad ICP edit must not make the company page a 500.
  let icp: ReturnType<typeof parseIcpDefinition> | null
  try {
    icp = icpRow ? parseIcpDefinition(icpRow.definition) : null
  } catch {
    icp = null
  }
  // Never the raw value: `isStale` throws on one that is not a positive number,
  // which made this page a 500 over a hand-edited 0.
  const staleAfter = staleAfterDaysOf(icp)

  // The score shown is the one computed FROM the scan whose findings are shown,
  // not the newest score row for the company. Pairing those independently puts
  // one scan's number above another scan's evidence.
  const score = found?.score ?? null

  const findings = found?.findings ?? []
  // Only the SCORED rows are a gap, a strength or a missing observation; an
  // informational signal is context and belongs to <InformationalSlot>.
  // `findings.scored` arrives in the same PR as this line (0018, from the
  // parallel schema worktree), so it is read structurally: an absent property
  // means "scored", which is what every row was before that migration.
  const scoredRows = findings.filter((f) => ('scored' in f ? (f as { scored: boolean }).scored : true))
  // §2.2 and §12: a finding whose `observed` is false is NEVER rendered as a
  // gap. The two lists are built from the column, not from a convention.
  const gaps = scoredRows.filter((f) => f.observed && f.gap === true)
  const inPlace = scoredRows.filter((f) => f.observed && f.gap === false)
  const notObserved = scoredRows.filter((f) => !f.observed)

  // Derived from when the scan RAN, not read from `findings.stale`. That column
  // is a cache written by a sweep that only runs during `npm run scan`, so it
  // says fresh about an observation that aged out an hour ago — and this page
  // would then show a three-week-old gap with no mark on it at all. §2.2 says
  // such a finding must be re-verified; the page has to be able to say so
  // without waiting for a scan to relabel it.
  const stale = isStale(found?.scan.ranAt, staleAfter)
  const staleGaps = stale ? gaps : []

  // Whether a proposal can be written, decided HERE from the same facts the
  // generator refuses on, so the button says why before it is pressed.
  const canGenerate: { ok: true } | { ok: false; why: string } = !found
    ? { ok: false, why: 'Scan the company first — a proposal is written from findings.' }
    : !found.scan.ok
      ? { ok: false, why: 'The last scan never reached the site; nothing was observed to propose from.' }
      : stale
        ? { ok: false, why: `The findings are stale (older than ${staleAfter} days). Re-scan before generating (§2.2).` }
        : icp && icpRow &&
            proposalNeedsRescore({
              icp,
              findings: found.findings,
              profiles: { activeProfileId: icpRow.id, scoreProfileId: found.score?.icpProfileId ?? null },
            })
          ? {
              ok: false,
              why: `The last scan was ${PROPOSAL_RESCORE_SENTENCE} before generating: the active ICP scores signals it did not.`,
            }
          : gaps.length === 0
            ? { ok: false, why: 'No gaps were observed. There is nothing to propose.' }
            : { ok: true }
  const principal = { id: user.id, orgId: user.orgId, role: user.role }
  const slot: CompanySlotProps = {
    orgId: user.orgId,
    companyId: company.id,
    domain: company.domain,
    userId: user.id,
    canWrite: can(principal, 'companies:write'),
    staleAfterDays: staleAfter,
  }

  const signOutAction = async () => {
    'use server'
    await signOut({ redirectTo: '/signin' })
  }

  return (
    <Shell user={user} current="companies" signOut={signOutAction}>
      <p className="crumb"><a href="/companies">← Companies</a></p>
      <h1>{company.name ?? company.domain}</h1>
      <p className="lede">
        {isNoSiteDomain(company.domain) ? <span>no website of its own</span> : <span className="mono">{company.domain}</span>}
        {isNoSiteDomain(company.domain) ? null : score ? (
          <>
            {' · '}
            {score.disqualifiedReason
              ? <>disqualified — {score.disqualifiedReason}</>
              : <>{score.score}/100 · {score.tier || 'below threshold'}</>}
          </>
        ) : (
          ' · never scanned'
        )}
      </p>
      {can(principal, 'chat:use') ? (
        <p style={{ margin: '-4px 0 14px' }}>
          <a className="cta cta-secondary" href={askLink(askAboutCompany(company.domain))}>
            <Sparkles aria-hidden="true" style={{ width: 14, height: 14, verticalAlign: '-2px', marginRight: 6 }} />
            Ask the assistant about this company
          </a>
        </p>
      ) : null}
      {/* At a glance (2026-10-16): the cards below, in a dozen lines — derived, never evidence. */}
      <SummarySlot {...slot} />
      <CompanyEditSlot {...slot} />
      <OpportunitiesSlot {...slot} />
      <ShareSlot {...slot} />
      <ResearchSlot {...slot} isOwner={user.role === 'owner'} />
      <QuotesSlot {...slot} />

      {isNoSiteDomain(company.domain) ? (
        <div className="note" style={{ marginTop: 18 }}>
          This business has no website of its own on record, so there is nothing to scan. What it needs is read from its
          listing, above.
        </div>
      ) : !found ? (
        <div className="note">
          <strong>This company has never been scanned.</strong> There are no findings, and none are
          invented to fill the space. Run <code>npm run scan -- {company.domain}</code>.
        </div>
      ) : !found.scan.ok ? (
        <div className="note note-warn">
          <strong>The last scan never reached the site.</strong>{' '}
          <span className="mono">{found.scan.error}</span>
          <br />
          Nothing was observed, so nothing is claimed. The company is disqualified as unreachable
          rather than scored as though it had failings.
        </div>
      ) : (
        <>
          {staleGaps.length ? (
            <div className="note note-warn">
              <strong>These {staleGaps.length} findings are stale.</strong> They were observed more
              than {staleAfter} days ago and must be re-verified before appearing in anything
              outbound. Run <code>npm run scan -- {company.domain}</code>.
            </div>
          ) : null}

          <h2>What was observed from the outside</h2>
          <p className="lede">
            Everything below came from {company.domain}&apos;s own public pages — the homepage
            response headers, conventional public paths, and the TLS certificate the server
            presents. Nothing private was accessed. This is posture review from the outside, not a
            security test.
          </p>

          {gaps.length === 0 ? (
            <p className="muted">No gaps were observed.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Signal</th>
                  <th style={{ textAlign: 'right' }}>Weight</th>
                  <th>What was observed</th>
                  <th>Evidence</th>
                </tr>
              </thead>
              <tbody>
                {gaps.map((f) => (
                  <tr key={f.id} className={stale ? 'row-stale' : undefined}>
                    <td className="mono">
                      {f.signalKey}
                      {stale ? <span className="pill pill-stale">stale</span> : null}
                    </td>
                    <td className="mono" style={{ textAlign: 'right' }}>{f.weight}</td>
                    <td>{icp?.signals[f.signalKey]?.why ?? f.detail ?? '—'}</td>
                    <td>
                      <dl className="evidence">
                        {evidenceLines(f.evidence).map(([k, v]) => (
                          <div key={k}>
                            <dt>{k}</dt>
                            {/*
                              Not truncated. This is the raw evidence a finding
                              is judged on, and cutting it at 200 characters cut
                              JSON mid-object and cut the verification URL off
                              the end of the very lines an operator needs to
                              check a claim before sending it. The clamp is
                              visual — `.evidence dd` scrolls — so the whole
                              value stays selectable and copyable.
                            */}
                            <dd className="mono">{v}</dd>
                          </div>
                        ))}
                      </dl>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {inPlace.length ? (
            <>
              <h2>Already in place</h2>
              <p className="mono muted">{inPlace.map((f) => f.signalKey).join('  ·  ')}</p>
            </>
          ) : null}

          {notObserved.length ? (
            <>
              <h2>Not observed</h2>
              <div className="note">
                <strong>These were not checked successfully, so nothing is claimed about them.</strong>
                <p style={{ margin: '8px 0 0' }}>
                  They score zero and are excluded from the denominator — a blocked fetch is not
                  evidence of a gap. They are listed here so the coverage of this scan is visible,
                  not as findings.
                </p>
                <ul>
                  {notObserved.map((f) => (
                    <li key={f.id}>
                      <span className="mono">{f.signalKey}</span>
                      {f.detail ? <> — <span className="muted">{f.detail}</span></> : null}
                    </li>
                  ))}
                </ul>
              </div>
            </>
          ) : null}

          <InformationalSlot {...slot} />

          <h2>Scan</h2>
          <table>
            <tbody>
              <tr><th>Ran at</th><td className="mono">{new Date(found.scan.ranAt).toISOString()}</td></tr>
              <tr><th>Reached the site</th><td className="mono">{found.scan.ok ? 'yes' : 'no'}</td></tr>
              <tr><th>Signals observed</th><td className="mono">{gaps.length + inPlace.length} of {scoredRows.length}</td></tr>
              <tr><th>Score computed</th><td className="mono">{score ? new Date(score.computedAt).toISOString() : '—'}</td></tr>
            </tbody>
          </table>
        </>
      )}
      <EvidencePanelsSlot {...slot} />
      <CompanyActions
        companyId={company.id}
        companyDomain={company.domain}
        contacts={contacts.map((c) => ({ id: c.id, name: [c.firstName, c.lastName].filter(Boolean).join(' ') || c.email || 'unnamed' }))}
        dealStage={deal?.stage ?? null}
        canWrite={can(principal, 'deals:write')}
        canGenerate={canGenerate}
      />

      {meetings.length > 0 || proposals.length > 0 ? (
        <section className="card" style={{ marginTop: 18 }}>
          {meetings.length > 0 ? (
            <>
              <h2 style={{ marginTop: 0 }}>Meetings</h2>
              <table>
                <thead><tr><th>When</th><th>Title</th><th>Source</th><th></th></tr></thead>
                <tbody>
                  {meetings.map((m) => (
                    <tr key={m.id} className={m.cancelledAt ? 'row-stale' : undefined}>
                      <td className="mono">{inZone(m.startsAt, m.timeZone)}</td>
                      <td>{m.title ?? '—'}{m.cancelledAt ? <span className="pill pill-stale">cancelled</span> : null}</td>
                      <td className="mono">{m.source.replace(/_/g, ' ')}</td>
                      <td>
                        <span className="row-actions">
                          <a href={`/meetings/${m.id}`}>Brief →</a>
                          {/* No outcome recorded: one booked by mistake, or with somebody who does not exist. */}
                          {can(principal, 'deals:write') && mayDeleteMeeting(m.outcome, replacements.has(m.id)) ? (
                            <DeleteButton url={`/api/meetings/${m.id}`} kind="meeting" confirm={CONFIRM_WORDS.meeting} />
                          ) : null}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : null}
          {proposals.length > 0 ? (
            <>
              <h2 style={{ marginTop: meetings.length > 0 ? 22 : 0 }}>Proposals</h2>
              <table>
                <thead><tr><th>Title</th><th>Status</th><th>Estimate</th><th>Generated</th><th></th></tr></thead>
                <tbody>
                  {proposals.map((p) => (
                    <tr key={p.id}>
                      <td><a href={`/proposals/${p.id}`}>{p.title}</a></td>
                      <td><span className={`tag${p.status === 'accepted' ? ' on' : p.status === 'declined' || p.status === 'withdrawn' ? ' warn' : ''}`}>{p.status}</span></td>
                      <td className="mono">
                        {p.totalLow != null && p.totalHigh != null
                          ? `${p.currency} ${p.totalLow.toLocaleString('en-US')}–${p.totalHigh.toLocaleString('en-US')}`
                          : 'effort only'}
                      </td>
                      <td className="mono"><When iso={p.generatedAt.toISOString()} mode="date" /></td>
                      <td>
                        {can(principal, 'deals:write') && mayDeleteProposal(p.status) ? (
                          <DeleteButton url={`/api/proposals/${p.id}`} kind="proposal" confirm={CONFIRM_WORDS.proposal} />
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : null}
        </section>
      ) : null}

      <ContactsPanel
        companyId={company.id}
        canWrite={can(principal, 'contacts:write')}
        contacts={contacts.map((c) => {
          // Where each address came from (0029), worded once for every screen.
          const from = contactAddressSources(c)
          return {
            id: c.id,
            name: [c.firstName, c.lastName].filter(Boolean).join(' ') || c.email || 'unnamed',
            title: c.title,
            email: c.email,
            phone: c.phone,
            emailFrom: from.email,
            phoneFrom: from.phone,
            linkedinUrl: c.linkedinUrl,
            timeZone: c.timeZone,
            pausedAt: c.pausedAt ? c.pausedAt.toISOString() : null,
            pausedReason: c.pausedReason,
            consents: c.consents.map((k) => ({ channel: k.channel, granted: k.granted, source: k.source })),
          }
        })}
      />
      <NotesSlot {...slot} />

      <section className="card" style={{ marginTop: 18 }}>
        <h2>Conversation</h2>
        {deal ? (
          <p className="muted" style={{ fontSize: 12.5, marginTop: 0 }}>
            Deal stage <strong>{deal.stage}</strong>
            {deal.nextAction ? <> · next: {deal.nextAction}</> : null}
          </p>
        ) : null}
        {thread.length === 0 ? (
          <p className="muted" style={{ fontSize: 13 }}>Nothing has been sent or received yet.</p>
        ) : (
          <div className="thread">
            {thread.map((t) => {
              // A LinkedIn message's words are printed only where /tasks would
              // print them: never before Start hands them over, and not while
              // the step is open and its re-check withholds them. Not printed
              // means not sent to the browser at all.
              const held = withheld.get(t.id)
              return (
                <div key={t.id} className={`touch touch-${t.direction}`}>
                  <div className="touch-head">
                    <span className="pill">{t.direction === 'in' ? 'reply' : t.channel}</span>
                    <span className={`tag${t.status === 'sent' || t.status === 'replied' ? ' on' : t.status === 'refused' || t.status === 'failed' ? ' warn' : ''}`}>
                      {t.status}
                      {t.refusalCode ? ` — ${t.refusalCode.replace(/_/g, ' ')}` : ''}
                    </span>
                    <span className="muted" style={{ fontSize: 12 }}>
                      <When iso={(t.sentAt ?? t.createdAt).toISOString()} />
                      {t.recipient ? ` · ${t.recipient}` : ''}
                    </span>
                  </div>
                  {held ? (
                    <div className="muted" style={{ fontSize: 12.5 }}>{linkedinHeldLine(held, t.status)}</div>
                  ) : (
                    <>
                      {t.subject ? <div style={{ fontSize: 13.5, fontWeight: 600 }}>{t.subject}</div> : null}
                      {t.body ? <pre className="mono touch-body">{t.body}</pre> : null}
                    </>
                  )}
                  {t.error ? <div className="err-line">{t.error}</div> : null}
                  {(() => {
                    // 0019: an SMS delivery report, its own line beside the
                    // status — a report never moves `status` (delivery-view.ts).
                    const d = deliveryLine(t)
                    if (!d) return null
                    return (
                      <div className={d.tone === 'warn' ? 'err-line' : 'muted'} style={{ fontSize: 12.5 }}>
                        {d.text}
                        {d.at ? <> · <When iso={d.at.toISOString()} /></> : null}
                      </div>
                    )
                  })()}
                  {t.decisionNote ? <div className="muted" style={{ fontSize: 12.5 }}>Note: {t.decisionNote}</div> : null}
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* An owner's, as both routes are. Delete everywhere (2026-10-22): the company, its people and every
          row about them, the suppression list and the audit log kept; the careful delete (2026-10-15) beside it. */}
      {can(principal, 'users:write') ? (
        <section style={{ marginTop: 28 }} aria-label="Delete this company">
          <p className="muted" style={{ margin: '0 0 8px', fontSize: 12.5 }}>
            Delete everywhere removes this company, its people and every record about them — messages and replies,
            calls, deals, quotes, proposals, meetings, tasks, notes, scans and research. What stays: the suppression
            list, with every “no” here put on it first; for {PURGE_KEEPS_SENT_DAYS} days, the address each email that
            already went was sent to, so an unsubscribe from it is still recorded; what chat threads, approval cards
            and saved memories already say about it; and the audit log.
          </p>
          <DeleteEverywhere
            companyId={company.id}
            name={company.name ?? (isNoSiteDomain(company.domain) ? 'this business' : company.domain)}
            noWebsite={isNoSiteDomain(company.domain)}
          />
          <DeleteCompany companyId={company.id} domain={company.domain} name={company.name} />
        </section>
      ) : null}
    </Shell>
  )
}

/**
 * Settings → Agents says when a helper's grants name nothing on offer
 * (review, 2026-10-23): the worker then offers chat no such helper, because
 * the CLI refused every job for one whose tools matched nothing.
 */
import { describe, expect, it } from 'vitest'
import { grantOffered, noGrantOffered } from '../src/lib/helper-grants'

const AVAILABLE = ['mcp__agency__get_icp', 'mcp__agency__read_page', 'mcp__exa__*']

describe('a helper’s grants on Settings → Agents', () => {
  it('reads an agency tool, a connector wildcard and a single tool of an enabled connector as on offer', () => {
    for (const entry of ['mcp__agency__get_icp', 'mcp__exa__*', 'mcp__exa__web_search_exa']) {
      expect(grantOffered(entry, AVAILABLE), entry).toBe(true)
    }
  })

  it('reads a switched-off connector, an agency tool that is not there and a built-in as not on offer', () => {
    for (const entry of ['mcp__tavily__*', 'mcp__tavily__search', 'mcp__agency__no_such', 'Bash', 'Agent']) {
      expect(grantOffered(entry, AVAILABLE), entry).toBe(false)
    }
  })

  it('flags a helper only when it lists tools and none is on offer', () => {
    expect(noGrantOffered(['mcp__tavily__*', 'Bash'], AVAILABLE)).toBe(true)
    expect(noGrantOffered(['mcp__tavily__*', 'mcp__agency__get_icp'], AVAILABLE)).toBe(false)
    // None listed is every tool chat has.
    expect(noGrantOffered([], AVAILABLE)).toBe(false)
  })
})

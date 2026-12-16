/**
 * `./tools/run-worker.sh --connectors` installs from the catalog what the
 * catalog page would put an Install button on — in its "Works today" and "A
 * named header" groups — and nothing else (2026-10-16).
 *
 * The rule is written twice: here in the page's `browserPresets`, which the
 * browser may import, and in `connectorKeysInstallable` in packages/db, which
 * may not import this app. This holds the two equal, order included, so a
 * preset the page stops offering is not installed from a terminal either.
 */
import { describe, expect, it } from 'vitest'
import { CONNECTOR_CATALOG } from '@agency/core'
import { connectorKeysInstallable } from '@agency/db'
import { browserPresets } from '../src/components/settings/connector-presets'

describe('--connectors and the catalog page', () => {
  it('offer the same presets, in the same order', () => {
    const page = browserPresets(CONNECTOR_CATALOG)
      .filter((p) => p.installable && (p.group === 'works-today' || p.group === 'named-header'))
      .map((p) => p.id)
    expect(page.length).toBeGreaterThan(0)
    expect(connectorKeysInstallable().map((p) => p.id)).toEqual(page)
  })
})

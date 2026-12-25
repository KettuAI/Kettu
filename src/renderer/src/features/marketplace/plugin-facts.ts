// Where a plugin runs, for the rows beside its page.

import type { TFunction } from 'i18next'
import type { MarketFact } from './market-ui'
import { RUNS_PROGRAMS } from './plugin-model'

/** Where a plugin runs: inside the sandbox, beside it, or not at all. */
export function runsFact(
  t: TFunction<'marketplace'>,
  script: boolean,
  permissions: readonly string[],
  program: boolean,
): MarketFact {
  return {
    label: t('market.facts.runs'),
    value: t(
      program || permissions.includes(RUNS_PROGRAMS)
        ? 'market.facts.outside'
        : script
          ? 'market.facts.sandbox'
          : 'market.facts.noCode',
    ),
  }
}

// What the page of an MCP server says of it before and after it is here: where it runs, how one
// signs in, and what happens once it is connected or installed.

import type { ReactNode } from 'react'
import {
  BotIcon,
  ComputerTerminal01Icon,
  GlobeIcon,
  Key01Icon,
  LockKeyIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { specInputs, specRuns, type McpSpec } from '@shared/marketplace'
import { formatServiceInputLabel, urlHost } from '@shared/marketplace-item'
import { currentLocale } from '@renderer/lib/i18n'
import { Shelf, Tray, TrayLine } from './market-ui'
import { useHereWord } from './market-numbers'
import { isHere, serviceSite } from './service-site'

/** The part that says what happens once it is here; `children` are lines of the thing's own. */
export function AfterServerShelf({
  spec,
  name,
  children,
}: {
  /** Null for one whose command is known only after its download. */
  spec: McpSpec | null
  name: string
  children?: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const here = useHereWord()
  const oauth = spec?.type === 'http' && spec.oauth !== undefined
  const needed = spec ? specInputs(spec).filter((input) => input.required) : []
  const names = needed.map((input) => formatServiceInputLabel(name, input))
  return (
    <Shelf
      title={t(spec?.type === 'http' ? 'market.item.afterConnect' : 'market.item.afterInstall')}
    >
      <Tray>
        {children}
        {spec?.type === 'stdio' && (
          <TrayLine
            icon={ComputerTerminal01Icon}
            title={t('market.next.command', { computer: here })}
            line={<code data-selectable="">{specRuns(spec)}</code>}
          />
        )}
        {spec?.type === 'http' && !oauth && (
          <TrayLine
            icon={GlobeIcon}
            title={t('market.next.address', { site: urlHost(spec.url) ?? spec.url })}
            line={
              isHere(spec)
                ? t('market.next.localLine', { computer: here })
                : t(needed.length > 0 ? 'market.next.nothingHere' : 'market.next.appLine')
            }
          />
        )}
        {oauth && (
          <TrayLine
            icon={LockKeyIcon}
            title={t(
              spec.oauth?.flow === 'device' ? 'market.next.signInCode' : 'market.next.signIn',
              { site: serviceSite(spec) ?? name },
            )}
            line={t('market.next.signInLine')}
          />
        )}
        {names.length > 0 && (
          <TrayLine
            icon={Key01Icon}
            title={t('market.next.secret', {
              name: new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(names),
            })}
            line={t('market.next.tokenLine')}
          />
        )}
        <TrayLine
          icon={BotIcon}
          title={t('market.next.everyAgent', { computer: here })}
          line={t('market.next.everyAgentLine')}
        />
      </Tray>
    </Shelf>
  )
}

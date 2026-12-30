// What was found in a repository or a folder: one line for each thing, to tick what to install.

import { useTranslation } from 'react-i18next'
import type { MarketInspectItem } from '@shared/market-inspect'
import { currentLocale } from '@renderer/lib/i18n'
import { LineButton } from './connect-steps'
import { DialogPart } from './market-dialog'
import { useStepsLine } from './flow-steps'
import { Tray, TrayChoice } from './market-ui'
import { homeShort } from './model'

/** `Bash(git:*)` as the program it lets run; null for any other tool. */
const program = (tool: string): string | null =>
  /^Bash\(([^\s:*)]+)[^)]*\)$/.exec(tool)?.[1] ?? null

const KINDS = {
  skill: 'market.one.skill',
  'agent-plugin': 'market.one.plugin',
  theme: 'market.one.theme',
  workflow: 'market.one.workflow',
  'mcp-server': 'market.one.mcp',
  'avatar-pack': 'market.one.avatarPack',
  card: 'market.one.card',
  'bot-template': 'market.one.botTemplate',
  role: 'market.one.role',
} as const

/** What a thing is and what is worth knowing before it comes in, each in a few words. */
function useFoundWords(): (item: MarketInspectItem, developed: boolean) => string {
  const { t } = useTranslation('marketplace')
  const steps = useStepsLine()
  return (item, developed) => {
    const { summary, version } = item
    const said: (string | number | null | undefined | false)[] = [version]
    switch (item.kind) {
      case 'skill': {
        const tools = summary?.allowedTools ?? []
        const programs = tools.map(program)
        const what = programs.every((name) => name !== null) ? programs : null
        const list = [...new Set(what ?? tools)].join(', ')
        said.push(
          tools.length > 0
            ? t(what ? 'market.add.runsUnasked' : 'market.add.usesUnasked', { what: list })
            : t(summary?.script ? 'market.facts.scripts' : 'market.add.textOnly'),
          item.installName && t('skills.localPreview.installsAs', { name: item.installName }),
        )
        break
      }
      case 'agent-plugin':
        said.push(
          summary?.tools && t('redesign.smartAdd.summaryTools', { count: summary.tools }),
          summary?.views && t('redesign.smartAdd.summaryViews', { count: summary.views }),
          summary?.permissions?.length &&
            t('redesign.smartAdd.summaryPerms', { count: summary.permissions.length }),
          developed && t('market.add.dev'),
        )
        break
      case 'theme': {
        const [mode] = summary?.modes ?? []
        said.push(
          summary?.modes?.length === 2
            ? t('market.facts.bothModes')
            : mode && t(`themes.modeOnly.${mode}`),
          summary?.options && t('redesign.smartAdd.summaryOptions', { count: summary.options }),
          summary?.hasFonts && t('redesign.smartAdd.summaryFonts'),
        )
        break
      }
      case 'workflow':
        said.push(
          summary?.steps &&
            steps(
              Array.from({ length: summary.steps }, (_, at) => ({
                name: '',
                by: at < (summary.waits ?? 0) ? 'you' : 'agent',
              })),
            ),
        )
        break
      default:
        said.push(item.description)
    }
    return [t(KINDS[item.kind]), ...said].filter(Boolean).join(' · ')
  }
}

export function FoundItems({
  items,
  at,
  chosen,
  developed = false,
  onChoose,
}: {
  items: readonly MarketInspectItem[]
  /** Which version of a repository was read, or where a folder is. */
  at: string
  chosen: ReadonlySet<string>
  /** A folder a plugin is made in, which Kettu goes on reading. */
  developed?: boolean
  onChoose: (next: ReadonlySet<string>) => void
}) {
  const { t } = useTranslation('marketplace')
  const words = useFoundWords()
  const fine = items.filter((item) => item.valid)
  const all = fine.length > 0 && fine.every((item) => chosen.has(item.key))
  return (
    <DialogPart
      label={
        <>
          <span title={at}>
            {t('market.add.found', {
              count: items.length,
              value: items.length.toLocaleString(currentLocale()),
            })}
          </span>
          {fine.length > 1 && (
            <LineButton
              onClick={() => onChoose(all ? new Set() : new Set(fine.map((item) => item.key)))}
            >
              {t(all ? 'redesign.import.deselectAll' : 'redesign.import.selectAll')}
            </LineButton>
          )}
        </>
      }
    >
      <Tray className="mkt-found-list">
        {items.map((item) => (
          <TrayChoice
            key={item.key}
            many
            on={item.valid && chosen.has(item.key)}
            disabled={!item.valid}
            title={
              <span title={item.subpath || homeShort(item.unpackedFrom ?? item.localPath ?? '')}>
                {item.name}
              </span>
            }
            line={
              item.valid ? (
                words(item, developed && !item.isFile)
              ) : (
                <span className="mkt-note--bad">
                  {item.problem || t('redesign.smartAdd.invalid')}
                </span>
              )
            }
            onSelect={() => {
              const next = new Set(chosen)
              if (!next.delete(item.key)) next.add(item.key)
              onChoose(next)
            }}
          />
        ))}
      </Tray>
    </DialogPart>
  )
}

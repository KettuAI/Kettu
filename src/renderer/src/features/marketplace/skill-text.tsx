// What a skill says to agents and how each agent takes it: its SKILL.md with the other files it
// brings, and the line that calls it.

import { useState } from 'react'
import { ArrowDown01Icon, File01Icon, UserMultipleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { harnessOf } from '@shared/agents'
import { guessLanguage } from '@shared/listing-locale'
import type { SkillFilesResult } from '@shared/marketplace'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { bytes } from '@renderer/lib/format'
import { useHostScope } from '@renderer/stores/host-scope'
import { useChoosableAgents } from './hooks'
import { ReadmeShelf } from './market-item-parts'
import { Shelf, Tray, TrayLine } from './market-ui'

/** The text without the fields on top that only agents read. */
function plainText(md: string): string {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)+/, '').trim() || md
}

export function SkillTextShelf({ files }: { files: SkillFilesResult | null }) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  if (!files) return null
  const text = plainText(files.skillMd)
  const others = files.files.filter((file) => file.path.toLowerCase() !== 'skill.md')
  const size = bytes(files.files.reduce((sum, file) => sum + file.size, 0))
  return (
    <ReadmeShelf
      title="SKILL.md"
      original={{ lang: guessLanguage(text), text }}
      foot={
        others.length > 0 && (
          <>
            <button
              type="button"
              className="mkt-fold"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              {t('itemPage.skill.moreFiles', { count: others.length, size })}
              <Icon icon={ArrowDown01Icon} size={12} />
            </button>
            {open && (
              <Tray className="mkt-lines--scroll">
                {others.map((file) => (
                  <TrayLine key={file.path} icon={File01Icon} title={<code>{file.path}</code>}>
                    <span>{bytes(file.size)}</span>
                  </TrayLine>
                ))}
              </Tray>
            )}
          </>
        )
      }
    />
  )
}

/** How many agents have a line of their own; the others share one. */
const AGENTS_SHOWN = 3

/** How it is used in each agent: by its command where the agent has one, or by saying the task. */
export function SkillUseShelf({ name }: { name: string }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const agents = useChoosableAgents().filter((agent) => agent.skills !== false)
  if (agents.length === 0) return null
  const command = (id: (typeof agents)[number]['id']) => harnessOf(id) === 'claude-code'
  // Several accounts of one agent use a skill the same way, so the first stands for them.
  const kinds = agents.filter(
    (agent, i) => agents.findIndex((other) => harnessOf(other.id) === harnessOf(agent.id)) === i,
  )
  const sorted = [...kinds.filter((a) => command(a.id)), ...kinds.filter((a) => !command(a.id))]
  const shown = sorted.length > AGENTS_SHOWN + 1 ? sorted.slice(0, AGENTS_SHOWN) : sorted
  return (
    <Shelf title={t('market.item.howToUse')}>
      <Tray>
        {shown.map((agent) => (
          <TrayLine
            key={agent.id}
            icon={<AgentMark agent={agent.id} size={17} hostId={hostId} dot={null} />}
            title={agent.name}
            line={t(command(agent.id) ? 'market.use.claude' : 'market.use.auto')}
          >
            {command(agent.id) ? (
              <code data-selectable="">/kettu:{name}</code>
            ) : (
              <span>{t('market.use.describe')}</span>
            )}
          </TrayLine>
        ))}
        {shown.length < sorted.length && (
          <TrayLine
            icon={UserMultipleIcon}
            title={t('market.use.others')}
            line={t('market.use.auto')}
          >
            <span>{t('market.use.describe')}</span>
          </TrayLine>
        )}
      </Tray>
    </Shelf>
  )
}

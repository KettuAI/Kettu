// Starter overlay shown on an empty diagram page: four visual templates (flowchart, swimlanes,
// mind map, architecture) plus "Ask <agent> to draw", "Paste Mermaid", and "Draw from scratch".

import { useMemo } from 'react'
import { SourceCodeIcon, SparklesIcon, SquareIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { DiagramPage } from '@shared/diagram/format'
import {
  buildDiagramTemplate,
  DIAGRAM_TEMPLATE_IDS,
  type DiagramTemplateId,
  type DiagramTemplateWords,
} from '@shared/diagram/templates'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { PagePicture } from '@renderer/viewers/diagram/page-drawing'
import { drawingOf } from './use-diagram'
import { useShell } from './viewer-shell-context'

export function DiagramEmpty({
  pageId,
  pageName,
  agentName,
  canAsk,
  onPickTemplate,
  onAsk,
  onPasteMermaid,
  onDrawBlank,
}: {
  pageId: string
  pageName: string
  /** Session's active agent name for "Ask X to draw"; null falls back to generic copy. */
  agentName: string | null
  canAsk: boolean
  onPickTemplate: (page: DiagramPage) => void
  onAsk: () => void
  onPasteMermaid: () => void
  onDrawBlank: () => void
}) {
  const { t } = useTranslation('artifacts')
  const { tier } = useShell()

  const words = useMemo<DiagramTemplateWords>(
    () => ({
      flow: {
        start: t('diagram.edit.empty.words.flow.start'),
        step: t('diagram.edit.empty.words.flow.step'),
        check: t('diagram.edit.empty.words.flow.check'),
        done: t('diagram.edit.empty.words.flow.done'),
        revise: t('diagram.edit.empty.words.flow.revise'),
        yes: t('diagram.edit.empty.words.flow.yes'),
        no: t('diagram.edit.empty.words.flow.no'),
      },
      lane: {
        requester: t('diagram.edit.empty.words.lane.requester'),
        handler: t('diagram.edit.empty.words.lane.handler'),
        reviewer: t('diagram.edit.empty.words.lane.reviewer'),
        submit: t('diagram.edit.empty.words.lane.submit'),
        handle: t('diagram.edit.empty.words.lane.handle'),
        approve: t('diagram.edit.empty.words.lane.approve'),
        done: t('diagram.edit.empty.words.lane.done'),
        pass: t('diagram.edit.empty.words.lane.pass'),
        return: t('diagram.edit.empty.words.lane.return'),
      },
      mind: {
        topic: t('diagram.edit.empty.words.mind.topic'),
        first: t('diagram.edit.empty.words.mind.first'),
        second: t('diagram.edit.empty.words.mind.second'),
        third: t('diagram.edit.empty.words.mind.third'),
        detail1: t('diagram.edit.empty.words.mind.detail1'),
        detail2: t('diagram.edit.empty.words.mind.detail2'),
      },
      arch: {
        client: t('diagram.edit.empty.words.arch.client'),
        gateway: t('diagram.edit.empty.words.arch.gateway'),
        serviceA: t('diagram.edit.empty.words.arch.serviceA'),
        serviceB: t('diagram.edit.empty.words.arch.serviceB'),
        database: t('diagram.edit.empty.words.arch.database'),
      },
    }),
    [t],
  )

  const templates = useMemo(
    () =>
      DIAGRAM_TEMPLATE_IDS.map((tplId: DiagramTemplateId) => {
        const built = buildDiagramTemplate(tplId, pageId, pageName, words)
        return {
          id: tplId,
          label: t(`diagram.edit.empty.templates.${tplId}`),
          page: built,
          drawing: drawingOf(built),
        }
      }),
    [pageId, pageName, words, t],
  )

  return (
    <div
      data-over=""
      className="k-dgm-empty"
      data-tier={tier}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <h3 className="k-dgm-empty__title">{t('diagram.edit.empty.heading')}</h3>
      <div className="k-dgm-empty__grid">
        {templates.map((tpl) => (
          <button
            key={tpl.id}
            type="button"
            className="k-dgm-tpl"
            onClick={() => onPickTemplate(tpl.page)}
          >
            <span className="k-dgm-tpl__pv" aria-hidden>
              <PagePicture drawing={tpl.drawing} title={tpl.label} margin={18} most={1} />
            </span>
            <span className="k-dgm-tpl__name">{tpl.label}</span>
          </button>
        ))}
      </div>
      <div className="k-dgm-empty__acts">
        {canAsk && (
          <Button
            variant="secondary"
            size="sm"
            icon={<Icon icon={SparklesIcon} size={16} stroke={1.9} />}
            onClick={onAsk}
          >
            {agentName
              ? t('diagram.edit.empty.askAgent', { agent: agentName })
              : t('diagram.edit.empty.askGeneric')}
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          icon={<Icon icon={SourceCodeIcon} size={16} stroke={1.9} />}
          onClick={onPasteMermaid}
        >
          {t('diagram.edit.empty.pasteMermaid')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          icon={<Icon icon={SquareIcon} size={16} stroke={1.9} />}
          onClick={onDrawBlank}
        >
          {t('diagram.edit.empty.drawBlank')}
        </Button>
      </div>
    </div>
  )
}

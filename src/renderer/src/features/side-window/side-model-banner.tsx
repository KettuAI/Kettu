// The single-line amber cost/takeover strip tucked onto the top edge of a side chat's composer.

import type { ReactNode } from 'react'
import { Timer02Icon, UserStar01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { tokens } from '@renderer/lib/format'
import type { SideBannerState } from './side-model-state'

export function SideModelBanner({
  banner,
  onRevert,
}: {
  banner: SideBannerState
  onRevert: () => void
}): ReactNode {
  const { t } = useTranslation('session')

  if (banner.kind === 'model') {
    const tip =
      banner.heldName && banner.heldName !== banner.selectedName
        ? t('side.model.costTip', { model: banner.selectedName, back: banner.heldName })
        : t('side.model.costTipNoBack', { model: banner.selectedName })
    return (
      <div className="ks-side-cost" data-side-model-banner="" role="status">
        <span className="ks-side-cost__icon" aria-hidden="true">
          <Glyph icon={Timer02Icon} size={15} />
        </span>
        <Tooltip>
          <TooltipTrigger render={<div className="ks-side-cost__body" />}>
            {banner.tokens !== null && banner.tokens > 0 ? (
              <span className="ks-side-cost__line">
                <span className="ks-side-cost__lead">{t('side.model.costLead')}</span>
                <b className="ks-side-cost__num">
                  {t('side.model.costAmount', { tokens: tokens(banner.tokens) })}
                </b>
                <span className="ks-side-cost__tail">{t('side.model.costTail')}</span>
              </span>
            ) : (
              <span className="ks-side-cost__line">
                <span className="ks-side-cost__lead">{t('side.model.costUnknown')}</span>
              </span>
            )}
          </TooltipTrigger>
          <TooltipContent side="top" align="start" className="max-w-72">
            {tip}
          </TooltipContent>
        </Tooltip>
        <button
          type="button"
          className="ks-side-cost__back"
          data-side-model-revert=""
          onClick={onRevert}
        >
          {t('side.model.revert')}
        </button>
      </div>
    )
  }

  if (banner.kind === 'takeover') {
    const subline =
      banner.cannotHold === 'ask'
        ? t('side.model.cannotHoldAsk')
        : banner.cannotHold === 'no-ask'
          ? t('side.model.cannotHoldNoAsk')
          : null
    const tip = t('side.model.takeoverTip', { agent: banner.targetName })
    return (
      <div
        className="ks-side-cost"
        data-side-model-banner=""
        data-two={subline ? '' : undefined}
        role="status"
      >
        <span className="ks-side-cost__icon" aria-hidden="true">
          <AgentMark agent={banner.agentId} size={15} hostId={banner.hostId} />
        </span>
        <Tooltip>
          <TooltipTrigger render={<div className="ks-side-cost__body" />}>
            <span className="ks-side-cost__line">
              <span className="ks-side-cost__lead">
                {t('side.model.takeover', { agent: banner.targetName })}
              </span>
            </span>
            {subline && <span className="ks-side-cost__sub">{subline}</span>}
          </TooltipTrigger>
          <TooltipContent side="top" align="start" className="max-w-72">
            {tip}
          </TooltipContent>
        </Tooltip>
        <button
          type="button"
          className="ks-side-cost__back"
          data-side-model-revert=""
          onClick={onRevert}
        >
          {t('side.model.revert')}
        </button>
      </div>
    )
  }

  const roleText =
    banner.action === 'set'
      ? t('side.model.roleChange', { role: banner.roleTitle })
      : t('side.model.roleClear', { role: banner.roleTitle })
  return (
    <div className="ks-side-cost" data-side-model-banner="" role="status">
      <span className="ks-side-cost__icon" aria-hidden="true">
        <Glyph icon={UserStar01Icon} size={15} />
      </span>
      <div className="ks-side-cost__body">
        <span className="ks-side-cost__line">
          <span className="ks-side-cost__lead" title={roleText}>
            {roleText}
          </span>
        </span>
      </div>
      <button
        type="button"
        className="ks-side-cost__back"
        data-side-model-revert=""
        onClick={onRevert}
      >
        {t('side.model.revert')}
      </button>
    </div>
  )
}

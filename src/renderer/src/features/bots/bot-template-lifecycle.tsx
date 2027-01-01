// Bot Settings › Lifecycle rows for publishing or exporting a sanitized Bot template bundle.

import { useState } from 'react'
import { Folder02Icon, Store01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotView } from '@shared/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { openPublishFolder } from '@renderer/features/marketplace/publish-flow'
import { SetButton } from '@renderer/features/settings/controls'
import { PlainRow } from './entry-rows'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useBotsStore } from '@renderer/stores/bots'
import {
  exportBotTemplateFromBot,
  preparePublishBotTemplateFromBot,
} from '@renderer/stores/market-templates'
import { closeBotManage } from '@renderer/stores/view'

export function BotTemplateLifecycleRows({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const botHome = useBotsStore((s) => s.homes[bot.id] ?? null)
  const [publishing, setPublishing] = useState(false)
  const [exportingTpl, setExportingTpl] = useState(false)

  const handlePublishTemplate = async () => {
    if (publishing) return
    setPublishing(true)
    try {
      const res = await preparePublishBotTemplateFromBot(botHome, bot.id)
      if (res.warnings.length > 0) {
        toast(t('manage.publishTemplateWarnings'), undefined, {
          tone: 'warning',
          description: res.warnings[0],
        })
      }
      closeBotManage()
      openPublishFolder({ path: res.folder, draftId: null })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setPublishing(false)
    }
  }

  const handleExportTemplate = async () => {
    if (exportingTpl || isWeb) return
    setExportingTpl(true)
    try {
      const dir = await window.kettu.dialogs.choosePath('folder')
      if (!dir) return
      const res = await exportBotTemplateFromBot(botHome, bot.id, dir)
      toast(t('manage.exportTemplateDone', { name: bot.name }), undefined, {
        tone: res.warnings.length > 0 ? 'warning' : 'success',
        description: res.warnings[0] ?? res.folder,
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setExportingTpl(false)
    }
  }

  return (
    <>
      <PlainRow name={t('manage.publishTemplateTitle')} line={t('manage.publishTemplateHint')}>
        <SetButton
          icon={<Icon icon={Store01Icon} size={14} />}
          disabled={publishing}
          onClick={() => void handlePublishTemplate()}
        >
          {t('manage.publishTemplate')}
        </SetButton>
      </PlainRow>
      {!isWeb && botHome === null && (
        <PlainRow name={t('manage.exportTemplateTitle')} line={t('manage.exportTemplateHint')}>
          <SetButton
            icon={<Icon icon={Folder02Icon} size={14} />}
            disabled={exportingTpl}
            onClick={() => void handleExportTemplate()}
          >
            {t('manage.exportTemplate')}
          </SetButton>
        </PlainRow>
      )}
    </>
  )
}

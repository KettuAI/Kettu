import { css as shellCss } from '@renderer/components/affect/app-shell'
import { css as generalCss } from '@renderer/components/affect/settings-general'
import { css as modelsCss } from '@renderer/components/affect/settings-models'
import { css as preferencesCss } from '@renderer/components/affect/settings-preferences'
import { css as securityCss } from '@renderer/components/affect/settings-security'

/** The Settings stylesheets New Bot and Manage draw their cards, rows and controls with. */
export function BotSettingsStyles() {
  return (
    <>
      <style href="ui-app-shell" precedence="default">
        {shellCss}
      </style>
      <style href="ui-settings-general" precedence="default">
        {generalCss}
      </style>
      <style href="ui-settings-security" precedence="default">
        {securityCss}
      </style>
      <style href="ui-settings-models" precedence="default">
        {modelsCss}
      </style>
      <style href="ui-settings-preferences" precedence="default">
        {preferencesCss}
      </style>
    </>
  )
}

// Types every `t()` call against the English catalog. Add a namespace here when you add its files.

import 'i18next'
import type agents from './locales/en/agents.json'
import type app from './locales/en/app.json'
import type artifacts from './locales/en/artifacts.json'
import type board from './locales/en/board.json'
import type bots from './locales/en/bots.json'
import type browser from './locales/en/browser.json'
import type common from './locales/en/common.json'
import type components from './locales/en/components.json'
import type composer from './locales/en/composer.json'
import type control from './locales/en/control.json'
import type devices from './locales/en/devices.json'
import type files from './locales/en/files.json'
import type git from './locales/en/git.json'
import type hosts from './locales/en/hosts.json'
import type marketplace from './locales/en/marketplace.json'
import type onboarding from './locales/en/onboarding.json'
import type permissions from './locales/en/permissions.json'
import type pluginViews from './locales/en/plugin-views.json'
import type remoteDesktop from './locales/en/remoteDesktop.json'
import type report from './locales/en/report.json'
import type overview from './locales/en/overview.json'
import type routines from './locales/en/routines.json'
import type session from './locales/en/session.json'
import type settings from './locales/en/settings.json'
import type requests from './locales/en/requests.json'
import type shell from './locales/en/shell.json'
import type sidebar from './locales/en/sidebar.json'
import type ssh from './locales/en/ssh.json'
import type star from './locales/en/star.json'
import type tasks from './locales/en/tasks.json'
import type terminal from './locales/en/terminal.json'
import type tray from './locales/en/tray.json'
import type updates from './locales/en/updates.json'
import type usage from './locales/en/usage.json'
import type viewers from './locales/en/viewers.json'
import type web from './locales/en/web.json'

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'common'
    returnNull: false
    resources: {
      agents: typeof agents
      app: typeof app
      artifacts: typeof artifacts
      board: typeof board
      bots: typeof bots
      browser: typeof browser
      common: typeof common
      components: typeof components
      composer: typeof composer
      control: typeof control
      devices: typeof devices
      files: typeof files
      git: typeof git
      hosts: typeof hosts
      marketplace: typeof marketplace
      onboarding: typeof onboarding
      permissions: typeof permissions
      'plugin-views': typeof pluginViews
      remoteDesktop: typeof remoteDesktop
      report: typeof report
      overview: typeof overview
      routines: typeof routines
      session: typeof session
      settings: typeof settings
      requests: typeof requests
      shell: typeof shell
      sidebar: typeof sidebar
      ssh: typeof ssh
      star: typeof star
      tasks: typeof tasks
      terminal: typeof terminal
      tray: typeof tray
      updates: typeof updates
      usage: typeof usage
      viewers: typeof viewers
      web: typeof web
    }
  }
}

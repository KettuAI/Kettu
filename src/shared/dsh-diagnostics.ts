// Read-only profile, plugin, and load diagnostic types for DeepSeek Harness settings.

export type DshPluginStatus = 'enabled' | 'disabled' | 'installed'

export interface DshProfilePlugin {
  /** Package name (e.g. `@scope/plugin`) or plugin identifier from `cordis.patch.yml`. */
  name: string
  /** Installed version or dependency range when available. */
  version: string | null
  /** Localized or declared plugin title when available. */
  title: string | null
  /** Short plugin description when available. */
  description: string | null
  /** Effective state in the active Kettu profile. */
  status: DshPluginStatus
  /** Whether declared in profile `package.json` / bundles or in `cordis.patch.yml`. */
  source: 'bundle' | 'patch'
  /** True when the plugin declares native DSH client UI modules that Kettu does not render. */
  hasClientUi?: boolean
}

export interface DshOtherProfilePlugin {
  /** Package name or plugin identifier installed in another DSH profile. */
  name: string
  /** Installed version or dependency range when available. */
  version: string | null
  /** Localized or declared plugin title when available. */
  title: string | null
  /** Short plugin description when available. */
  description: string | null
  /** Names of other DSH profiles (such as `desktop`, `web`) where this plugin is installed. */
  profiles: string[]
  /** True when enabled in at least one of those profiles. */
  enabledInOther: boolean
  /** True when the plugin declares native DSH client UI modules that Kettu does not render. */
  hasClientUi?: boolean
}

export type DshPluginWarningKind = 'skipped' | 'incompatible' | 'warning' | 'failed'

export interface DshPluginWarning {
  /** Plugin or bundle package name when identifiable, else null. */
  plugin: string | null
  kind: DshPluginWarningKind
  /** Redacted, concise diagnostic summary (secrets and home paths sanitized). */
  message: string
  /** Whether captured from live runtime stderr or static profile/config inspection. */
  source: 'runtime' | 'config'
}

export interface DshHarnessDiagnostics {
  /** Active DSH profile Kettu uses for the detected version (`sdk-preset` or `sdk`). */
  profile: string
  /** True when the active profile supports Agent Presets (`sdk-preset`). */
  supportsPresets: boolean
  /** Whether the configured DSH home directory exists on disk. */
  homeExists: boolean
  /** Whether the active profile directory has been initialized on disk. */
  profileExists: boolean
  /** Third-party or optional plugins configured in the active profile. */
  activePlugins: DshProfilePlugin[]
  /** Plugins installed in other DSH profiles (e.g. `desktop`, `web`) but not in Kettu's profile. */
  otherProfilePlugins: DshOtherProfilePlugin[]
  /** Names of other DSH profiles discovered under `<DSH_HOME>/profiles/`. */
  otherProfiles: string[]
  /** Redacted plugin/bundle warnings, skips, compatibility issues, and activation failures. */
  warnings: DshPluginWarning[]
  /** Epoch milliseconds when this snapshot was read. */
  scannedAt: number
}

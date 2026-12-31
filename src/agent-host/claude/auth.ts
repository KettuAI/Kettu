import type { Platform } from '@shared/platform'
import type { AuthMethodInfo } from '../connection'
import { getEnv, type Env } from '../find-command'
import { t } from '../i18n'

/** Builds Claude Code's terminal sign-in methods for local or remote/SSH environments. */
export function claudeAuthMethods(
  env: Env,
  command?: string | null,
  platform: Platform = process.platform === 'win32'
    ? 'win32'
    : process.platform === 'linux'
      ? 'linux'
      : 'darwin',
): AuthMethodInfo[] {
  const remote = Boolean(
    getEnv(env, 'NO_BROWSER', platform) ||
    getEnv(env, 'SSH_CONNECTION', platform) ||
    getEnv(env, 'SSH_CLIENT', platform) ||
    getEnv(env, 'SSH_TTY', platform),
  )
  const cli = command?.trim() || 'claude'
  const terminal = (
    id: string,
    name: string,
    description: string,
    args: string[],
  ): AuthMethodInfo => ({
    id,
    name,
    description,
    type: 'terminal',
    command: cli,
    args,
    env: {},
  })
  return remote
    ? [terminal('claude-login', t('claude.auth.login'), t('claude.auth.loginDescription'), [])]
    : [
        terminal(
          'claude-ai-login',
          t('claude.auth.subscription'),
          t('claude.auth.subscriptionDescription'),
          ['auth', 'login', '--claudeai'],
        ),
        terminal('console-login', t('claude.auth.console'), t('claude.auth.consoleDescription'), [
          'auth',
          'login',
          '--console',
        ]),
      ]
}

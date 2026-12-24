// The parent's side of `remote-host:resolve-proxy`, for the desktop app and the daemon alike.

import type { MainToRemoteHost, RemoteHostToMain } from '@shared/host-control'

const MAX_URL = 2048

/** Answers the remote host's question for the system's proxy, null when there is none to tell. */
export async function answerProxyCall(
  message: Extract<RemoteHostToMain, { type: 'remote-host:resolve-proxy' }>,
  resolve: ((url: string) => Promise<string | null>) | undefined,
  post: (answer: MainToRemoteHost) => void,
): Promise<void> {
  const { callId, url } = message
  if (!Number.isSafeInteger(callId)) return
  const parsed = typeof url === 'string' && url.length <= MAX_URL ? URL.parse(url) : null
  const asked = parsed?.protocol === 'https:' || parsed?.protocol === 'http:'
  const proxy = asked && resolve ? await resolve(parsed.href).catch(() => null) : null
  post({ type: 'remote-host:proxy-result', callId, proxy })
}

// An ACP agent's handshake without a sign-in: `initialize` (negotiating ACP v2 with automatic
// fallback to v1), then `session/new`, which an agent that needs a sign-in refuses with ACP's
// auth_required error. That refusal is where the check stops; any other error fails it.

import { brief, CheckFailure, expect, startRpc } from './common.mjs'

/** ACP's error for a request that needs the user to sign in first. */
const AUTH_REQUIRED = -32000

export async function acpHandshake(file, args, { version, ctx, env }) {
  ctx.step = 'initialize'
  const rpc = startRpc(file, args, { cwd: ctx.work, env, log: ctx.log })
  try {
    const info = { name: 'Kettu', title: 'Kettu', version: '0.0.0' }
    const v1Capabilities = { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
    const v2Capabilities = {}

    let init = await rpc.request('initialize', {
      protocolVersion: 2,
      info,
      capabilities: v2Capabilities,
      clientInfo: info,
      clientCapabilities: v1Capabilities,
    })
    if (init.error) {
      // Fall back to strict ACP v1 params for legacy agents that reject version 2 or extra fields.
      init = await rpc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: v1Capabilities,
        clientInfo: info,
      })
    }
    if (init.error) throw new CheckFailure(`initialize failed: ${brief(init.error)}`)
    const answer = init.result
    ctx.log.add(`initialize: ${brief(answer, 600)}`)
    expect(
      answer?.protocolVersion === 1 || answer?.protocolVersion === 2,
      `initialize agreed on protocol ${brief(answer?.protocolVersion)}`,
    )
    const reported =
      answer?.protocolVersion === 2 ? answer.info?.version : answer.agentInfo?.version
    if (typeof reported === 'string') {
      // Muse Code reports its version without the release suffix, as 1.4.23 for 1.4.23-R8977.1.
      expect(
        reported === version || version.startsWith(`${reported}-`),
        `initialize reported version ${reported}, not ${version}`,
      )
    }

    ctx.step = 'session'
    const sessionParams =
      answer.protocolVersion === 2 ? { cwd: ctx.work } : { cwd: ctx.work, mcpServers: [] }
    const session = await rpc.request('session/new', sessionParams)
    if (session.result) {
      expect(
        typeof session.result.sessionId === 'string',
        `session/new gave no session: ${brief(session.result)}`,
      )
      ctx.log.add(`session/new: ${session.result.sessionId}, opened without a sign-in`)
    } else if (session.error?.code === AUTH_REQUIRED) {
      ctx.log.add(`session/new: ${brief(session.error)}; stops here: a session needs a sign-in`)
    } else {
      throw new CheckFailure(`session/new failed: ${brief(session.error)}`)
    }
  } finally {
    await rpc.close()
  }
}

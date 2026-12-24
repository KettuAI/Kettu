import { expect, it } from 'vitest'
import { SSH_LIST_SERVERS } from '../ssh/tools'
import { givenTools, type BotSshParts } from './bot-ssh'

const server = (id: string) => ({ id }) as never

/** A session of a Bot with those servers granted, or of the user's for null. */
const parts = (granted: string[] | null) =>
  ({
    sessions: {
      botRefOf: () => (granted ? { botId: 'b' } : null),
      turnOrigin: () => 'owner',
    },
    bots: {
      sshGrantsFor: () => ({
        botName: 'Ops',
        servers: (granted ?? []).map((serverId) => ({ serverId, level: 'read' })),
        canExec: false,
      }),
    },
  }) as unknown as BotSshParts

const service = (offered = true) => ({
  groupsOf: () => ['ssh' as const],
  offersTool: (_id: string, name: string) => offered && name === SSH_LIST_SERVERS,
})

it('says a session reaches servers only when there is one it may list', () => {
  const vault = { enabled: true, servers: [server('a')] }
  const reaches = (...args: Parameters<typeof givenTools>) => givenTools(...args)?.servers
  expect(reaches(service(), vault, parts(null), 's')).toBe(true)
  expect(reaches(service(), { enabled: true, servers: [] }, parts(null), 's')).toBe(false)
  expect(reaches(service(), { ...vault, enabled: false }, parts(null), 's')).toBe(false)
  expect(reaches(service(false), vault, parts(null), 's')).toBe(false)
  expect(reaches(service(), vault, parts(['a']), 's')).toBe(true)
  expect(reaches(service(), vault, parts(['gone']), 's')).toBe(false)
  expect(reaches(service(), vault, parts([]), 's')).toBe(false)
  expect(givenTools({ ...service(), groupsOf: () => null }, vault, parts(null), 's')).toBeNull()
})

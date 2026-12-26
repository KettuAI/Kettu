import { describe, expect, it } from 'vitest'
import { botSubChatMenuGroups, isBotSubChatMenuItemDisabled } from './bot-chat-menu'

describe('botSubChatMenuGroups', () => {
  it('omits copySessionId for empty chats before the first message', () => {
    const groups = botSubChatMenuGroups({
      isEmpty: true,
      canSetDefault: false,
      canDismiss: true,
      away: false,
    })
    expect(groups).toEqual([['closeEmpty']])
    expect(groups.flat()).not.toContain('copySessionId')
  })

  it('places copySessionId between rename/setDefault and archive/delete for started chats', () => {
    expect(
      botSubChatMenuGroups({
        isEmpty: false,
        canSetDefault: true,
        canDismiss: true,
        away: false,
      }),
    ).toEqual([['rename', 'setDefault'], ['copySessionId'], ['archive', 'delete']])

    expect(
      botSubChatMenuGroups({
        isEmpty: false,
        canSetDefault: false,
        canDismiss: true,
        away: false,
      }),
    ).toEqual([['rename'], ['copySessionId'], ['archive', 'delete']])
  })

  it('includes copySessionId for started external Bot chats and keeps it enabled offline', () => {
    expect(
      botSubChatMenuGroups({
        isEmpty: false,
        canSetDefault: false,
        canDismiss: false,
        away: false,
        external: 'main',
      }),
    ).toEqual([['copySessionId']])

    expect(
      botSubChatMenuGroups({
        isEmpty: false,
        canSetDefault: false,
        canDismiss: true,
        away: false,
        external: 'other',
      }),
    ).toEqual([['copySessionId'], ['archive']])

    expect(isBotSubChatMenuItemDisabled('copySessionId', { away: true, canDismiss: false })).toBe(
      false,
    )
    expect(isBotSubChatMenuItemDisabled('rename', { away: true, canDismiss: true })).toBe(true)
    expect(isBotSubChatMenuItemDisabled('closeEmpty', { away: false, canDismiss: false })).toBe(
      true,
    )
  })
})

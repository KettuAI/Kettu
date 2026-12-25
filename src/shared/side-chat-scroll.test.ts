import { describe, expect, it } from 'vitest'
import { decideSideChatScroll } from './side-chat-scroll'

describe('decideSideChatScroll (#11485)', () => {
  it('scrolls to bottom on initial open when no reading position was restored', () => {
    expect(
      decideSideChatScroll({
        prevLastId: null,
        lastId: 'e50',
        userSentPending: false,
        nearBottom: false,
      }),
    ).toEqual({
      scroll: true,
      cancelReturn: false,
      consumeUserSent: false,
      nextLastId: 'e50',
    })
  })

  it('scrolls to bottom and cancels return anchor when last entry ID changes from a user send (even at 50-entry cap)', () => {
    expect(
      decideSideChatScroll({
        prevLastId: 'e50',
        lastId: 'e51',
        userSentPending: true,
        nearBottom: false,
      }),
    ).toEqual({
      scroll: true,
      cancelReturn: true,
      consumeUserSent: true,
      nextLastId: 'e51',
    })
  })

  it('does not jump to bottom when the same last entry streams while scrolled up', () => {
    expect(
      decideSideChatScroll({
        prevLastId: 'e51',
        lastId: 'e51',
        userSentPending: false,
        nearBottom: false,
      }),
    ).toEqual({
      scroll: false,
      cancelReturn: false,
      consumeUserSent: false,
      nextLastId: 'e51',
    })
  })

  it('still follows streamed updates when the reader is near the bottom', () => {
    expect(
      decideSideChatScroll({
        prevLastId: 'e51',
        lastId: 'e51',
        userSentPending: false,
        nearBottom: true,
      }),
    ).toEqual({
      scroll: true,
      cancelReturn: false,
      consumeUserSent: false,
      nextLastId: 'e51',
    })
  })

  it('does not yank a scrolled-up reader when last entry ID changes without a local user send', () => {
    expect(
      decideSideChatScroll({
        prevLastId: 'e50',
        lastId: 'e51',
        userSentPending: false,
        nearBottom: false,
      }),
    ).toEqual({
      scroll: false,
      cancelReturn: false,
      consumeUserSent: false,
      nextLastId: 'e51',
    })
  })

  it('resets nextLastId to null when the list becomes empty', () => {
    expect(
      decideSideChatScroll({
        prevLastId: 'e50',
        lastId: null,
        userSentPending: false,
        nearBottom: false,
      }),
    ).toEqual({
      scroll: false,
      cancelReturn: false,
      consumeUserSent: false,
      nextLastId: null,
    })
  })
})

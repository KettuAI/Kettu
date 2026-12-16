import { describe, expect, it } from 'vitest'
import { answerOf } from './device-browser'

describe('answerOf imageMimeType handling', () => {
  it('preserves valid JPEG and PNG imageMimeType values alongside image', () => {
    expect(
      answerOf(
        {
          text: 'Took a screenshot.',
          value: { url: 'https://example.com/', title: 'Example' },
          image: '/9j/4AAQ',
          imageMimeType: 'image/jpeg',
        },
        undefined,
      ),
    ).toEqual({
      result: {
        text: 'Took a screenshot.',
        value: { url: 'https://example.com/', title: 'Example' },
        image: '/9j/4AAQ',
        imageMimeType: 'image/jpeg',
      },
    })

    expect(
      answerOf(
        {
          text: 'Took a screenshot.',
          value: { url: 'https://example.com/', title: 'Example' },
          image: 'iVBORw0KGgo=',
          imageMimeType: 'image/png',
        },
        undefined,
      ),
    ).toEqual({
      result: {
        text: 'Took a screenshot.',
        value: { url: 'https://example.com/', title: 'Example' },
        image: 'iVBORw0KGgo=',
        imageMimeType: 'image/png',
      },
    })
  })

  it('omits invalid or missing imageMimeType values while keeping the result valid', () => {
    for (const invalid of ['image/webp', 'text/html', '', 123, null, undefined]) {
      const answered = answerOf(
        {
          text: 'Took a screenshot.',
          value: { url: 'https://example.com/', title: 'Example' },
          image: '/9j/4AAQ',
          imageMimeType: invalid,
        },
        undefined,
      )
      expect(answered).toEqual({
        result: {
          text: 'Took a screenshot.',
          value: { url: 'https://example.com/', title: 'Example' },
          image: '/9j/4AAQ',
        },
      })
      if ('result' in answered) {
        expect('imageMimeType' in answered.result).toBe(false)
      }
    }
  })
})

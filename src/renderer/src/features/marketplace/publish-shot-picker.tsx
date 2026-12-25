// Picks an image of the computer for a screenshot.

import { useRef, useState, type ReactNode } from 'react'
import { LISTING_SCREENSHOTS, MARKET_ICON_TYPES, type MarketIconType } from '@shared/market-publish'

export interface ShotPicker {
  /** Asks for an image file. */
  pick: () => void
  /** The field that asks, which the page holds wherever the buttons are. */
  input: ReactNode
  /** The last file was no picture that can be taken. */
  refused: boolean
}

/** Adds an image from the computer; `onAdd` is null where the page cannot change them. */
export function useShotPicker(
  onAdd: ((type: MarketIconType, data: string) => void) | null,
): ShotPicker {
  const input = useRef<HTMLInputElement>(null)
  const [refused, setRefused] = useState(false)
  const take = (file: File) => {
    const type = MARKET_ICON_TYPES.find((each) => each === file.type)
    if (!type || file.size > LISTING_SCREENSHOTS.bytes) {
      setRefused(true)
      return
    }
    setRefused(false)
    const reader = new FileReader()
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : ''
      const data = text.slice(text.indexOf(',') + 1)
      if (data) onAdd?.(type, data)
    }
    reader.readAsDataURL(file)
  }
  return {
    pick: () => input.current?.click(),
    refused,
    input: onAdd && (
      <input
        ref={input}
        type="file"
        hidden
        accept={MARKET_ICON_TYPES.join(',')}
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) take(file)
        }}
      />
    ),
  }
}

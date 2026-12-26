// A picture for a publisher, drawn anew as a square: the middle of what was chosen, at most 512
// pixels a side, and without anything else the file held, such as where a photo was taken.

import { MARKET_PEOPLE_LIMITS } from '@shared/market-people'

const MOST = 512
const LEAST = 64

export interface ProfilePicture {
  type: 'image/webp' | 'image/png' | 'image/jpeg'
  data: string
}

const read = (file: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('unreadable'))
    reader.readAsDataURL(file)
  })

const load = (src: string): Promise<HTMLImageElement | null> =>
  new Promise((resolve) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => resolve(null)
    image.src = src
  })

/** Null when the file is no picture, or a tiny one. */
export async function profilePicture(file: Blob): Promise<ProfilePicture | null> {
  const image = await load(await read(file))
  if (!image) return null
  const side = Math.min(image.naturalWidth, image.naturalHeight)
  if (side < LEAST) return null
  const size = Math.min(side, MOST)
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const context = canvas.getContext('2d')
  if (!context) return null
  context.imageSmoothingQuality = 'high'
  context.drawImage(
    image,
    (image.naturalWidth - side) / 2,
    (image.naturalHeight - side) / 2,
    side,
    side,
    0,
    0,
    size,
    size,
  )
  for (const quality of [0.92, 0.8, 0.6]) {
    const [head = '', data = ''] = canvas.toDataURL('image/webp', quality).split(',')
    const type = /^data:(image\/(?:webp|png|jpeg));/.exec(head)?.[1] as ProfilePicture['type']
    if (type && (data.length * 3) / 4 <= MARKET_PEOPLE_LIMITS.picture) return { type, data }
  }
  return null
}

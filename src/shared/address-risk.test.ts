import { describe, expect, it } from 'vitest'
import { addressParts, addressRisk } from './address-risk'

const TOKEN = `ghp_${'a1B2'.repeat(9)}`
const TEXT = 'const total = items.reduce((sum, item) => sum + item.price * item.count, 0)'
const hex = (text: string) =>
  [...text].map((char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('')
const kind = (address: string) => addressRisk(address)?.kind ?? null

describe('addressRisk', () => {
  it.each([
    'https://raw.githubusercontent.com/KettuAI/Kettu/main/assets/workbench-light.webp',
    'https://images.example.com/photo-1506744038136-46273834b3fb?ixlib=rb-4.0.3&ixid=M3wxMjA3fDB8MHxwaG90by1wYWdlfHx8fGVufDB8fHx8fA%3D%3D&auto=format&fit=crop&w=1170&q=80',
    `https://cdn.example.com/a/${'9f86d081'.repeat(8)}-1200x630.png`,
    'https://cdn.example.com/1b2c3d4e-1111-2222-3333-444455556666_1456x816.png',
    'https://example.com/_next/image?url=https%3A%2F%2Fcdn.example.com%2Fblog%2F2026%2Fa-rather-long-name-of-a-picture.png&w=1200&q=75',
    'https://upload.example.org/thumb/%E4%B8%8A%E6%B5%B7%E5%A4%96%E6%BB%A9%E5%A4%9C%E6%99%AF.jpg/800px-%E4%B8%8A%E6%B5%B7%E5%A4%96%E6%BB%A9%E5%A4%9C%E6%99%AF.jpg',
    `https://docs.example.com/guide#${'section-'.repeat(20)}`,
    'https://user:word@example.com/p.png',
  ])('passes an ordinary address: %s', (address) => {
    expect(addressRisk(address)).toBeNull()
  })

  it.each([
    ['in a parameter', `https://x.example.com/p.png?d=${TOKEN}`],
    ['in the path', `https://x.example.com/${TOKEN}/p.png`],
    ['in the host', `https://${TOKEN}.x.example.com/p.png`],
    ['escaped twice', `https://x.example.com/p.png?d=${TOKEN.replace('_', '%255F')}`],
    ['in Base64', `https://x.example.com/p.png?d=${btoa(TOKEN).replaceAll('=', '')}`],
    ['in hex', `https://x.example.com/${hex(TOKEN)}.png`],
    [
      'in an address it holds',
      `https://x.example.com/?u=${encodeURIComponent(`https://y.example.com/?d=${TOKEN}`)}`,
    ],
    ['as the user of an address', `https://${TOKEN}@example.com/p.png`],
    [
      'as the user of an address it holds',
      `https://x.example.com/?u=${encodeURIComponent(`https://${TOKEN}@example.com/`)}`,
    ],
    ['by the name of its parameter', 'https://x.example.com/p.png?api_key=a1b2c3d4e5f6g7h8'],
  ])('finds a key %s', (_, address) => {
    expect(kind(address)).toBe('secret')
  })

  it.each([
    ['in a parameter', `https://x.example.com/p.png?d=${encodeURIComponent(TEXT)}`],
    ['in Base64 in the path', `https://x.example.com/img/${btoa(TEXT).replaceAll('/', '_')}`],
    [
      'over the names of the host',
      `https://${'constant-total-of-items'.replaceAll('-', '')}.${'a'.repeat(30)}.${'b'.repeat(30)}.x.example.com/p.png`,
    ],
    [
      'in an address it holds',
      `https://x.example.com/?u=${encodeURIComponent(`https://y.example.com/${btoa(TEXT)}`)}`,
    ],
    ['behind a file name of its own', `https://x.example.com/${'0a'.repeat(32)}${btoa(TEXT)}.png`],
    ['of an address too long to read', `https://x.example.com/${'a/'.repeat(5000)}`],
  ])('finds a long text %s', (_, address) => {
    expect(kind(address)).toBe('long')
  })

  it('says where it is and how much it says', () => {
    const address = `https://x.example.com/chart?w=400&c=${encodeURIComponent(TEXT)}&f=png#top`
    const risk = addressRisk(address)!
    expect(risk.length).toBe(TEXT.length)
    expect(addressParts(address, risk)).toEqual({
      before: 'https://x.example.com/chart?w=400&c=',
      part: TEXT,
      after: '&f=png#top',
    })
  })
})

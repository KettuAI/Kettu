// Cross-compatibility tests for Node-native channel primitives (`node:crypto` sync AES-256-GCM)
// and compression (`node:zlib` raw deflate) against WebCrypto `crypto.subtle` and Web Streams.

import { afterEach, describe, expect, it } from 'vitest'
import { Channel, MAX_MESSAGE, setCompression, type ChannelMessage } from '@shared/remote/channel'
import { noblePrimitives } from '@shared/remote/noble-primitives'
import { Handshake, generateKeyPair, type TransportCiphers } from '@shared/remote/noise'
import { setPrimitives, webCryptoPrimitives } from '@shared/remote/primitives'
import { nodeCompression, nodePrimitives } from './node-channel'

const text = (value: string): Uint8Array => new TextEncoder().encode(value)

function patternBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) out[i] = (i * 37 + 13) & 0xff
  return out
}

async function webDeflate(body: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([body as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new CompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function webInflate(body: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([body as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

afterEach(() => {
  setPrimitives(webCryptoPrimitives)
})

describe('nodePrimitives <-> WebCrypto interop', () => {
  it('produces identical SHA-256 and HMAC-SHA256 digests', async () => {
    const key = patternBytes(32)
    for (const data of [new Uint8Array(0), text('hello kettu'), patternBytes(4096)]) {
      expect(await nodePrimitives.sha256(data)).toEqual(await webCryptoPrimitives.sha256(data))
      expect(await nodePrimitives.hmacSha256(key, data)).toEqual(
        await webCryptoPrimitives.hmacSha256(key, data),
      )
    }
  })

  it('encrypts and decrypts AES-256-GCM interchangeably with WebCrypto', async () => {
    const key = patternBytes(32)
    const nodeCipher = await nodePrimitives.aesGcm(key)
    const webCipher = await webCryptoPrimitives.aesGcm(key)
    // Mutate the original key buffer to verify nodePrimitives copied it.
    key.fill(0)

    const cases = [
      { nonce: patternBytes(12), plaintext: new Uint8Array(0), ad: new Uint8Array(0) },
      { nonce: patternBytes(12), plaintext: text('small payload'), ad: new Uint8Array(0) },
      { nonce: patternBytes(12), plaintext: text('authenticated'), ad: text('aad-header') },
      { nonce: patternBytes(12), plaintext: patternBytes(32_768), ad: patternBytes(64) },
    ]

    for (const [index, entry] of cases.entries()) {
      const nonce = entry.nonce.slice()
      nonce[11] ^= index

      const sealedByNode = await nodeCipher.seal(nonce, entry.plaintext, entry.ad)
      const sealedByWeb = await webCipher.seal(nonce, entry.plaintext, entry.ad)
      expect(sealedByNode).toEqual(sealedByWeb)

      expect(await webCipher.open(nonce, sealedByNode, entry.ad)).toEqual(entry.plaintext)
      expect(await nodeCipher.open(nonce, sealedByWeb, entry.ad)).toEqual(entry.plaintext)
    }
  })

  it('rejects tampered ciphertext, tampered tag, wrong AAD, and truncated inputs', async () => {
    const key = patternBytes(32)
    const nonce = patternBytes(12)
    const ad = text('associated')
    const plaintext = text('secret message')
    const cipher = await nodePrimitives.aesGcm(key)
    const sealed = await cipher.seal(nonce, plaintext, ad)

    const badBody = sealed.slice()
    badBody[0] ^= 1
    await expect(cipher.open(nonce, badBody, ad)).rejects.toThrow()

    const badTag = sealed.slice()
    badTag[badTag.length - 1] ^= 1
    await expect(cipher.open(nonce, badTag, ad)).rejects.toThrow()

    await expect(cipher.open(nonce, sealed, text('wrong-aad'))).rejects.toThrow()
    await expect(cipher.open(nonce, sealed.subarray(0, 15), ad)).rejects.toThrow()
    await expect(nodePrimitives.aesGcm(new Uint8Array(16))).rejects.toThrow()
  })

  it.each([
    { label: 'WebCrypto', peer: webCryptoPrimitives },
    { label: 'noble', peer: noblePrimitives },
  ])('completes Noise IK handshake and rekey with $label peer', async ({ peer }) => {
    setPrimitives(peer)
    const hostKey = await generateKeyPair()
    setPrimitives(nodePrimitives)
    const deviceKey = await generateKeyPair()

    const initiator = await Handshake.create({
      role: 'initiator',
      pattern: 'IK',
      staticKey: deviceKey,
      remoteStaticKey: hostKey.publicKey,
    })

    setPrimitives(peer)
    const responder = await Handshake.create({
      role: 'responder',
      pattern: 'IK',
      staticKey: hostKey,
      accept: () => true,
    })

    await responder.readMessage(await initiator.writeMessage(text('hi')))
    await initiator.readMessage(await responder.writeMessage(text('welcome')))
    expect(initiator.handshakeHash).toEqual(responder.handshakeHash)

    const a = await initiator.split()
    const b = await responder.split()

    expect(await b.receive.decrypt(await a.send.encrypt(text('from-node')))).toEqual(
      text('from-node'),
    )
    expect(await a.receive.decrypt(await b.send.encrypt(text('from-peer')))).toEqual(
      text('from-peer'),
    )

    await Promise.all([a.send.rekey(), b.receive.rekey()])
    expect(await b.receive.decrypt(await a.send.encrypt(text('after-rekey')))).toEqual(
      text('after-rekey'),
    )
  })
})

describe('nodeCompression <-> Web CompressionStream interop', () => {
  it('deflates and inflates raw RFC 1951 payloads interchangeably with Web Streams', async () => {
    const payloads = [
      new Uint8Array(0),
      text(JSON.stringify({ type: 'session.patches', text: 'hello '.repeat(500) })),
      patternBytes(12_000),
    ]

    for (const payload of payloads) {
      const nodeDeflated = await nodeCompression.deflate(payload)
      expect(await webInflate(nodeDeflated)).toEqual(payload)

      const webDeflated = await webDeflate(payload)
      const nodeInflated = await nodeCompression.inflate(webDeflated, MAX_MESSAGE)
      expect(nodeInflated).toEqual(payload)
    }
  })

  it('enforces exact inflate output limits and rejects corrupt data', async () => {
    const exact = text('a'.repeat(256))
    const compressed = await nodeCompression.deflate(exact)

    expect(await nodeCompression.inflate(compressed, 256)).toEqual(exact)
    expect(await nodeCompression.inflate(compressed, 255)).toBeNull()

    const emptyCompressed = await nodeCompression.deflate(new Uint8Array(0))
    expect(await nodeCompression.inflate(emptyCompressed, 0)).toEqual(new Uint8Array(0))
    expect(await nodeCompression.inflate(compressed, 0)).toBeNull()

    // Zip bomb: small compressed input expanding past limit returns null instead of throwing.
    const bomb = await webDeflate(new Uint8Array(1024 * 1024))
    expect(bomb.length).toBeLessThan(2048)
    expect(await nodeCompression.inflate(bomb, 4096)).toBeNull()

    // Corrupt deflate bytes must reject so the channel fails closed.
    await expect(
      nodeCompression.inflate(Uint8Array.of(0xff, 0xff, 0xff, 0xff), 1024),
    ).rejects.toThrow()
  })

  it('exchanges compressed JSON and binary streams across Node and WebCrypto Channel endpoints', async () => {
    setPrimitives(nodePrimitives)
    const deviceKey = await generateKeyPair()
    setPrimitives(webCryptoPrimitives)
    const hostKey = await generateKeyPair()

    setPrimitives(nodePrimitives)
    const init = await Handshake.create({
      role: 'initiator',
      pattern: 'IK',
      staticKey: deviceKey,
      remoteStaticKey: hostKey.publicKey,
    })
    setPrimitives(webCryptoPrimitives)
    const resp = await Handshake.create({
      role: 'responder',
      pattern: 'IK',
      staticKey: hostKey,
      accept: () => true,
    })
    await resp.readMessage(await init.writeMessage())
    await init.readMessage(await resp.writeMessage())
    const [nodeCiphers, webCiphers]: [TransportCiphers, TransportCiphers] = [
      await init.split(),
      await resp.split(),
    ]

    const toWeb: Uint8Array[] = []
    const toNode: Uint8Array[] = []
    const webGot: ChannelMessage[] = []
    const nodeGot: ChannelMessage[] = []
    const errors: Error[] = []

    const nodeChannel = new Channel(nodeCiphers, {
      write: (frame) => toWeb.push(frame),
      message: (msg) => nodeGot.push(msg),
      end: (err) => errors.push(err),
    })
    const webChannel = new Channel(webCiphers, {
      write: (frame) => toNode.push(frame),
      message: (msg) => webGot.push(msg),
      end: (err) => errors.push(err),
    })

    const largeJson: ChannelMessage = {
      kind: 'json',
      value: { type: 'session.patches', body: 'streaming-delta-'.repeat(400) },
    }
    const binary: ChannelMessage = { kind: 'bytes', stream: 7, data: patternBytes(9000) }

    const prevCompression = setCompression(nodeCompression)
    try {
      await nodeChannel.send(largeJson)
      await nodeChannel.send(binary)
    } finally {
      setCompression(prevCompression)
    }

    // Receive on the WebCrypto + Web Streams side.
    for (const frame of toWeb) await webChannel.receive(frame)
    expect(webGot).toEqual([largeJson, binary])

    // Send back from WebCrypto + Web Streams side, receive with nodeCompression.
    await webChannel.send(largeJson)
    setCompression(nodeCompression)
    try {
      for (const frame of toNode) await nodeChannel.receive(frame)
    } finally {
      setCompression(prevCompression)
    }

    expect(nodeGot).toEqual([largeJson])
    expect(errors).toEqual([])
  })
})

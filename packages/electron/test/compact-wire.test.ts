import { EventEmitter } from 'node:events'
import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { serve } from '@enkaku/server'
import { Transport } from '@enkaku/transport'
import {
  decodeSignedToken,
  isSignedToken,
  randomIdentity,
  stringifyToken,
  verifyToken,
} from '@kokuin/token'
import { getLogger } from '@sozai/log'
import type { MessagePortMain } from 'electron'
import { expect, test, vi } from 'vitest'

const bridge = vi.hoisted(() => ({
  expose: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  send: vi.fn(),
}))
vi.mock('electron', () => ({
  ipcMain: { on: vi.fn() },
  ipcRenderer: { on: bridge.on, removeListener: bridge.removeListener, send: bridge.send },
  contextBridge: { exposeInMainWorld: bridge.expose },
  MessageChannelMain: vi.fn(),
}))

import { createMainTransportStream } from '../src/main.js'
import { createRendererTransportStream } from '../src/renderer.js'
import type { MessageFunc } from '../src/types.js'

async function checkWire(wire: unknown) {
  expect(JSON.stringify(wire).length).toBeLessThan(1.5 * 64 * 1024)
  expect(typeof wire).toBe('string')
  await expect(verifyToken({ token: String(wire), keyPurpose: 'write' })).resolves.toHaveProperty(
    'payload.prm',
    'x'.repeat(64 * 1024),
  )
}

test('Electron main encodes once and restores signed bytes', async () => {
  const port = Object.assign(new EventEmitter(), { start() {}, postMessage: vi.fn(), close() {} })
  const stream = await createMainTransportStream(port as MessagePortMain)
  const token = await randomIdentity().signToken({
    payload: { typ: 'request', prc: 'echo', prm: 'x'.repeat(64 * 1024) },
  })
  const writer = stream.writable.getWriter()
  await writer.write(token)
  const wire: unknown = port.postMessage.mock.calls[0]?.[0]
  await checkWire(wire)
  port.emit('message', { data: wire })
  const reader = stream.readable.getReader()
  const { value } = await reader.read()
  if (!isSignedToken(value)) throw new Error('Missing signed message')
  await expect(verifyToken({ token: value, keyPurpose: 'write' })).resolves.toHaveProperty(
    'data',
    token.data,
  )
  reader.releaseLock()
  await writer.close()
})

test('Electron preload forwards wire values while renderer restores signed bytes', async () => {
  await import('../src/preload.js')
  const api = bridge.expose.mock.calls[0]?.[1] as {
    createProcess: <R, W>(name: string, onMessage: MessageFunc<R>) => Promise<MessageFunc<W>>
  }
  const { port1, port2 } = new MessageChannel()
  bridge.on.mockImplementation(
    (_name: string, callback: (event: { ports: Array<MessagePort> }) => void) =>
      callback({ ports: [port1] }),
  )
  vi.stubGlobal('window', { Enkaku: api })
  const stream = await createRendererTransportStream('test')
  const send = (message: unknown) => stream.writable.getWriter().write(message)
  const reader = stream.readable.getReader()
  const token = await randomIdentity().signToken({
    payload: { typ: 'request', prc: 'echo', prm: 'x'.repeat(64 * 1024) },
  })
  const written = new Promise<unknown>((resolve) => {
    port2.onmessage = (event) => resolve(event.data)
  })
  try {
    send(token)
    const wire = await written
    await checkWire(wire)
    port2.postMessage(wire)
    const { value } = await reader.read()
    if (!isSignedToken(value)) throw new Error('Missing signed message')
    await expect(verifyToken({ token: value, keyPurpose: 'write' })).resolves.toHaveProperty(
      'data',
      token.data,
    )
  } finally {
    vi.unstubAllGlobals()
    reader.releaseLock()
    port1.close()
    port2.close()
  }
})

test('malformed compact input is reported and the next message is delivered', async () => {
  const report = vi
    .spyOn(getLogger(['enkaku', 'electron', 'main']), 'warn')
    .mockImplementation(() => {})
  const port = Object.assign(new EventEmitter(), { start() {}, postMessage: vi.fn(), close() {} })
  const stream = await createMainTransportStream(port as MessagePortMain)
  const reader = stream.readable.getReader()
  try {
    expect(() => port.emit('message', { data: 'a.b.c' })).not.toThrow()
    port.emit('message', { data: { value: 'next' } })
    expect((await reader.read()).value).toEqual({ value: 'next' })
    expect(report).toHaveBeenCalledExactlyOnceWith('Invalid transport message dropped', {
      cause: expect.any(Error),
    })
  } finally {
    report.mockRestore()
  }
})

test('receive path rejects tampered signatures and reports malformed tokens without losing later input', async () => {
  const protocol = {
    echo: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
  } as const
  type Incoming = AnyClientMessageOf<typeof protocol>
  type Outgoing = AnyServerMessageOf<typeof protocol>
  const port = Object.assign(new EventEmitter(), { start() {}, postMessage() {}, close() {} })
  const stream = await createMainTransportStream<Incoming, Outgoing>(port as MessagePortMain)
  const inject = (wire: string) => port.emit('message', { data: wire })
  const cleanup = () => port.removeAllListeners()
  const report = vi
    .spyOn(getLogger(['enkaku', 'electron', 'main']), 'warn')
    .mockImplementation(() => {})
  const identity = randomIdentity()
  let handled: (() => void) | undefined
  const delivered = new Promise<void>((resolve) => {
    handled = resolve
  })
  const handler = vi.fn(() => {
    handled?.()
    return 'ok'
  })
  const server = serve<typeof protocol>({
    transport: new Transport({ stream }),
    protocol,
    identity,
    accessRules: { echo: { allow: true } },
    handlers: { echo: handler },
  })
  const token = await randomIdentity().signToken({
    payload: {
      typ: 'request',
      prc: 'echo',
      rid: 'r',
      prm: 'original',
      aud: identity.id,
      exp: Math.floor(Date.now() / 1000) + 60,
    },
  })
  const compact = stringifyToken(token)
  const [header, payload, signature] = compact.split('.')
  const changedHeader = Buffer.from(JSON.stringify({ ...token.header, kid: '#tampered' })).toString(
    'base64url',
  )
  const changedPayload = Buffer.from(
    JSON.stringify({ ...token.payload, prm: 'tampered' }),
  ).toString('base64url')
  try {
    for (const wire of [
      `${changedHeader}.${payload}.${signature}`,
      `${header}.${changedPayload}.${signature}`,
      `${header}.${payload}.${'A'.repeat(86)}`,
    ]) {
      const rejected = server.events.once('handlerError')
      inject(wire)
      expect(await rejected).toMatchObject({
        category: 'auth',
        error: { code: 'EK04', reason: 'ACCESS_DENIED' },
      })
    }
    expect(handler).not.toHaveBeenCalled()
    inject('a.b.c')
    inject(`${header}.${Buffer.from('null').toString('base64url')}.${signature}`)
    inject(compact)
    await delivered
    expect(report).toHaveBeenCalledTimes(2)
    expect(handler).toHaveBeenCalledOnce()
  } finally {
    await server.dispose()
    cleanup()
    report.mockRestore()
  }
})

test.each(['header', 'payload', 'signature', 'malformed', 'non-object'] as const)(
  'renderer receive path handles %s tampering through client verification',
  async (kind) => {
    const protocol = { echo: { type: 'request', result: { type: 'string' } } } as const
    const signer = randomIdentity()
    const report = vi
      .spyOn(getLogger(['enkaku', 'electron', 'renderer']), 'warn')
      .mockImplementation(() => {})
    vi.stubGlobal('window', {
      Enkaku: {
        createProcess: async (_name: string, receive: MessageFunc<unknown>) => {
          return async (wire: string) => {
            const request = decodeSignedToken(wire)
            const token = await signer.signToken({
              payload: {
                typ: 'result',
                rid: request.payload.rid,
                req: request.payload.jti,
                val: 'ok',
              },
            })
            const parts = stringifyToken(token).split('.')
            if (kind === 'header')
              parts[0] = Buffer.from(
                JSON.stringify({ ...token.header, kid: '#tampered' }),
              ).toString('base64url')
            if (kind === 'payload')
              parts[1] = Buffer.from(JSON.stringify({ ...token.payload, val: 'forged' })).toString(
                'base64url',
              )
            if (kind === 'signature') parts[2] = 'A'.repeat(86)
            if (kind === 'non-object') parts[1] = Buffer.from('null').toString('base64url')
            receive(kind === 'malformed' ? 'a.b.c' : parts.join('.'))
            if (kind === 'malformed' || kind === 'non-object') receive(stringifyToken(token))
          }
        },
      },
    })
    const client = new Client<typeof protocol>({
      transport: new Transport({
        stream: createRendererTransportStream<
          AnyServerMessageOf<typeof protocol>,
          AnyClientMessageOf<typeof protocol>
        >('test'),
      }),
      identity: randomIdentity(),
      serverID: signer.id,
      verifyReply: true,
    })
    try {
      if (kind === 'malformed' || kind === 'non-object') {
        await expect(client.request('echo')).resolves.toBe('ok')
        expect(report).toHaveBeenCalledExactlyOnceWith('Invalid transport message dropped', {
          cause: expect.any(Error),
        })
      } else {
        await expect(client.request('echo')).rejects.toMatchObject({
          code: 'EK09',
          reason: 'REPLY_INVALID_SIGNATURE',
        })
        expect(client.verifiedServerID).toBeUndefined()
      }
    } finally {
      await client.dispose()
      vi.unstubAllGlobals()
      report.mockRestore()
    }
  },
)

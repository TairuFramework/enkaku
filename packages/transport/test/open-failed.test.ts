import { expect, test, vi } from 'vitest'

import { Transport } from '../src/index.js'

test('openFailed stays false before and after opening', async () => {
  const stream = vi.fn(() => {
    return { readable: new ReadableStream(), writable: new WritableStream() }
  })
  const transport = new Transport({ stream })
  expect(transport.openFailed).toBe(false)
  expect(stream).not.toHaveBeenCalled()
  await transport.write('message')
  expect(transport.openFailed).toBe(false)
  await transport.dispose()
})

test.each(['throw', 'reject'])(
  'caches a failed open before exposing the original error: %s',
  async (mode) => {
    const error = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
    const stream = vi.fn(() => {
      if (mode === 'throw') throw error
      return Promise.reject(error)
    })
    const transport = new Transport({ stream })
    const check = (cause: unknown) => {
      expect(transport.openFailed).toBe(true)
      expect(cause).toBe(error)
      throw cause
    }
    const read = transport.read().catch(check)
    const immediate = transport.openFailed
    await Promise.all([
      expect(read).rejects.toBe(error),
      expect(transport.write('message').catch(check)).rejects.toBe(error),
    ])
    if (mode === 'throw') expect(immediate).toBe(true)
    await expect(transport.write('again')).rejects.toBe(error)
    expect(stream).toHaveBeenCalledTimes(1)
    await transport.dispose()
  },
)

test('a read failure after opening leaves openFailed false', async () => {
  const error = new Error('read')
  const readable = new ReadableStream({
    pull(controller) {
      controller.error(error)
    },
  })
  const transport = new Transport({ stream: { readable, writable: new WritableStream() } })
  await expect(transport.read()).rejects.toBe(error)
  expect(transport.openFailed).toBe(false)
  await transport.dispose()
})

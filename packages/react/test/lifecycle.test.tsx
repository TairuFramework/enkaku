import type { StreamCall } from '@enkaku/client'
import { standalone } from '@enkaku/standalone'
import { act, renderHook } from '@testing-library/react'
import { type PropsWithChildren, StrictMode } from 'react'
import { describe, expect, test, vi } from 'vitest'

import { type ClientCache, ReactClient } from '../src/client.js'
import { EnkakuContext } from '../src/context.js'
import {
  useCreateStream,
  useReceiveAll,
  useReceiveLatest,
  useRequest,
  useSendRequest,
} from '../src/index.js'

function controlledStream() {
  let controller!: ReadableStreamDefaultController<number>
  const cancel = vi.fn()
  const readable = new ReadableStream<number>({
    start(value) {
      controller = value
    },
    cancel,
  })
  const abortController = new AbortController()
  const call: StreamCall<number, void> = Object.assign(Promise.resolve(), {
    type: 'stream' as const,
    procedure: 'stream',
    id: 'stream',
    signal: abortController.signal,
    abort: () => abortController.abort(),
    close: () => controller.close(),
    dispose: async () => {},
    readable,
  })
  return { call, controller, cancel }
}

type ReceiveProps = { call: StreamCall<number, void> | null }

function useLatestState(call: StreamCall<number, void> | null) {
  return { values: useReceiveLatest(call), done: false, promise: null }
}

function useAllState(call: StreamCall<number, void> | null) {
  const [values, done, promise] = useReceiveAll(call)
  return { values, done, promise }
}

for (const mode of ['latest', 'all'] as const) {
  describe(`receive ${mode} lifecycle`, () => {
    const useReceive = mode === 'latest' ? useLatestState : useAllState

    test('subscribes to a call supplied on mount', async () => {
      const stream = controlledStream()
      const { result } = renderHook(() => useReceive(stream.call))
      await act(async () => {
        stream.controller.enqueue(1)
        stream.controller.close()
      })
      expect(result.current.values).toEqual(mode === 'latest' ? 1 : [1])
      if (mode === 'all') {
        expect(result.current.done).toBe(true)
        await expect(result.current.promise).resolves.toBeUndefined()
      }
    })

    test('stops the previous pipe on replacement and ignores its finish', async () => {
      const first = controlledStream()
      const second = controlledStream()
      const { result, rerender } = renderHook(({ call }: ReceiveProps) => useReceive(call), {
        initialProps: { call: null } as ReceiveProps,
      })
      rerender({ call: first.call })
      await act(async () => first.controller.enqueue(1))
      rerender({ call: second.call })
      await act(async () => second.controller.enqueue(2))
      await act(async () => {
        first.controller.enqueue(99)
        first.controller.close()
      })
      expect(result.current.values).toEqual(mode === 'latest' ? 2 : [2])
      expect(result.current.done).toBe(false)
      expect(first.cancel).not.toHaveBeenCalled()
      expect(first.call.readable.locked).toBe(false)
    })

    test('receives values under StrictMode effect replay', async () => {
      const stream = controlledStream()
      const { result } = renderHook(() => useReceive(stream.call), { wrapper: StrictMode })
      await act(async () => {
        stream.controller.enqueue(1)
        stream.controller.close()
      })
      expect(stream.cancel).not.toHaveBeenCalled()
      expect(result.current.values).toEqual(mode === 'latest' ? 1 : [1])
      if (mode === 'all') expect(result.current.done).toBe(true)
    })

    test('stops the pipe on unmount', async () => {
      const stream = controlledStream()
      const { rerender, unmount } = renderHook(({ call }: ReceiveProps) => useReceive(call), {
        initialProps: { call: null } as ReceiveProps,
      })
      rerender({ call: stream.call })
      expect(stream.call.readable.locked).toBe(true)
      unmount()
      await act(async () => {})
      expect(stream.cancel).not.toHaveBeenCalled()
      expect(stream.call.readable.locked).toBe(false)
    })

    test('handles pipe rejection without marking the stream done', async () => {
      const stream = controlledStream()
      const { result, rerender } = renderHook(({ call }: ReceiveProps) => useReceive(call), {
        initialProps: { call: null } as ReceiveProps,
      })
      rerender({ call: stream.call })
      const error = new Error('receive failed')
      await act(async () => stream.controller.error(error))
      expect(result.current.done).toBe(false)
      if (mode === 'all') {
        await expect(result.current.promise).rejects.toBe(error)
      }
      expect(stream.call.readable.locked).toBe(false)
    })
  })
}

type Protocol = {
  request: { type: 'request'; param: { type: 'number' }; result: { type: 'number' } }
  stream: {
    type: 'stream'
    param: { type: 'number' }
    receive: { type: 'number' }
    result: { type: 'number' }
  }
}

function cachedClient() {
  const resolvers = new Map<number, (value: number) => void>()
  const handler = ({ param }: { param: number }) =>
    new Promise<number>((resolve) => resolvers.set(param, resolve))
  const client = standalone<Protocol>({ request: handler, stream: handler })
  const cache: ClientCache = new Map()
  const reactClient = new ReactClient({ client, cache })
  const wrapper = ({ children }: PropsWithChildren) => (
    <EnkakuContext value={reactClient}>{children}</EnkakuContext>
  )
  return { cache, reactClient, resolvers, wrapper }
}

function useSendCachedCall(_param: number) {
  const [run, call] = useSendRequest<Protocol>('request')
  return { call, run }
}

function useStreamCachedCall(_param: number) {
  const [run, call] = useCreateStream<Protocol>('stream')
  return { call, run }
}

function useRequestCachedCall(param: number) {
  const call = useRequest<Protocol>('request', param)
  return { call, run: (_param: number) => call }
}

for (const mode of ['send', 'request', 'stream'] as const) {
  describe(`${mode} cache references`, () => {
    const useCachedCall =
      mode === 'send'
        ? useSendCachedCall
        : mode === 'stream'
          ? useStreamCachedCall
          : useRequestCachedCall

    test('releases its cache reference on completion', async () => {
      const { cache, resolvers, wrapper } = cachedClient()
      const { result, unmount } = renderHook(() => useCachedCall(10), { wrapper })
      let call = result.current.call
      await act(async () => {
        if (mode !== 'request') call = result.current.run(1)
      })
      await act(async () => {
        resolvers.get(mode === 'request' ? 10 : 1)?.(42)
        await call
      })
      expect([...cache.values()].some((entry) => entry.call === call)).toBe(false)
      unmount()
      expect(cache.size).toBe(0)
    })

    test('releases replaced calls and the remaining reference on unmount', async () => {
      const { cache, wrapper } = cachedClient()
      const { result, rerender, unmount } = renderHook(({ param }) => useCachedCall(param), {
        wrapper,
        initialProps: { param: 10 },
      })
      let first = result.current.call
      await act(async () => {
        if (mode !== 'request') first = result.current.run(1)
      })
      await act(async () => {
        if (mode === 'request') rerender({ param: 2 })
        else result.current.run(2)
      })
      expect([...cache.values()].some((entry) => entry.call === first)).toBe(false)
      unmount()
      expect(cache.size).toBe(0)
    })
  })
}

test('a repeated release cannot remove a replacement cache entry', () => {
  const { cache, reactClient } = cachedClient()
  const [first, release] = reactClient.request('request', { param: 1, cacheID: 'owner' })
  first.catch(() => {})
  release()
  const [second, releaseSecond] = reactClient.request('request', { param: 1, cacheID: 'owner' })
  second.catch(() => {})
  release()
  expect(cache.size).toBe(1)
  expect(second.signal.aborted).toBe(false)
  releaseSecond()
})

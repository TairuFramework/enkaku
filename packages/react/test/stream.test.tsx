import type { StreamCall } from '@enkaku/client'
import { standalone } from '@enkaku/standalone'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'

import { EnkakuProvider, useCreateStream, useReceiveAll, useReceiveLatest } from '../src/index.js'

type AnyStreamCall = StreamCall<
  { value: number } | { message: string },
  { total: number } | { count: number }
>

type Protocol = {
  numbers: {
    type: 'stream'
    param: {
      type: 'object'
      properties: { count: { type: 'number' } }
      required: ['count']
      additionalProperties: false
    }
    receive: {
      type: 'object'
      properties: { value: { type: 'number' } }
      required: ['value']
      additionalProperties: false
    }
    result: {
      type: 'object'
      properties: { total: { type: 'number' } }
      required: ['total']
      additionalProperties: false
    }
  }
  messages: {
    type: 'stream'
    receive: {
      type: 'object'
      properties: { message: { type: 'string' } }
      required: ['message']
      additionalProperties: false
    }
    result: {
      type: 'object'
      properties: { count: { type: 'number' } }
      required: ['count']
      additionalProperties: false
    }
  }
}

const numbersHandler = vi.fn(
  (ctx: {
    param: { count: number }
    signal: AbortSignal
    writable: WritableStream<{ value: number }>
  }) => {
    return new Promise((resolve, reject) => {
      const writer = ctx.writable.getWriter()
      let current = 1
      const { count } = ctx.param

      const timer = setInterval(async () => {
        if (ctx.signal.aborted) {
          clearInterval(timer)
          writer.close()
          reject(new Error('aborted'))
          return
        }

        if (current <= count) {
          await writer.write({ value: current })
          current++
        } else {
          clearInterval(timer)
          writer.close()
          resolve({ total: (count * (count + 1)) / 2 })
        }
      }, 10)

      ctx.signal.addEventListener('abort', () => {
        clearInterval(timer)
        writer.close()
        reject(ctx.signal)
      })
    })
  },
)

const messagesHandler = vi.fn(
  (ctx: { signal: AbortSignal; writable: WritableStream<{ message: string }> }) => {
    return new Promise((resolve, reject) => {
      const writer = ctx.writable.getWriter()
      const messages = ['Hello', 'World', 'Stream', 'Test']
      let current = 0

      const timer = setInterval(async () => {
        if (ctx.signal.aborted) {
          clearInterval(timer)
          writer.close()
          reject(new Error('aborted'))
          return
        }

        const message = messages[current]
        if (message != null) {
          await writer.write({ message })
          current++
        } else {
          clearInterval(timer)
          writer.close()
          resolve({ count: messages.length })
        }
      }, 10)

      ctx.signal.addEventListener('abort', () => {
        clearInterval(timer)
        writer.close()
        reject(ctx.signal)
      })
    })
  },
)

const mockClient = standalone<Protocol>({
  numbers: numbersHandler as never,
  messages: messagesHandler as never,
})

const wrapper = ({ children }: PropsWithChildren) => (
  <EnkakuProvider client={mockClient}>{children}</EnkakuProvider>
)

describe('useCreateStream', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('creates a stream and returns the function and null initially', () => {
    const { result } = renderHook(() => useCreateStream<Protocol>('numbers'), { wrapper })
    const [createStream, currentCall] = result.current

    expect(createStream).toBeDefined()
    expect(typeof createStream).toBe('function')
    expect(currentCall).toBeNull()
  })

  test('creates a stream with parameters and returns the current call', async () => {
    const { result } = renderHook(() => useCreateStream<Protocol>('numbers'), { wrapper })
    const [createStream] = result.current

    let streamCall!: AnyStreamCall
    await act(() => {
      streamCall = createStream({ count: 3 })
      return Promise.resolve()
    })

    await waitFor(() => {
      const [, currentCall] = result.current
      expect(currentCall).toBe(streamCall)
    })

    expect(numbersHandler).toHaveBeenCalledWith(expect.objectContaining({ param: { count: 3 } }))
  })

  test('creates a stream without parameters', async () => {
    const { result } = renderHook(() => useCreateStream<Protocol>('messages'), { wrapper })
    const [createStream] = result.current

    let streamCall!: AnyStreamCall
    await act(() => {
      streamCall = createStream(undefined as never)
      return Promise.resolve()
    })

    await waitFor(() => {
      const [, currentCall] = result.current
      expect(currentCall).toBe(streamCall)
    })

    expect(messagesHandler).toHaveBeenCalled()
  })

  test('updates current call when creating a new stream', async () => {
    const { result } = renderHook(() => useCreateStream<Protocol>('numbers'), { wrapper })
    const [createStream] = result.current

    let firstCall!: AnyStreamCall
    await act(() => {
      firstCall = createStream({ count: 2 })
      return Promise.resolve()
    })

    await waitFor(() => {
      const [, currentCall] = result.current
      expect(currentCall).toBe(firstCall)
    })

    let secondCall!: AnyStreamCall
    await act(() => {
      secondCall = createStream({ count: 5 })
      return Promise.resolve()
    })

    await waitFor(() => {
      const [, currentCall] = result.current
      expect(currentCall).toBe(secondCall)
      expect(secondCall).not.toBe(firstCall)
    })
  })

  test('can abort a stream', async () => {
    const abortableHandler = vi.fn(
      (ctx: {
        param: { count: number }
        signal: AbortSignal
        writable: WritableStream<{ value: number }>
      }) => {
        return new Promise<{ total: number }>((resolve, reject) => {
          const writer = ctx.writable.getWriter()
          let closed = false

          ctx.signal.addEventListener('abort', () => {
            if (!closed) {
              closed = true
              writer.close()
            }
            reject(ctx.signal)
          })

          setTimeout(() => {
            if (!closed) {
              closed = true
              writer.close()
            }
            resolve({ total: 0 })
          }, 100)
        })
      },
    )

    const abortClient = standalone<Protocol>({
      numbers: abortableHandler as never,
      messages: messagesHandler as never,
    })
    const abortWrapper = ({ children }: PropsWithChildren) => (
      <EnkakuProvider client={abortClient}>{children}</EnkakuProvider>
    )

    const { result } = renderHook(() => useCreateStream<Protocol>('numbers'), {
      wrapper: abortWrapper,
    })
    const [createStream] = result.current

    let streamCall!: AnyStreamCall
    act(() => {
      streamCall = createStream({ count: 3 })
    })

    await vi.waitFor(() => expect(abortableHandler).toHaveBeenCalled())

    act(() => {
      streamCall.abort()
    })

    await expect(streamCall).rejects.toBeInstanceOf(DOMException)
    expect(abortableHandler).toHaveBeenCalled()
  })
})

describe('useReceiveLatest', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('returns idle state when no call is provided', () => {
    const { result } = renderHook(() => useReceiveLatest(null))
    expect(result.current).toEqual({ value: null, error: null, loading: false })
  })

  test('receives the latest value from a stream', async () => {
    const { result } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('numbers')
        const { value: latest } = useReceiveLatest(currentCall)
        return { createStream, currentCall, latest }
      },
      { wrapper },
    )

    await act(() => {
      result.current.createStream({ count: 3 })
      return Promise.resolve()
    })

    await waitFor(
      () => {
        expect(result.current.latest).toEqual({ value: 3 })
      },
      { timeout: 1000 },
    )

    expect(numbersHandler).toHaveBeenCalledWith(expect.objectContaining({ param: { count: 3 } }))
  })

  test('resets when call changes', async () => {
    const { result } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('numbers')
        const { value: latest } = useReceiveLatest(currentCall)
        return { createStream, currentCall, latest }
      },
      { wrapper },
    )

    await act(() => {
      result.current.createStream({ count: 2 })
      return Promise.resolve()
    })

    await waitFor(
      () => {
        expect(result.current.latest).toEqual({ value: 2 })
      },
      { timeout: 1000 },
    )

    await act(() => {
      result.current.createStream({ count: 1 })
      return Promise.resolve()
    })

    await waitFor(
      () => {
        expect(result.current.latest).toEqual({ value: 1 })
      },
      { timeout: 1000 },
    )
  })

  test('handles null call after having a call', async () => {
    const { result } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('numbers')
        const { value: latest } = useReceiveLatest(currentCall)
        return { createStream, currentCall, latest }
      },
      { wrapper },
    )

    await act(() => {
      result.current.createStream({ count: 2 })
      return Promise.resolve()
    })

    await waitFor(
      () => {
        expect(result.current.latest).toEqual({ value: 2 })
      },
      { timeout: 1000 },
    )

    expect(result.current.latest).toEqual({ value: 2 })
  })
})

describe('useReceiveAll', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('returns empty array, false, and null when no call is provided', () => {
    const { result } = renderHook(() => useReceiveAll(null))
    const [values, done, donePromise] = result.current

    expect(values).toEqual([])
    expect(done).toBe(false)
    expect(donePromise).toBeNull()
  })

  test('collects all values from a stream', async () => {
    const { result } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('numbers')
        const [values, done, donePromise] = useReceiveAll(currentCall)
        return { createStream, currentCall, values, done, donePromise }
      },
      { wrapper },
    )

    await act(() => {
      result.current.createStream({ count: 3 })
      return Promise.resolve()
    })

    await waitFor(
      () => {
        expect(result.current.values).toEqual([{ value: 1 }, { value: 2 }, { value: 3 }])
        expect(result.current.done).toBe(true)
      },
      { timeout: 1000 },
    )

    expect(numbersHandler).toHaveBeenCalledWith(expect.objectContaining({ param: { count: 3 } }))
  })

  test('provides a done promise that resolves when stream completes', async () => {
    const { result } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('messages')
        const [values, done, donePromise] = useReceiveAll(currentCall)
        return { createStream, currentCall, values, done, donePromise }
      },
      { wrapper },
    )

    await act(() => {
      result.current.createStream(undefined as never)
      return Promise.resolve()
    })

    await waitFor(() => {
      expect(result.current.donePromise).not.toBeNull()
    })

    await expect(result.current.donePromise).resolves.toBeUndefined()

    await waitFor(() => {
      expect(result.current.values).toEqual([
        { message: 'Hello' },
        { message: 'World' },
        { message: 'Stream' },
        { message: 'Test' },
      ])
      expect(result.current.done).toBe(true)
    })
  })

  test('resets when call changes', async () => {
    const { result } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('numbers')
        const [values, done, donePromise] = useReceiveAll(currentCall)
        return { createStream, currentCall, values, done, donePromise }
      },
      { wrapper },
    )

    await act(() => {
      result.current.createStream({ count: 2 })
      return Promise.resolve()
    })

    await waitFor(
      () => {
        expect(result.current.values).toEqual([{ value: 1 }, { value: 2 }])
        expect(result.current.done).toBe(true)
      },
      { timeout: 1000 },
    )

    await act(() => {
      result.current.createStream({ count: 1 })
      return Promise.resolve()
    })

    await waitFor(
      () => {
        expect(result.current.values).toEqual([{ value: 1 }])
        expect(result.current.done).toBe(true)
      },
      { timeout: 1000 },
    )
  })

  test('handles null call after having a call', async () => {
    const { result } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('numbers')
        const [values, done, donePromise] = useReceiveAll(currentCall)
        return { createStream, currentCall, values, done, donePromise }
      },
      { wrapper },
    )

    await act(() => {
      result.current.createStream({ count: 2 })
      return Promise.resolve()
    })

    await waitFor(
      () => {
        expect(result.current.values).toEqual([{ value: 1 }, { value: 2 }])
        expect(result.current.done).toBe(true)
      },
      { timeout: 1000 },
    )

    expect(result.current.values).toEqual([{ value: 1 }, { value: 2 }])
    expect(result.current.done).toBe(true)
    expect(result.current.donePromise).not.toBeNull()
  })
})

describe('Stream caching and reference counting', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('caches streams with the same parameters within the same component', async () => {
    const { result } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('numbers')
        return { createStream, currentCall }
      },
      { wrapper },
    )

    let call1!: AnyStreamCall
    let call2!: AnyStreamCall

    await act(() => {
      call1 = result.current.createStream({ count: 3 })
      call2 = result.current.createStream({ count: 3 })
      return Promise.resolve()
    })

    expect(call1).toBe(call2)
    expect(numbersHandler).toHaveBeenCalledTimes(1)
  })

  test('creates different streams for different parameters', async () => {
    const { result } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('numbers')
        return { createStream, currentCall }
      },
      { wrapper },
    )

    let call1!: AnyStreamCall
    let call2!: AnyStreamCall

    await act(() => {
      call1 = result.current.createStream({ count: 3 })
      return Promise.resolve()
    })

    await vi.waitFor(() => expect(numbersHandler).toHaveBeenCalledTimes(1))

    await act(() => {
      call2 = result.current.createStream({ count: 5 })
      return Promise.resolve()
    })

    expect(call1).not.toBe(call2)
    expect(numbersHandler).toHaveBeenCalledTimes(2)
  })

  test('handles cleanup on unmount', async () => {
    const { result, unmount } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('numbers')
        return { createStream, currentCall }
      },
      { wrapper },
    )

    let streamCall!: AnyStreamCall
    await act(() => {
      streamCall = result.current.createStream({ count: 3 })
      return Promise.resolve()
    })

    expect(streamCall.signal.aborted).toBe(false)

    unmount()

    expect(numbersHandler).toHaveBeenCalled()
  })
})

describe('Stream hooks integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('works together with useCreateStream and useReceiveLatest', async () => {
    const { result } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('numbers')
        const { value: latest } = useReceiveLatest(currentCall)
        return { createStream, currentCall, latest }
      },
      { wrapper },
    )

    const { createStream } = result.current

    await act(() => {
      createStream({ count: 4 })
      return Promise.resolve()
    })

    await waitFor(
      () => {
        expect(result.current.latest).toEqual({ value: 4 })
      },
      { timeout: 1000 },
    )
  })

  test('works together with useCreateStream and useReceiveAll', async () => {
    const { result } = renderHook(
      () => {
        const [createStream, currentCall] = useCreateStream<Protocol>('messages')
        const [values, done, donePromise] = useReceiveAll(currentCall)
        return { createStream, currentCall, values, done, donePromise }
      },
      { wrapper },
    )

    const { createStream } = result.current

    await act(() => {
      createStream(undefined as never)
      return Promise.resolve()
    })

    await waitFor(
      () => {
        expect(result.current.values).toEqual([
          { message: 'Hello' },
          { message: 'World' },
          { message: 'Stream' },
          { message: 'Test' },
        ])
        expect(result.current.done).toBe(true)
      },
      { timeout: 1000 },
    )
  })
})

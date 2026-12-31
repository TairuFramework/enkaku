import { createConnection, type Socket } from 'node:net'
import { createTracer, EnkakuAttributeKeys, EnkakuSpanNames } from '@enkaku/otel'
import { encodeMessage, parseMessage, Transport } from '@enkaku/transport'
import { AttributeKeys, withSpan } from '@sozai/otel'
import { type FromJSONLinesOptions, fromJSONLines, writeTo } from '@sozai/stream'

const tracer = createTracer('transport.socket')

export type SocketOrPromise = Socket | Promise<Socket>
export type SocketSource = SocketOrPromise | (() => SocketOrPromise)

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000

export type ConnectSocketOptions = {
  timeoutMs?: number
  signal?: AbortSignal
}

export async function connectSocket(
  path: string,
  options: ConnectSocketOptions = {},
): Promise<Socket> {
  const { timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, signal } = options
  return withSpan({
    tracer,
    name: EnkakuSpanNames.TRANSPORT_SOCKET_CONNECT,
    options: {
      attributes: {
        [EnkakuAttributeKeys.TRANSPORT_TYPE]: 'socket',
        [AttributeKeys.NET_PEER_NAME]: path,
      },
    },
    fn: async () => {
      signal?.throwIfAborted()
      const socket = createConnection(path)
      return new Promise<Socket>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined

        function cleanup(): void {
          if (timer != null) {
            clearTimeout(timer)
          }
          socket.off('connect', onConnect)
          socket.off('error', onError)
          signal?.removeEventListener('abort', onAbort)
        }
        function onConnect(): void {
          cleanup()
          resolve(socket)
        }
        function onError(error: Error): void {
          cleanup()
          reject(error)
        }
        function abandon(reason: unknown): void {
          cleanup()
          socket.on('error', () => {})
          socket.destroy()
          reject(reason)
        }
        function onAbort(): void {
          abandon(signal?.reason ?? new Error('Socket connect aborted'))
        }

        socket.once('connect', onConnect)
        socket.once('error', onError)
        signal?.addEventListener('abort', onAbort, { once: true })

        if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
          timer = setTimeout(() => {
            abandon(new Error(`Socket connect timed out after ${timeoutMs}ms`))
          }, timeoutMs)
          timer.unref()
        }
      })
    },
  })
}

const DEFAULT_HIGH_WATER_MARK = 1_048_576
const END_GRACE_MS = 2_000

export type CreateTransportStreamOptions<R> = FromJSONLinesOptions<R> & {
  highWaterMark?: number
  signal?: AbortSignal
}

function waitForDrain(socket: Socket, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let graceTimer: ReturnType<typeof setTimeout> | undefined

    function cleanup(): void {
      socket.off('drain', onDrain)
      socket.off('close', onClose)
      socket.off('error', onError)
      signal?.removeEventListener('abort', onAbort)
      if (graceTimer != null) {
        clearTimeout(graceTimer)
        graceTimer = undefined
      }
    }
    function onDrain(): void {
      cleanup()
      resolve()
    }
    function onClose(): void {
      cleanup()
      reject(new Error('Socket closed while draining'))
    }
    function onError(err: Error): void {
      cleanup()
      reject(err)
    }
    function onAbort(): void {
      graceTimer = setTimeout(() => {
        cleanup()
        reject(signal?.reason ?? new Error('Socket drain aborted'))
      }, END_GRACE_MS)
      graceTimer.unref()
    }
    socket.on('drain', onDrain)
    socket.on('close', onClose)
    socket.on('error', onError)
    if (signal?.aborted) {
      onAbort()
    } else {
      signal?.addEventListener('abort', onAbort, { once: true })
    }
  })
}

export async function createTransportStream<R, W>(
  source: SocketSource,
  options?: CreateTransportStreamOptions<R>,
): Promise<ReadableWritablePair<R, W>> {
  const socket = await Promise.resolve(typeof source === 'function' ? source() : source)
  const { highWaterMark = DEFAULT_HIGH_WATER_MARK, signal, ...jsonOptions } = options ?? {}

  let socketError: Error | null = null
  let ending = false
  let closeReadable = () => {}
  let stopDecoding = () => {}
  socket.on('error', (err: Error) => {
    socketError = err
  })

  const readable = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let settled = false
        function onData(buffer: Buffer): void {
          if (settled || ending) {
            return
          }
          controller.enqueue(buffer)
          if ((controller.desiredSize ?? 0) <= 0) {
            socket.pause()
          }
        }
        function onClose(): void {
          if (settled) {
            return
          }
          settled = true
          detach()
          try {
            controller.close()
          } catch {}
        }
        function onError(err: Error): void {
          if (
            (ending || socket.writableEnded || socket.readableEnded) &&
            'code' in err &&
            (err.code === 'EPIPE' || err.code === 'ECONNRESET')
          ) {
            onClose()
            return
          }
          if (settled) {
            return
          }
          settled = true
          detach()
          controller.error(err)
        }
        function detach(): void {
          socket.off('data', onData)
          socket.off('close', onClose)
          socket.off('end', onClose)
          socket.off('error', onError)
        }
        socket.on('data', onData)
        socket.on('close', onClose)
        socket.on('end', onClose)
        socket.on('error', onError)
        closeReadable = onClose
      },
      cancel() {
        closeReadable()
        socket.resume()
      },
      pull() {
        socket.resume()
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark }),
  )
    .pipeThrough(
      fromJSONLines<R>({
        ...jsonOptions,
        // kigu-allow unchecked-input: published signature, Client and Server check messages when given a protocol
        decode: (text) => parseMessage<R>(text, jsonOptions.decode),
      }),
    )
    .pipeThrough(
      new TransformStream<R, R>({
        start(controller) {
          stopDecoding = () => controller.terminate()
        },
        transform(value, controller) {
          controller.enqueue(value)
        },
      }),
    )

  function releaseSocket(): void {
    if (!socket.destroyed) {
      socket.destroy()
    }
  }

  const writable = writeTo<W>(
    async (msg) => {
      try {
        if (socketError != null) {
          throw socketError
        }
        if (socket.destroyed || socket.writableEnded) {
          throw new Error('Socket is closed')
        }
        if (!socket.write(`${JSON.stringify(encodeMessage(msg))}\n`)) {
          await waitForDrain(socket, signal)
        }
      } catch (cause) {
        releaseSocket()
        throw cause
      }
    },
    async () => {
      ending = true
      stopDecoding()
      await new Promise<void>((resolve) => {
        if (socket.destroyed || socketError != null) {
          resolve()
          return
        }
        function onClose(): void {
          clearTimeout(timer)
          socket.off('close', onClose)
          resolve()
        }
        const timer = setTimeout(onClose, END_GRACE_MS)
        timer.unref()
        socket.once('close', onClose)
        if (!socket.writableEnded) {
          socket.end()
        }
        socket.resume()
      })
      releaseSocket()
    },
    async () => {
      releaseSocket()
    },
  )

  return { readable, writable }
}

export type SocketTransportParams<R> = CreateTransportStreamOptions<R> & {
  socket: SocketSource | string
  signal?: AbortSignal
  connectTimeoutMs?: number
}

export class SocketTransport<R, W> extends Transport<R, W> {
  constructor(params: SocketTransportParams<R>) {
    const { connectTimeoutMs, socket, signal, ...options } = params
    const source: SocketSource =
      typeof socket === 'string'
        ? () => connectSocket(socket, { timeoutMs: connectTimeoutMs, signal })
        : socket

    let socketPromise: Promise<Socket> | undefined =
      typeof source === 'function' ? undefined : Promise.resolve(source)
    function getSocket(): Promise<Socket> {
      socketPromise ??= Promise.resolve(typeof source === 'function' ? source() : source)
      return socketPromise
    }

    super({
      stream: () => {
        this.signal.throwIfAborted()
        return createTransportStream(getSocket, { ...options, signal: this.signal })
      },
      signal,
    })

    this.events.on('disposed', async () => {
      if (socketPromise == null) {
        return
      }
      try {
        const sock = await socketPromise
        sock.destroy()
      } catch {}
    })
  }
}

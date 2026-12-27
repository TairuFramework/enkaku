import { Disposer } from '@sozai/async'
import type { EventEmitter } from '@sozai/event'
import { getLogger } from '@sozai/log'
import { createConnection, writeTo } from '@sozai/stream'

import { TransportEventEmitter, type TransportEvents } from './events.js'

export type { TransportEvents } from './events.js'

export type TransportStream<R, W> = ReadableWritablePair<R, W> | Promise<ReadableWritablePair<R, W>>

export type TransportInput<R, W> = TransportStream<R, W> | (() => TransportStream<R, W>)

export type StreamActivity = {
  receivedAt: number
  heartbeatIntervalMs: number
}

export type TransportType<R, W> = Disposer &
  Partial<{
    get openFailed(): boolean
    get streamActivity(): StreamActivity | undefined
  }> & {
    [Symbol.asyncIterator](): AsyncIterator<R, R | null>
    get events(): EventEmitter<TransportEvents>
    getWritable: () => WritableStream<W>
    holdMessage?(message: unknown): (() => void) | undefined
    getMessageContext?(message: unknown): unknown
    read: () => Promise<ReadableStreamReadResult<R>>
    write: (value: W) => Promise<void>
  }

export type TransportParams<R, W> = {
  signal?: AbortSignal
  stream: TransportInput<R, W>
}

export class Transport<R, W> extends Disposer implements TransportType<R, W> {
  #events: TransportEventEmitter
  #openFailed = false
  #params: TransportParams<R, W>
  /** @internal */
  _reader: Promise<ReadableStreamDefaultReader<R>> | undefined
  /** @internal */
  _stream: Promise<ReadableWritablePair<R, W>> | undefined
  /** @internal */
  _writer: Promise<WritableStreamDefaultWriter<W>> | undefined

  constructor(params: TransportParams<R, W>) {
    super({
      dispose: async (reason?: unknown) => {
        try {
          await this.#events.emit('disposing', { reason })
        } catch (cause) {
          this.#events.logFailure('disposing', cause)
        }
        if (this._stream != null) {
          try {
            const writer = await this._getWriter()
            await writer.close()
          } catch {}
        }
        try {
          await this.#events.emit('disposed', { reason })
        } catch (cause) {
          this.#events.logFailure('disposed', cause)
        }
      },
      signal: params.signal,
    })
    this.#events = new TransportEventEmitter(getLogger(['enkaku', 'transport']))
    this.#params = params
  }

  get openFailed(): boolean {
    return this.#openFailed
  }

  get events(): EventEmitter<TransportEvents> {
    return this.#events
  }

  async #openStream(): Promise<ReadableWritablePair<R, W>> {
    const { stream } = this.#params
    try {
      return await (typeof stream === 'function' ? stream() : stream)
    } catch (error) {
      this.#openFailed = true
      throw error
    }
  }

  /** @internal */
  _getStream(): Promise<ReadableWritablePair<R, W>> {
    this._stream ??= this.#openStream()
    return this._stream
  }

  /** @internal */
  _getReader(): Promise<ReadableStreamDefaultReader<R>> {
    if (this._reader == null) {
      this._reader = this._getStream().then(({ readable }) => {
        return readable.getReader()
      })
    }
    return this._reader
  }

  /** @internal */
  _getWriter(): Promise<WritableStreamDefaultWriter<W>> {
    if (this._writer == null) {
      this._writer = this._getStream().then(({ writable }) => {
        return writable.getWriter()
      })
    }
    return this._writer
  }

  getWritable(): WritableStream<W> {
    return writeTo<W>(async (value) => await this.write(value))
  }

  async read(): Promise<ReadableStreamReadResult<R>> {
    const reader = await this._getReader()
    try {
      return await reader.read()
    } catch (error) {
      try {
        await this.#events.emit('readFailed', { error: error as Error })
      } catch (cause) {
        this.#events.logFailure('readFailed', cause)
      }
      throw error
    }
  }

  async write(value: W): Promise<void> {
    const writer = await this._getWriter()
    await writer.write(value)
  }

  [Symbol.asyncIterator]() {
    return {
      next: async () => {
        const next = await this.read()
        return next.done ? { done: true as const, value: next.value ?? null } : next
      },
    }
  }
}

export type DirectTransportsOptions = {
  signal?: AbortSignal
}

export class DirectTransports<ToClient, ToServer> extends Disposer {
  #client: TransportType<ToClient, ToServer>
  #server: TransportType<ToServer, ToClient>

  constructor(options: DirectTransportsOptions = {}) {
    super({
      ...options,
      dispose: async (reason?: unknown) => {
        await Promise.all([this.#client.dispose(reason), this.#server.dispose(reason)])
      },
    })
    const [serverStream, clientStream] = createConnection<ToClient, ToServer>()
    this.#client = new Transport({ stream: clientStream })
    this.#server = new Transport({ stream: serverStream })
  }

  get client(): TransportType<ToClient, ToServer> {
    return this.#client
  }

  get server(): TransportType<ToServer, ToClient> {
    return this.#server
  }
}

export { decodeMessage, encodeMessage, type MessageDecoder, parseMessage } from './wire.js'

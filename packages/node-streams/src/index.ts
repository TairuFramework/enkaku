import { Readable, Writable } from 'node:stream'
import { encodeMessage, parseMessage, Transport } from '@enkaku/transport'
import { createPipe, type FromJSONLinesOptions, fromJSONLines, toJSONLines } from '@sozai/stream'

export type Streams = { readable: Readable; writable: Writable }
export type StreamsOrPromise = Streams | Promise<Streams>
export type StreamsSource = StreamsOrPromise | (() => StreamsOrPromise)

export type CreateTransportStreamOptions<R = unknown> = FromJSONLinesOptions<R> & {
  onWriteError?: (error: Error) => void
}

export async function createTransportStream<R, W>(
  source: StreamsSource,
  options: CreateTransportStreamOptions<R> = {},
): Promise<ReadableWritablePair<R, W>> {
  const { onWriteError, ...streamOptions } = options
  const streams = await Promise.resolve(typeof source === 'function' ? source() : source)

  const input = Readable.toWeb(streams.readable) as ReadableStream<Uint8Array | string>
  const readable = input.pipeThrough(
    fromJSONLines<R>({
      ...streamOptions,
      // kigu-allow unchecked-input: published signature, Client and Server check messages when given a protocol
      decode: (text) => parseMessage<R>(text, streamOptions.decode),
    }),
  )

  const pipe = createPipe<W>()
  pipe.readable
    .pipeThrough(toJSONLines<W>((message) => JSON.stringify(encodeMessage(message))))
    .pipeTo(Writable.toWeb(streams.writable))
    .catch((cause) => {
      onWriteError?.(cause instanceof Error ? cause : new Error(String(cause)))
    })

  return { readable, writable: pipe.writable }
}

export type NodeStreamsTransportParams<R = unknown> = FromJSONLinesOptions<R> & {
  streams: StreamsSource
  signal?: AbortSignal
}

export class NodeStreamsTransport<R, W> extends Transport<R, W> {
  constructor(params: NodeStreamsTransportParams<R>) {
    const { streams, signal, ...streamOptions } = params
    super({
      stream: () =>
        createTransportStream<R, W>(streams, {
          ...streamOptions,
          onWriteError: (error) => {
            this.events.fire('writeFailed', { error })
          },
        }),
      signal,
    })
  }
}

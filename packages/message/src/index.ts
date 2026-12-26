import { decodeMessage, encodeMessage, Transport } from '@enkaku/transport'
import { getLogger } from '@sozai/log'

export type PortOrPromise = MessagePort | Promise<MessagePort>
export type PortSource = PortOrPromise | (() => PortOrPromise)

export async function createTransportStream<R, W>(
  source: PortSource,
): Promise<ReadableWritablePair<R, W>> {
  const port = await Promise.resolve(typeof source === 'function' ? source() : source)

  let readableController: ReadableStreamDefaultController<R> | undefined
  function shutdown(): void {
    port.onmessage = null
    try {
      readableController?.close()
    } catch {}
    port.close()
  }

  const readable = new ReadableStream<R>({
    start(controller) {
      readableController = controller
      port.onmessage = (msg) => {
        let message: R
        try {
          // kigu-allow unchecked-input: published signature, Client and Server check messages when given a protocol
          message = decodeMessage<R>(msg.data)
        } catch (cause) {
          getLogger(['enkaku', 'message']).warn('Invalid transport message dropped', { cause })
          return
        }
        controller.enqueue(message)
      }
      port.start()
    },
    cancel() {
      port.onmessage = null
      port.close()
    },
  })

  const writable = new WritableStream<W>({
    write(msg) {
      port.postMessage(encodeMessage(msg))
    },
    close() {
      shutdown()
    },
    abort() {
      shutdown()
    },
  })

  return { readable, writable }
}

export type MessageTransportParams = {
  port: PortSource
  signal?: AbortSignal
}

export class MessageTransport<R, W> extends Transport<R, W> {
  constructor(params: MessageTransportParams) {
    super({ stream: () => createTransportStream(params.port), signal: params.signal })
  }
}

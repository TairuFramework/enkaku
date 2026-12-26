import type { ProtocolDefinition, ServerTransportOf } from '@enkaku/protocol'
import {
  type ServeParams,
  type Server,
  type ServerAccessOptions,
  type ServerBaseParams,
  serve,
} from '@enkaku/server'
import { decodeMessage, encodeMessage, Transport } from '@enkaku/transport'
import { getLogger } from '@sozai/log'
import { type IpcMainEvent, ipcMain, MessageChannelMain, type MessagePortMain } from 'electron'

import { isAllowedSenderURL, type SenderURLAllowlist } from './allowlist.js'
import { DEFAULT_BRIDGE_NAME } from './constants.js'

export type PortOrPromise = MessagePortMain | Promise<MessagePortMain>
export type PortInput = PortOrPromise | (() => PortOrPromise)
export type PortHandler = (port: MessagePortMain, event: IpcMainEvent) => void | Promise<void>

export async function createMainTransportStream<R, W>(
  input: PortInput,
): Promise<ReadableWritablePair<R, W>> {
  const port = await Promise.resolve(typeof input === 'function' ? input() : input)

  const readable = new ReadableStream({
    start(controller) {
      port.on('message', (msg) => {
        let message: R
        try {
          // kigu-allow unchecked-input: published signature, Client and Server check messages when given a protocol
          message = decodeMessage<R>(msg.data)
        } catch (cause) {
          getLogger(['enkaku', 'electron', 'main']).warn('Invalid transport message dropped', {
            cause,
          })
          return
        }
        controller.enqueue(message)
      })
      port.start()
    },
  })

  const writable = new WritableStream({
    write(msg) {
      port.postMessage(encodeMessage(msg))
    },
  })

  return { readable, writable }
}

export type HandleProcessPortOptions = {
  allowedSenderURLs?: SenderURLAllowlist
}

export function handleProcessPort(
  name: string,
  handler: PortHandler,
  options: HandleProcessPortOptions = {},
) {
  const { allowedSenderURLs } = options
  function logFailure(cause: unknown): void {
    getLogger(['enkaku', 'electron', 'main']).error('Failed to create process port', { cause })
  }

  async function createPort(event: IpcMainEvent, id: unknown): Promise<void> {
    if (allowedSenderURLs != null) {
      const senderURL = event.senderFrame?.url
      if (senderURL == null || !isAllowedSenderURL(senderURL, allowedSenderURLs)) {
        return
      }
    }
    const channel = `enkaku:process/${name}/port`
    const answer = typeof id === 'string' ? { id } : null
    const { port1, port2 } = new MessageChannelMain()
    try {
      await handler(port1, event)
    } catch (cause) {
      logFailure(cause)
      event.sender.postMessage(channel, answer)
      return
    }
    event.sender.postMessage(channel, answer, [port2])
  }

  ipcMain.on(`enkaku:process/${name}/create`, (event, id) => {
    createPort(event, id).catch(logFailure)
  })
}

export type ServeProcessParams<Protocol extends ProtocolDefinition> = Omit<
  ServerBaseParams<Protocol>,
  'transports'
> &
  ServerAccessOptions & {
    name?: string
    allowedSenderURLs?: SenderURLAllowlist
  }

export function serveProcess<Protocol extends ProtocolDefinition>(
  params: ServeProcessParams<Protocol>,
) {
  const { name, allowedSenderURLs, ...serverParams } = params
  const active = new Map<
    number,
    { port: MessagePortMain; server: Server<Protocol>; onDestroyed: () => void }
  >()

  handleProcessPort(
    name ?? DEFAULT_BRIDGE_NAME,
    (port, event) => {
      const senderID = event.sender.id

      const previous = active.get(senderID)
      if (previous != null) {
        active.delete(senderID)
        event.sender.removeListener('destroyed', previous.onDestroyed)
        previous.port.close()
        void previous.server.dispose()
      }

      const transport = new Transport({
        stream: createMainTransportStream(port),
      }) as ServerTransportOf<Protocol>
      const server = serve<Protocol>({ transport, ...serverParams } as ServeParams<Protocol>)
      const onDestroyed = () => {
        if (active.get(senderID)?.server === server) {
          active.delete(senderID)
        }
        port.close()
        void server.dispose()
      }
      active.set(senderID, { port, server, onDestroyed })

      event.sender.once('destroyed', onDestroyed)
    },
    { allowedSenderURLs },
  )
}

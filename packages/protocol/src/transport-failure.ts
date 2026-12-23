import type { ErrorReplyPayload } from './types/calls.js'

export type TransportFailure = Pick<
  ErrorReplyPayload<string, Record<string, unknown> | undefined>,
  'code' | 'msg' | 'data'
>

const marker = Symbol.for('enkaku.transportFailure')

export function markTransportFailure<TMessage extends object>(
  message: TMessage,
  failure: TransportFailure,
): TMessage {
  return Object.defineProperty(message, marker, { value: failure })
}

export function getTransportFailure(message: unknown): TransportFailure | undefined {
  if (message == null || typeof message !== 'object') return undefined
  return (message as { [marker]?: TransportFailure })[marker]
}

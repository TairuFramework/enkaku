import { decodeSignedToken, stringifyToken, type Token } from '@kokuin/token'

export function encodeMessage(message: unknown): unknown {
  if (
    typeof message === 'object' &&
    message !== null &&
    'signature' in message &&
    typeof message.signature === 'string' &&
    'header' in message &&
    'payload' in message
  ) {
    return stringifyToken(message as Token)
  }
  return message
}

export function decodeMessage<T = unknown>(message: unknown): T {
  if (
    typeof message !== 'string' ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(message)
  ) {
    return message as T
  }
  const token = decodeSignedToken(message)
  for (const value of [token.header, token.payload]) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('Invalid token: header and payload must be objects')
    }
  }
  // kigu-allow unchecked-input: published signature, Client and Server check messages when given a protocol
  return token as T
}

export type MessageDecoder<T> = (text: string) => T

export function parseMessage<T = unknown>(text: string, decode?: MessageDecoder<T>): T {
  const parsed: unknown = JSON.parse(text)
  // kigu-allow unchecked-input: published signature, Client and Server check messages when given a protocol
  const message = decodeMessage<T>(parsed)
  return decode == null ? message : decode(message === parsed ? text : JSON.stringify(message))
}

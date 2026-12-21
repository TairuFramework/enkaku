import type { ErrorObject } from '../schemas/error.js'
import type { RequestType } from '../schemas/protocol.js'

export type AbortCallPayload = {
  typ: 'abort'
  rid: string
  rsn?: string
}

export type EventCallPayload<
  Procedure extends string,
  Data extends Record<string, unknown> | undefined,
> = {
  typ: 'event'
  prc: Procedure
} & (Data extends undefined ? { data?: never } : { data: Data })

export type RequestCallPayload<Type extends RequestType, Procedure extends string, Params> = {
  typ: Type
  prc: Procedure
  rid: string
  prm: Params
  /** The sender holds the receiver's identity document. */
  doc?: boolean
}

export type SendCallPayload<Procedure extends string, Value> = {
  typ: 'send'
  prc: Procedure
  rid: string
  val: Value
}

export type UnknownCallPayload =
  | AbortCallPayload
  | EventCallPayload<string, Record<string, unknown> | undefined>
  | RequestCallPayload<RequestType, string, unknown>
  | SendCallPayload<string, unknown>

export type ErrorReplyPayload<
  Code extends string,
  Data extends Record<string, unknown> | undefined,
> = {
  typ: 'error'
  rid: string
  req?: string
  code: Code
  msg: string
  data: Data
}

export type ErrorReplyPayloadOf<Error = unknown> = [Error] extends [never]
  ? ErrorReplyPayload<string, Record<string, unknown>>
  : Error extends ErrorObject
    ? ErrorReplyPayload<Error['code'], Error['data']>
    : ErrorReplyPayload<string, Record<string, unknown>>

export type ReceiveReplyPayload<Value> = {
  typ: 'receive'
  rid: string
  val: Value
}

export type ResultReplyPayload<Value> = {
  typ: 'result'
  rid: string
  req?: string
  val: Value
}

export type UnknownReplyPayload =
  | ErrorReplyPayloadOf<unknown>
  | ReceiveReplyPayload<unknown>
  | ResultReplyPayload<unknown>

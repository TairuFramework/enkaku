import {
  EnkakuErrors,
  type ErrorReplyPayload as ProtocolErrorReplyPayload,
  type TransportFailure,
} from '@enkaku/protocol'
import {
  CodedError,
  type CodedErrorParams,
  type ErrorObject,
  isErrorObject,
  toErrorObject,
} from '@sozai/error'

type ErrorReplyPayload = ProtocolErrorReplyPayload<string, Record<string, unknown> | undefined>

export type RequestErrorParams = CodedErrorParams

export class RequestError extends CodedError {
  static fromPayload(payload: ErrorReplyPayload | TransportFailure): RequestError {
    const value = { code: payload.code, message: payload.msg, data: payload.data }
    if (isErrorObject(value)) return new RequestError(value)

    return new RequestError(
      EnkakuErrors.params('INVALID_ERROR_REPLY', {
        message: typeof payload.msg === 'string' ? payload.msg : 'Invalid error reply',
        data: { code: payload.code },
      }),
    )
  }

  constructor(params: RequestErrorParams) {
    const { code, data, message } = params
    super({ code, data, message, ...('cause' in params ? { cause: params.cause } : {}) })
    this.name = 'RequestError'
  }

  toString() {
    return `[RequestError] code ${this.code}: ${this.message}`
  }

  toJSON(): ErrorObject {
    return toErrorObject(this)
  }
}

export class ConnectionError extends RequestError {
  constructor(params: RequestErrorParams) {
    super(params)
    this.name = 'ConnectionError'
  }
}

export class RequestTimeoutError extends RequestError {
  constructor(procedure: string, timeoutMs: number) {
    super(
      EnkakuErrors.params('REQUEST_TIMEOUT', {
        data: { procedure, timeoutMs },
        message: `Request '${procedure}' timed out after ${timeoutMs}ms`,
      }),
    )
    this.name = 'RequestTimeoutError'
  }
}

export type ServerAuthenticationReason =
  'REPLY_UNSIGNED' | 'REPLY_INVALID_SIGNATURE' | 'REPLY_IDENTITY_MISMATCH' | 'REPLY_UNBOUND'

export type ServerAuthenticationErrorParams = {
  reason: ServerAuthenticationReason
  expected?: string
  actual?: string
  cause?: unknown
}

export class ServerAuthenticationError extends CodedError {
  #expected?: string
  #actual?: string

  constructor({ reason, expected, actual, cause }: ServerAuthenticationErrorParams) {
    const { code, data } = EnkakuErrors.params(reason)
    super({ code, data, message: `Server reply authentication failed: ${reason}`, cause })
    this.name = 'ServerAuthenticationError'
    this.#expected = expected
    this.#actual = actual
  }

  get expected(): string | undefined {
    return this.#expected
  }

  get actual(): string | undefined {
    return this.#actual
  }
}

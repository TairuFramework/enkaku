import { EnkakuErrors, type ErrorReplyPayload } from '@enkaku/protocol'
import {
  CodedError,
  type CodedErrorParams,
  type ErrorData,
  isPublicError,
  toErrorObject,
} from '@sozai/error'

export type HandlerErrorParams = Omit<CodedErrorParams, 'public'>

export class HandlerError extends CodedError {
  static from(cause: unknown): HandlerError {
    if (cause instanceof HandlerError) return cause
    if (isPublicError(cause)) return new HandlerError({ ...toErrorObject(cause), cause })

    return new HandlerError(
      EnkakuErrors.params('HANDLER_FAILED', {
        cause,
        message: 'Handler execution failed',
      }),
    )
  }

  constructor(params: HandlerErrorParams) {
    super(params)
    this.name = 'Error'
  }

  toPayload(rid: string): ErrorReplyPayload<string, ErrorData> {
    return { typ: 'error', rid, code: this.code, data: this.data, msg: this.message }
  }
}

export type InvocationRejectedErrorParams = { error: CodedError }

export class InvocationRejectedError extends Error {
  #error: CodedError

  constructor({ error }: InvocationRejectedErrorParams) {
    super(error.message, { cause: error })
    this.#error = error
  }

  get error(): CodedError {
    return this.#error
  }
}

export class ReplySigningIdentityError extends Error {
  constructor() {
    super('Signing replies requires a signing server identity')
    this.name = 'ReplySigningIdentityError'
  }
}

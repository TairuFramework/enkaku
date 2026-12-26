import {
  type AnyProcedureDefinition,
  EnkakuErrors,
  type ProtocolDefinition,
  type RequestType,
  type UnknownReplyPayload,
} from '@enkaku/protocol'
import { isErrorObject } from '@sozai/error'
import { checkInput } from '@sozai/json'
import { createValidator, type Schema, type Validator } from '@sozai/schema'
import { createPipe } from '@sozai/stream'

import { RequestError } from './error.js'

type ReplyValueKind = 'result' | 'receive'

type ReplyValueParams = {
  procedure: string
  kind: ReplyValueKind
  value: unknown
}

type ReplyRefusal = { schemaPath?: string; cause?: unknown }

export type ReplyChecks = {
  refuse: (params: ReplyValueParams) => ReplyRefusal | undefined
}

type CompiledSchema = { validator: Validator<unknown> } | { cause: unknown }

const DOCUMENT_MISSING_CODE = EnkakuErrors.params('DOCUMENT_MISSING').code

const checksByProtocol = new WeakMap<ProtocolDefinition, ReplyChecks>()

export function createReplyChecks(protocol: ProtocolDefinition): ReplyChecks {
  const existing = checksByProtocol.get(protocol)
  if (existing != null) return existing

  const compiledSchemas = new Map<string, CompiledSchema>()

  function compile(key: string, schema: Schema): CompiledSchema {
    let compiled = compiledSchemas.get(key)
    if (compiled == null) {
      try {
        compiled = { validator: createValidator<Schema, unknown>(schema, { allErrors: false }) }
      } catch (cause) {
        compiled = { cause }
      }
      compiledSchemas.set(key, compiled)
    }
    return compiled
  }

  const checks: ReplyChecks = {
    refuse({ procedure, kind, value }) {
      const definition: AnyProcedureDefinition | undefined = Object.hasOwn(protocol, procedure)
        ? protocol[procedure]
        : undefined
      if (definition == null || definition.type === 'event') return {}
      if (kind === 'receive' && definition.type === 'request') return {}

      const schema: Schema | undefined =
        kind === 'receive' && definition.type !== 'request' ? definition.receive : definition.result
      if (schema == null) return kind === 'result' ? undefined : {}
      if (value === undefined) return {}

      const compiled = compile(`${kind}:${procedure}`, schema)
      if (!('validator' in compiled)) return compiled
      try {
        const checked = checkInput(value, compiled.validator)
        if (checked.ok) return
        const { schemaPath } = checked.error.data
        return typeof schemaPath === 'string' ? { schemaPath } : {}
      } catch (error) {
        return error instanceof RangeError ? {} : { cause: new Error('Reply check failed') }
      }
    },
  }
  checksByProtocol.set(protocol, checks)
  return checks
}

type InvalidReplyParams = ReplyRefusal & { procedure: string }

function invalidReply({ cause, ...data }: InvalidReplyParams): RequestError {
  return new RequestError(
    EnkakuErrors.params('INVALID_REPLY', {
      message: 'Invalid reply',
      data,
      ...(cause === undefined ? {} : { cause }),
    }),
  )
}

export type CheckReplyParams = {
  checks: ReplyChecks | undefined
  call: { type: RequestType; procedure: string }
  payload: UnknownReplyPayload
}

export function checkReply({ checks, call, payload }: CheckReplyParams): RequestError | undefined {
  if (checks == null) return

  const { procedure } = call
  if (payload.typ === 'error') {
    const { code, msg: message, data } = payload
    return isErrorObject({ code, message, data }) ? undefined : invalidReply({ procedure })
  }
  if (payload.typ !== 'result' && payload.typ !== 'receive') return
  if (payload.typ === 'receive' && call.type === 'request') return invalidReply({ procedure })

  const refusal = checks.refuse({ procedure, kind: payload.typ, value: payload.val })
  return refusal && invalidReply({ procedure, ...refusal })
}

export type DocumentRequestParams = {
  checks: ReplyChecks | undefined
  payload: UnknownReplyPayload
}

export function isDocumentRequest({ checks, payload }: DocumentRequestParams): boolean {
  if (payload.typ !== 'error') return false
  if (checks == null) return EnkakuErrors.is(payload, 'DOCUMENT_MISSING')
  const { code, msg: message, data } = payload
  return (
    code === DOCUMENT_MISSING_CODE &&
    isErrorObject({ code, message, data }) &&
    EnkakuErrors.isDirect(payload, 'DOCUMENT_MISSING')
  )
}

export type ReplyPipe<T> = ReadableWritablePair<T, T> & {
  fail?: (error: Error) => void
}

export function createReplyPipe<T>(checks: ReplyChecks | undefined): ReplyPipe<T> {
  const pipe = createPipe<T>()
  if (checks == null) return pipe

  let failureWhenDrained: Error | undefined
  const reader = pipe.readable.getReader()
  const readable = new ReadableStream<T>({
    async pull(controller) {
      const next = await reader.read()
      if (!next.done) controller.enqueue(next.value)
      else if (failureWhenDrained == null) controller.close()
      else controller.error(failureWhenDrained)
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return {
    readable,
    writable: pipe.writable,
    fail(error) {
      failureWhenDrained = error
    },
  }
}

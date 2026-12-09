import {
  MAX_PEER4_LONG_FORM_LENGTH,
  signedHeaderSchema,
  signedPayloadSchema,
  unsignedHeaderSchema,
} from '@kokuin/token'
import type { Schema } from '@sozai/schema'

/** @internal */
function mergeSignedPayload(payloadSchema: Schema): Schema {
  const payloadObj = payloadSchema as {
    type: string
    properties?: Record<string, Schema>
    required?: Array<string>
  }
  return {
    type: 'object',
    properties: {
      ...signedPayloadSchema.properties,
      iss: { type: 'string', maxLength: MAX_PEER4_LONG_FORM_LENGTH },
      sub: { type: 'string', maxLength: MAX_PEER4_LONG_FORM_LENGTH },
      aud: { type: 'string', maxLength: MAX_PEER4_LONG_FORM_LENGTH },
      ...(payloadObj.properties ?? {}),
    },
    required: [...signedPayloadSchema.required, ...(payloadObj.required ?? [])],
    additionalProperties: false,
  } as const satisfies Schema
}

/** @internal */
export function createSignedMessageSchema(payloadSchema: Schema): Schema {
  return {
    type: 'object',
    properties: {
      header: signedHeaderSchema,
      payload: mergeSignedPayload(payloadSchema),
      signature: { type: 'string', maxLength: 512 },
      data: { type: 'string' },
    },
    required: ['header', 'payload', 'signature'],
    additionalProperties: false,
  } as const satisfies Schema
}

/** @internal */
export function createUnsignedMessageSchema(payloadSchema: Schema): Schema {
  return {
    type: 'object',
    properties: {
      header: unsignedHeaderSchema,
      payload: payloadSchema,
    },
    required: ['header', 'payload'],
    additionalProperties: false,
  } as const
}

export type MessageType = 'signed' | 'unsigned' | 'any'

/** @internal */
export function createMessageSchema(payloadSchema: Schema, type: MessageType = 'any'): Schema {
  switch (type) {
    case 'signed':
      return createSignedMessageSchema(payloadSchema)
    case 'unsigned':
      return createUnsignedMessageSchema(payloadSchema)
    default:
      return {
        anyOf: [
          createSignedMessageSchema(payloadSchema),
          createUnsignedMessageSchema(payloadSchema),
        ],
      } as const
  }
}

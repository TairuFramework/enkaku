import { ErrorCodes, type ServerMessage, type UnknownReplyPayload } from '@enkaku/protocol'
import type { CryptoProvider } from '@kokuin/crypto'
import {
  type DIDResolver,
  decodePeer4,
  encodePeer4,
  isSignedToken,
  normalizeDID,
  verifyToken,
} from '@kokuin/token'

import { ServerAuthenticationError } from './error.js'

export type ReplyVerificationOutcome =
  | { verified: true; serverID: string; payload: UnknownReplyPayload }
  | { verified: false; error: ServerAuthenticationError }

export type VerifyServerReplyParams = {
  message: ServerMessage
  serverID: string
  requestJTI?: string
  crypto?: CryptoProvider
}

export async function verifyServerReply({
  message,
  serverID,
  requestJTI,
  crypto,
}: VerifyServerReplyParams): Promise<ReplyVerificationOutcome> {
  if (!isSignedToken(message)) {
    return {
      verified: false,
      error: new ServerAuthenticationError({ code: ErrorCodes.REPLY_UNSIGNED }),
    }
  }

  try {
    const expected = normalizeDID(serverID)
    let resolver: DIDResolver | undefined
    if (serverID.startsWith('did:peer:4') && expected !== serverID) {
      const { shortForm, doc } = decodePeer4({ longForm: serverID })
      const encoded = encodePeer4(doc)
      if (encoded.longForm !== serverID || encoded.shortForm !== shortForm) {
        throw new Error('Non-canonical did:peer:4 long form')
      }
      resolver = (did) => (did === shortForm ? doc : undefined)
    }

    const verified = await verifyToken<UnknownReplyPayload>({
      token: message,
      resolver,
      crypto,
      keyPurpose: 'write',
    })
    const actual = normalizeDID(verified.payload.iss)
    if (actual !== expected) {
      return {
        verified: false,
        error: new ServerAuthenticationError({
          code: ErrorCodes.REPLY_IDENTITY_MISMATCH,
          expected,
          actual,
        }),
      }
    }

    if (
      (verified.payload.typ !== 'result' && verified.payload.typ !== 'error') ||
      requestJTI == null ||
      !('req' in verified.payload) ||
      verified.payload.req !== requestJTI
    ) {
      return {
        verified: false,
        error: new ServerAuthenticationError({ code: ErrorCodes.REPLY_UNBOUND }),
      }
    }

    return { verified: true, serverID: actual, payload: verified.payload }
  } catch (cause) {
    return {
      verified: false,
      error: new ServerAuthenticationError({ code: ErrorCodes.REPLY_INVALID_SIGNATURE, cause }),
    }
  }
}

export type CompleteReplyVerificationParams = {
  outcome: Promise<ReplyVerificationOutcome>
  isCurrent: (outcome: ReplyVerificationOutcome) => boolean
  onVerified: (outcome: Extract<ReplyVerificationOutcome, { verified: true }>) => void
  onFailure: (error: ServerAuthenticationError) => void
}

export async function completeReplyVerification({
  outcome,
  isCurrent,
  onVerified,
  onFailure,
}: CompleteReplyVerificationParams): Promise<void> {
  const result = await outcome
  if (!isCurrent(result)) return

  if (result.verified) onVerified(result)
  else onFailure(result.error)
}

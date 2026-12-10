import type { ServerMessage, UnknownReplyPayload } from '@enkaku/protocol'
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
  requestJti?: string
}

export async function verifyServerReply({
  message,
  serverID,
  requestJti,
}: VerifyServerReplyParams): Promise<ReplyVerificationOutcome> {
  if (!isSignedToken(message)) {
    return { verified: false, error: new ServerAuthenticationError({ code: 'unsigned' }) }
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

    const verified = await verifyToken<UnknownReplyPayload>({ token: message, resolver })
    const actual = normalizeDID(verified.payload.iss)
    if (actual !== expected) {
      return {
        verified: false,
        error: new ServerAuthenticationError({ code: 'identity-mismatch', expected, actual }),
      }
    }

    if (
      (verified.payload.typ !== 'result' && verified.payload.typ !== 'error') ||
      requestJti == null ||
      !('req' in verified.payload) ||
      verified.payload.req !== requestJti
    ) {
      return { verified: false, error: new ServerAuthenticationError({ code: 'unbound' }) }
    }

    return { verified: true, serverID: actual, payload: verified.payload }
  } catch (cause) {
    return {
      verified: false,
      error: new ServerAuthenticationError({ code: 'invalid-signature', cause }),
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

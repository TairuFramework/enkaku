import { getTransportFailure, type ServerMessage, type UnknownReplyPayload } from '@enkaku/protocol'
import type { CryptoProvider } from '@kokuin/crypto'
import {
  type DIDDoc,
  type DIDResolver,
  encodePeer4,
  isPeer4DID,
  isShortPeer4DID,
  isSignedToken,
  normalizeDID,
  validatePeer4LongForm,
  verifyToken,
} from '@kokuin/token'

import { RequestError, ServerAuthenticationError } from './error.js'

export type ReplyVerificationOutcome =
  | { verified: true; serverID: string; payload: UnknownReplyPayload; document?: DIDDoc }
  | { verified: false; error: ServerAuthenticationError | RequestError }

export type VerifyServerReplyParams = {
  message: ServerMessage
  serverID: string
  requestJTI?: string
  document?: DIDDoc
  crypto?: CryptoProvider
}

export function peerDocument(did: string): DIDDoc | undefined {
  return isPeer4DID(did) && !isShortPeer4DID(did) ? validatePeer4LongForm(did).doc : undefined
}

export async function verifyServerReply({
  message,
  serverID,
  requestJTI,
  crypto,
  document,
}: VerifyServerReplyParams): Promise<ReplyVerificationOutcome> {
  const failure = getTransportFailure(message)
  if (failure != null) return { verified: false, error: RequestError.fromPayload(failure) }

  if (!isSignedToken(message)) {
    return {
      verified: false,
      error: new ServerAuthenticationError({ reason: 'REPLY_UNSIGNED' }),
    }
  }

  try {
    const expected = normalizeDID(serverID)
    const doc = peerDocument(serverID) ?? document
    let resolver: DIDResolver | undefined
    if (doc != null) {
      const { shortForm } = encodePeer4(doc)
      resolver = (did) => (did === shortForm ? doc : undefined)
    }

    // kigu-allow unchecked-input: verifyToken checks iss, typ and req are checked below, the error fields by RequestError.fromPayload, and the value stays unknown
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
          reason: 'REPLY_IDENTITY_MISMATCH',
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
        error: new ServerAuthenticationError({ reason: 'REPLY_UNBOUND' }),
      }
    }

    const received = peerDocument(verified.payload.iss)
    return {
      verified: true,
      serverID: actual,
      payload: verified.payload,
      ...(received == null ? {} : { document: received }),
    }
  } catch (cause) {
    return {
      verified: false,
      error: new ServerAuthenticationError({ reason: 'REPLY_INVALID_SIGNATURE', cause }),
    }
  }
}

export type CompleteReplyVerificationParams = {
  outcome: Promise<ReplyVerificationOutcome>
  isCurrent: (outcome: ReplyVerificationOutcome) => boolean
  onVerified: (outcome: Extract<ReplyVerificationOutcome, { verified: true }>) => void
  onFailure: (error: ServerAuthenticationError | RequestError) => void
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

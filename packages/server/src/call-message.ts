import type { CryptoProvider } from '@kokuin/crypto'
import {
  assertTimeClaimsValid,
  type DIDCache,
  type DIDDoc,
  type DIDResolver,
  type MethodRegistry,
  normalizeDID,
  type SignedToken,
  TokenErrors,
  type VerifiedToken,
  verifyToken,
} from '@kokuin/token'
import { findCodedErrors } from '@sozai/error'

export type CallOpener = { issuer: string; document?: DIDDoc }

type VerifyMessageTokenParams = {
  token: SignedToken
  cache: DIDCache
  crypto?: CryptoProvider
  resolver?: DIDResolver
  methods?: MethodRegistry
}

export class ExpiredMessageTokenError extends Error {}

export async function verifyMessageToken(params: VerifyMessageTokenParams): Promise<VerifiedToken> {
  const verified = await verifyToken({
    ...params,
    keyPurpose: 'write',
    clockTolerance: Number.POSITIVE_INFINITY,
  })

  try {
    assertTimeClaimsValid({ payload: verified.payload })
  } catch (cause) {
    if (
      findCodedErrors(cause).some((item) => item.error === cause) &&
      TokenErrors.is(cause, 'TOKEN_EXPIRED')
    ) {
      throw new ExpiredMessageTokenError('Token expired', { cause })
    }

    throw cause
  }

  return verified
}

export type VerifyCallMessageParams = VerifyMessageTokenParams & { opener?: CallOpener }

export async function verifyCallMessage({
  token,
  opener,
  cache,
  ...options
}: VerifyCallMessageParams): Promise<SignedToken> {
  const held =
    opener?.document != null && normalizeDID(token.payload.iss) === opener.issuer
      ? opener
      : undefined
  const { header, payload, signature, data } = await verifyMessageToken({
    ...options,
    token,
    cache:
      held == null
        ? cache
        : {
            get: (did) => (did === held.issuer ? held.document : cache.get(did)),
            set: (entry) => cache.set(entry),
          },
  })
  return { header, payload, signature, data }
}

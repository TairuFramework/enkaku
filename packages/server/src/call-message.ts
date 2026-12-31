import { EnkakuErrors } from '@enkaku/protocol'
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

export type CallOpener = { issuer: string; document?: DIDDoc }

type VerifyMessageTokenParams = {
  token: SignedToken
  cache: DIDCache
  crypto?: CryptoProvider
  resolver?: DIDResolver
  methods?: MethodRegistry
}

export async function verifyMessageToken(params: VerifyMessageTokenParams): Promise<VerifiedToken> {
  const verified = await verifyToken({
    ...params,
    keyPurpose: 'write',
    clockTolerance: Number.POSITIVE_INFINITY,
  })

  try {
    assertTimeClaimsValid({ payload: verified.payload })
  } catch (cause) {
    if (TokenErrors.is(cause, 'TOKEN_EXPIRED')) {
      throw EnkakuErrors.create('TOKEN_EXPIRED', { message: 'Token expired', cause })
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

import type { CryptoProvider } from '@kokuin/crypto'
import {
  type DIDCache,
  type DIDDoc,
  type DIDResolver,
  type MethodRegistry,
  normalizeDID,
  type SignedToken,
  verifyToken,
} from '@kokuin/token'

export type CallOpener = { issuer: string; document?: DIDDoc }

export type VerifyCallMessageParams = {
  token: SignedToken
  opener?: CallOpener
  cache: DIDCache
  crypto?: CryptoProvider
  resolver?: DIDResolver
  methods?: MethodRegistry
}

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
  const { header, payload, signature, data } = await verifyToken({
    ...options,
    keyPurpose: 'write',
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

import {
  assertNonExpired,
  CapabilityErrors,
  checkCapability,
  type DelegationChainOptions,
  hasPartsMatch,
} from '@kokuin/capability'
import { normalizeDID, type SignedToken, TokenErrors } from '@kokuin/token'
import { findCodedErrors } from '@sozai/error'

export type AccessDecision = { verifyDelegation: () => Promise<boolean> }

function createAccessDecision(
  serverID: string,
  payload: ProcedureAccessPayload,
  options?: DelegationChainOptions,
  verified = false,
): AccessDecision {
  let verification: Promise<boolean> | undefined = verified ? Promise.resolve(true) : undefined
  const verify = async (): Promise<boolean> => {
    if (payload.sub == null || normalizeDID(payload.sub) === normalizeDID(payload.iss)) return false
    try {
      await checkCapability({
        ...options,
        permission: { act: payload.prc as string, res: serverID },
        payload,
      })
      return true
    } catch (err) {
      if (
        findCodedErrors(err).some((item) => item.error === err) &&
        (CapabilityErrors.is(
          err,
          'INVALID_CAPABILITY',
          'CAPABILITY_EXPIRED',
          'DENY_SET_UNAVAILABLE',
        ) ||
          TokenErrors.is(err, 'INVALID_PAYLOAD', 'INVALID_TOKEN'))
      ) {
        return false
      }

      throw err
    }
  }
  return { verifyDelegation: () => (verification ??= verify()) }
}

export type EncryptionPolicy = 'required' | 'optional' | 'none'

export type ProcedureAccessPayload = {
  iss: string
  sub?: string
  aud?: string
  prc?: string
  exp?: number
}

export type AllowContext = {
  pattern: string
  procedure: string
  payload: ProcedureAccessPayload
  serverID: string
  verifyDelegation: () => Promise<boolean>
}

export type AllowPredicate = (ctx: AllowContext) => boolean | Promise<boolean>

export type AccessRule = {
  allow: true | Array<string> | AllowPredicate
  encryption?: EncryptionPolicy
}

export type AccessRules = Record<string, AccessRule>

export function resolveEncryptionPolicy(
  procedure: string,
  rules: AccessRules | undefined,
  globalPolicy: EncryptionPolicy,
): EncryptionPolicy {
  if (rules != null) {
    for (const [pattern, rule] of Object.entries(rules)) {
      if (hasPartsMatch({ expected: procedure, actual: pattern })) {
        if (rule.encryption != null) {
          return rule.encryption
        }
      }
    }
  }
  return globalPolicy
}

export async function checkProcedureAccess(
  serverID: string,
  rules: AccessRules,
  token: SignedToken<ProcedureAccessPayload>,
  options?: DelegationChainOptions,
): Promise<AccessDecision> {
  const decision = createAccessDecision(serverID, token.payload, options)
  return evaluateProcedureAccess(serverID, rules, token, decision)
}

async function evaluateProcedureAccess(
  serverID: string,
  rules: AccessRules,
  token: SignedToken<ProcedureAccessPayload>,
  decision: AccessDecision,
): Promise<AccessDecision> {
  const { verifyDelegation } = decision
  const payload = token.payload
  if (payload.prc == null) {
    throw new Error('No procedure to check')
  }

  const procedure = payload.prc

  for (const [pattern, rule] of Object.entries(rules)) {
    if (!hasPartsMatch({ expected: procedure, actual: pattern })) continue

    const { allow } = rule

    if (allow === true) {
      return decision
    }

    if (Array.isArray(allow)) {
      const normalizedAllow = allow.map(normalizeDID)
      const normalizedIss = normalizeDID(payload.iss)
      if (normalizedAllow.includes(normalizedIss)) return decision
      if (payload.sub != null) {
        const normalizedSub = normalizeDID(payload.sub)
        if (normalizedAllow.includes(normalizedSub)) {
          if (await verifyDelegation()) return decision
        }
      }
      continue
    }

    const ctx: AllowContext = {
      pattern,
      procedure,
      payload,
      serverID,
      verifyDelegation,
    }
    if (await allow(ctx)) return decision
  }

  throw new Error('Access denied')
}

export class InvalidAudienceError extends Error {
  constructor() {
    super('Invalid audience')
  }
}

export async function checkClientToken(
  serverID: string,
  rules: AccessRules,
  token: SignedToken,
  options?: DelegationChainOptions,
): Promise<AccessDecision> {
  const payload = token.payload
  const procedure = (payload as ProcedureAccessPayload).prc
  if (procedure == null) {
    throw new Error('No procedure to check')
  }

  const decision = createAccessDecision(serverID, payload, options)
  const normalizedServerID = normalizeDID(serverID)

  if (normalizeDID(payload.iss) === normalizedServerID) {
    if (payload.aud != null && normalizeDID(payload.aud) !== normalizedServerID) {
      throw new InvalidAudienceError()
    }
    if (payload.exp != null) {
      assertNonExpired({ payload, atTime: options?.atTime })
    }
    return decision
  }

  if (payload.sub != null && normalizeDID(payload.sub) === normalizedServerID) {
    await checkCapability({
      ...options,
      permission: { act: procedure, res: serverID },
      payload,
    })
    return createAccessDecision(serverID, payload, options, true)
  }

  if (payload.aud == null || normalizeDID(payload.aud) !== normalizedServerID) {
    throw new InvalidAudienceError()
  }
  return evaluateProcedureAccess(
    serverID,
    rules,
    token as SignedToken<ProcedureAccessPayload>,
    decision,
  )
}

import { setTimeout as delay } from 'node:timers/promises'

import type { FastifyRequest } from 'fastify'
import { errors as joseErrors, type JWTPayload, jwtVerify } from 'jose'
import { z } from 'zod'

import { HttpError } from '../../bootstrap/http-error.js'
import type {
  AuthenticatedRequestClaims,
  AuthenticatedRequestContext,
  RequestAuthenticator,
} from '../../bootstrap/request-auth.js'

const verifiedJwtClaimsSchema = z.object({
  email: z.string().email().optional(),
  role: z.literal('authenticated'),
  session_id: z.string().uuid().optional(),
  sub: z.string().uuid(),
})

export interface JwtAuthRuntimeConfig {
  audience: string
  issuer: string
  secret: string
}

export interface AccessSessionValidator {
  isSessionActive: (userId: string, sessionId: string) => Promise<boolean>
}

export class JwtRequestAuthenticator implements RequestAuthenticator {
  private readonly pendingChecks = new Map<string, Promise<boolean>>()

  constructor(
    private readonly config: JwtAuthRuntimeConfig,
    private readonly sessionValidator?: AccessSessionValidator | undefined,
  ) {}

  async authenticate(
    request: Pick<FastifyRequest, 'headers'>,
    options?: { batchSessionCheck?: boolean },
  ): Promise<AuthenticatedRequestContext> {
    const accessToken = readBearerToken(request.headers.authorization)

    if (!accessToken) {
      throw new HttpError(
        401,
        'authentication_required',
        'A valid bearer token is required for this request.',
      )
    }

    const claims = await this.verifyAccessToken(accessToken)

    if (this.sessionValidator) {
      const { sub, sessionId } = claims
      if (!sessionId) throw invalidAccessTokenError()
      const validator = this.sessionValidator
      const check = () => validator.isSessionActive(sub, sessionId)
      const active = options?.batchSessionCheck
        ? await this.batchCheck(sub + ':' + sessionId, check)
        : await check()
      if (!active) throw invalidAccessTokenError()
    }

    return {
      accessToken,
      claims,
    }
  }

  // JWT verification is per request. Share only checks waiting to start,
  // never an earlier session result or a query already in progress.
  private batchCheck(key: string, check: () => Promise<boolean>) {
    const waiting = this.pendingChecks.get(key)
    if (waiting) return waiting
    const pending = delay(5).then(() => {
      this.pendingChecks.delete(key)
      return check()
    })
    this.pendingChecks.set(key, pending)
    return pending
  }

  private async verifyAccessToken(
    accessToken: string,
  ): Promise<AuthenticatedRequestClaims> {
    return verifyJwtAccessToken(accessToken, this.config)
  }
}

export async function verifyJwtAccessToken(
  accessToken: string,
  config: JwtAuthRuntimeConfig,
): Promise<AuthenticatedRequestClaims> {
  const secretKey = new TextEncoder().encode(config.secret)

  try {
    const { payload } = await jwtVerify(accessToken, secretKey, {
      algorithms: ['HS256'],
      audience: config.audience,
      issuer: config.issuer,
    })

    return normalizeVerifiedClaims(payload)
  } catch (error) {
    if (isJoseAuthError(error)) {
      throw invalidAccessTokenError()
    }

    throw error
  }
}

function normalizeVerifiedClaims(
  payload: JWTPayload,
): AuthenticatedRequestClaims {
  const parsedClaims = verifiedJwtClaimsSchema.safeParse(payload)

  if (!parsedClaims.success) {
    throw invalidAccessTokenError()
  }

  return {
    email: parsedClaims.data.email,
    payload: payload,
    role: 'authenticated',
    sessionId: parsedClaims.data.session_id,
    sub: parsedClaims.data.sub,
  }
}

function readBearerToken(
  authorizationHeader: string | undefined,
): string | undefined {
  if (!authorizationHeader) {
    return undefined
  }

  const [scheme, token] = authorizationHeader.split(' ')

  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    return undefined
  }

  return token
}

function invalidAccessTokenError(): HttpError {
  return new HttpError(
    401,
    'invalid_access_token',
    'The provided access token is invalid or expired.',
  )
}

function isJoseAuthError(error: unknown): boolean {
  return (
    error instanceof joseErrors.JWTExpired ||
    error instanceof joseErrors.JOSEAlgNotAllowed ||
    error instanceof joseErrors.JWTInvalid ||
    error instanceof joseErrors.JWSInvalid ||
    error instanceof joseErrors.JWSSignatureVerificationFailed
  )
}

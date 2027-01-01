import { apiErrorSchema, generateUuidV7 } from '@planner/contracts'

import { resolveClientTimeZone } from '@/shared/lib/date'
import { withWorkspaceMutationLock } from '@/shared/lib/offline-sync'

import { withRequestTimeout } from './request-timeout'
import {
  readWorkspaceWriteEpochs,
  rememberWorkspaceWriteEpoch,
} from './workspace-epoch'

export type ApiClientFetch = typeof fetch
export type ApiRequestSignal = AbortSignal | undefined

// Each tab has its own identity, even when two tabs share a login.
let workspaceClientId: string | undefined
// Only the first session read precedes all the page's data queries. A token
// refresh must never advance the live cursor past an unseen edit.
let initialRevision:
  { workspaceId: string; actorUserId: string; value: string } | undefined

export interface ApiClientErrorOptions {
  code: string
  details?: unknown
  status: number
}

export interface ApiClientConfig {
  accessToken?: string | undefined
  actorUserId?: string | undefined
  apiBaseUrl: string
  clientTimeZone?: string | undefined
  workspaceId?: string | undefined
}

export interface ApiClientRequestOptions<TResponse> {
  actorHeader?: 'always' | 'never' | 'write'
  body?: unknown
  credentials?: RequestCredentials | undefined
  fallbackErrorCode?: string | undefined
  fallbackErrorMessage?: string | undefined
  headers?: HeadersInit | undefined
  method?: 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT'
  path: string
  query?: Record<string, string | number | undefined> | undefined
  responseSchema?: { parse: (value: unknown) => TResponse } | undefined
  signal?: ApiRequestSignal
  writeAccess?: boolean | undefined
  timeoutMs?: number | undefined
}

export function createApiRequester<TError extends Error>(
  config: ApiClientConfig,
  createError: (message: string, options: ApiClientErrorOptions) => TError,
  fetchFn: ApiClientFetch = fetch,
  defaults: {
    fallbackErrorCode?: string | undefined
    fallbackErrorMessage?: string | undefined
  } = {},
) {
  const baseUrl = config.apiBaseUrl.replace(/\/$/, '')
  const writeEpochs = config.workspaceId
    ? readWorkspaceWriteEpochs(config.workspaceId, config.actorUserId)
    : {}
  const writeEpoch = config.workspaceId
    ? (writeEpochs[config.workspaceId] ?? '0')
    : '0'

  async function request<TResponse>(
    options: ApiClientRequestOptions<TResponse>,
  ): Promise<TResponse> {
    return requestResponse(options, (response) =>
      readRequest(response, options),
    )
  }

  async function requestResponse<TResponse>(
    options: ApiClientRequestOptions<unknown>,
    consume: (response: Response) => Promise<TResponse>,
  ): Promise<TResponse> {
    return withRequestTimeout(
      (signal) => {
        const operation = async () => {
          if (signal.aborted) throw signal.reason
          return consume(await sendRaw({ ...options, signal }))
        }
        return config.workspaceId && options.method && options.method !== 'GET'
          ? withWorkspaceMutationLock(config.workspaceId, operation)
          : operation()
      },
      { signal: options.signal, timeoutMs: options.timeoutMs },
    )
  }

  async function readRequest<TResponse>(
    response: Response,
    options: ApiClientRequestOptions<TResponse>,
  ): Promise<TResponse> {
    if (response.status === 204) {
      return undefined as TResponse
    }

    const payload = await readResponsePayload(response)

    if (!response.ok) {
      throwApiError({
        createError,
        fallbackCode:
          options.fallbackErrorCode ??
          defaults.fallbackErrorCode ??
          'request_failed',
        fallbackMessage:
          options.fallbackErrorMessage ??
          defaults.fallbackErrorMessage ??
          'Request failed.',
        payload,
        response,
      })
    }

    return options.responseSchema
      ? options.responseSchema.parse(payload)
      : (payload as TResponse)
  }

  function send(options: ApiClientRequestOptions<unknown>): Promise<Response> {
    return withRequestTimeout((signal) => sendRaw({ ...options, signal }), {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    })
  }

  async function sendRaw(
    options: ApiClientRequestOptions<unknown>,
  ): Promise<Response> {
    const url = new URL(`${baseUrl}${options.path}`)

    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value))
        }
      }
    }

    if (
      options.path === '/api/v1/workspace-changes' &&
      !url.searchParams.has('revision') &&
      initialRevision &&
      initialRevision.workspaceId === config.workspaceId &&
      initialRevision.actorUserId === config.actorUserId
    ) {
      url.searchParams.set('revision', initialRevision.value)
    }
    const headers = createRequestHeaders(config, options)
    if (config.workspaceId) headers.set('x-workspace-epoch', writeEpoch)
    if (config.workspaceId)
      headers.set('x-workspace-epochs', JSON.stringify(writeEpochs))
    const response = await fetchFn(url.href, {
      body: options.body === undefined ? null : JSON.stringify(options.body),
      headers,
      method: options.method ?? 'GET',
      ...(options.credentials ? { credentials: options.credentials } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (response.ok && options.path === '/api/v1/session') {
      rememberWorkspaceWriteEpoch(response)
      const workspaceId = response.headers.get('x-workspace-id')
      const actorUserId = response.headers.get('x-workspace-actor-id')
      const value = response.headers.get('x-workspace-revision')
      if (workspaceId && actorUserId && value)
        initialRevision ??= { workspaceId, actorUserId, value }
    }
    return response
  }

  return {
    baseUrl,
    writeEpoch,
    request,
    requestResponse,
    send,
  }
}

export async function readResponsePayload(
  response: Response,
): Promise<unknown> {
  const text = await response.text()

  if (!text) {
    return undefined
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

export function throwApiError<TError extends Error>(input: {
  createError: (message: string, options: ApiClientErrorOptions) => TError
  fallbackCode: string
  fallbackMessage: string
  payload: unknown
  response: Response
}): never {
  const parsedError = apiErrorSchema.safeParse(input.payload)

  if (parsedError.success) {
    throw input.createError(parsedError.data.error.message, {
      code: parsedError.data.error.code,
      details: parsedError.data.error.details,
      status: input.response.status,
    })
  }

  throw input.createError(input.fallbackMessage, {
    code: input.fallbackCode,
    details: input.payload,
    status: input.response.status,
  })
}

function createRequestHeaders(
  config: ApiClientConfig,
  options: ApiClientRequestOptions<unknown>,
): Headers {
  const headers = new Headers(options.headers)

  if (config.workspaceId) {
    headers.set('x-workspace-id', config.workspaceId)
    if (
      (options.writeAccess &&
        /^\/api\/v1\/(tasks|chaos-inbox|cleaning|self-care)(?:\/|$)/.test(
          options.path,
        )) ||
      options.path === '/api/v1/workspace-changes'
    ) {
      workspaceClientId ??= generateUuidV7()
      headers.set('x-workspace-client', workspaceClientId)
    }
  }

  if (config.accessToken) {
    headers.set('authorization', `Bearer ${config.accessToken}`)
  }

  const clientTimeZone = config.clientTimeZone ?? resolveClientTimeZone()

  if (clientTimeZone) {
    headers.set('x-client-timezone', clientTimeZone)
  }

  const actorHeader =
    options.actorHeader ?? (options.writeAccess ? 'write' : 'never')

  if (
    !config.accessToken &&
    config.actorUserId &&
    (actorHeader === 'always' ||
      (actorHeader === 'write' && options.writeAccess === true))
  ) {
    headers.set('x-actor-user-id', config.actorUserId)
  }

  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
  }

  return headers
}

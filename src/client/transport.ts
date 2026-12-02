import type {
  AlertIngestResult,
  IncidentCounts,
  IncidentRecord,
  IncidentStatus,
  SreClosedLoopProfile,
  SreLoopStatus,
  SreToolPolicy,
} from '../types.js'

export interface SreProfileResponse {
  readonly profile: SreClosedLoopProfile
  readonly toolPolicies: Readonly<Record<string, SreToolPolicy>>
}

export interface SreIncidentsResponse {
  readonly incidents: readonly IncidentRecord[]
  readonly counts: IncidentCounts
}

export interface SreClientTransport {
  getStatus(): Promise<SreLoopStatus>
  getProfile(): Promise<SreProfileResponse>
  listIncidents(filter?: {
    readonly status?: IncidentStatus
    readonly service?: string
  }): Promise<SreIncidentsResponse>
  ingestAlert(payload: unknown): Promise<AlertIngestResult>
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })

  let payload: (T & { readonly error?: string }) | undefined
  try {
    payload = (await response.json()) as T & { readonly error?: string }
  } catch {
    if (!response.ok) {
      throw new Error(`Request failed (${response.status})`)
    }
    throw new Error('Invalid JSON response from sre-agent-loop server')
  }

  if (!response.ok) {
    throw new Error(payload?.error || `Request failed (${response.status})`)
  }
  return payload
}

export function createHttpSreTransport(
  basePath = '/plugins/sre-agent-loop',
): SreClientTransport {
  return {
    async getStatus() {
      const payload = await requestJson<{ status?: SreLoopStatus }>(`${basePath}/status`)
      if (!payload.status) {
        throw new Error('Missing status payload from /plugins/sre-agent-loop/status')
      }
      return payload.status
    },

    async getProfile() {
      const payload = await requestJson<Partial<SreProfileResponse>>(`${basePath}/profile`)
      if (!payload.profile || !payload.toolPolicies) {
        throw new Error('Missing profile payload from /plugins/sre-agent-loop/profile')
      }
      return {
        profile: payload.profile,
        toolPolicies: payload.toolPolicies,
      }
    },

    async listIncidents(filter) {
      const params = new URLSearchParams()
      if (filter?.status) params.set('status', filter.status)
      if (filter?.service) params.set('service', filter.service)
      const query = params.toString()
      const url = query ? `${basePath}/incidents?${query}` : `${basePath}/incidents`
      return requestJson<SreIncidentsResponse>(url)
    },

    async ingestAlert(payload) {
      return requestJson<AlertIngestResult>(`${basePath}/alerts`, {
        method: 'POST',
        body: JSON.stringify(payload),
      })
    },
  }
}

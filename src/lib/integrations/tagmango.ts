import { decrypt } from '@/lib/whatsapp/encryption'

const BASE_URL = 'https://api-prod-new.tagmango.com'

type TagMangoConfig = {
  api_key_encrypted: string
  whitelabel_host: string
  timezone_offset_minutes?: number
}

type VideoCallsPayload = {
  total?: number
  data?: Array<{ date: string; calls?: TagMangoCall[] }>
}

type VideoCallsApiResponse = VideoCallsPayload | { result?: VideoCallsPayload }

type VideoCallAttendeesPayload = {
  source?: 'participants' | 'subscriptions' | string
  callStatus?: string
  total?: number
  filtered?: number
  attendanceSessionsHeld?: number
  registrations?: TagMangoRegistration[]
}

type VideoCallAttendeesApiResponse = VideoCallAttendeesPayload | { result?: VideoCallAttendeesPayload }

export type TagMangoCall = {
  _id: string
  title?: string
  fromTime: string
  toTime?: string
  status?: string
  platform?: string
  meetingUrl?: string
  mango?: { _id: string; title?: string }
  creator?: { _id?: string; name?: string; email?: string }
}

export type TagMangoRegistration = {
  name?: string
  email?: string
  country?: string
  userId?: string
  phone?: string
  registeredAt?: string
  sessionsAttended?: number
}

async function request<T>(config: TagMangoConfig, path: string, params: Record<string, string | number | undefined> = {}) {
  const url = new URL(`${BASE_URL}${path}`)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value))
  }

  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${decrypt(config.api_key_encrypted)}`,
      'x-whitelabel-host': config.whitelabel_host,
      'x-timezone-offset': String(config.timezone_offset_minutes ?? 330),
      Accept: 'application/json',
    },
    cache: 'no-store',
  })

  const text = await response.text()
  let payload: unknown = null
  try { payload = text ? JSON.parse(text) : null } catch { payload = text }

  if (!response.ok) {
    throw new Error(`TagMango API ${response.status}: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}`)
  }

  return payload as T
}

export async function listUpcomingVideoCallsResult(config: TagMangoConfig, startDate: Date, endDate: Date) {
  const payload = await request<VideoCallsApiResponse>(
    config,
    '/api/v1/external/workshops/video-calls',
    {
      limit: 100,
      page: 1,
      type: 'upcoming',
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
    },
  )

  return 'result' in payload && payload.result ? payload.result : payload
}

export async function listUpcomingVideoCalls(config: TagMangoConfig, startDate: Date, endDate: Date) {
  const payload = await listUpcomingVideoCallsResult(config, startDate, endDate)

  const body =
    'result' in payload && payload.result
      ? payload.result
      : 'data' in payload
        ? payload
        : null

  return (body?.data ?? []).flatMap((day) => day.calls ?? [])
}

export async function getVideoCallAttendees(config: TagMangoConfig, videoCallId: string, page = 1, limit = 100) {
  const payload = await request<VideoCallAttendeesApiResponse>(
    config,
    `/api/v1/external/workshops/video-calls/${encodeURIComponent(videoCallId)}/attendees`,
    { page, limit },
  )

  // Normalize both supported API envelopes to the payload shape.
  // The wrapper's result field is optional, so an `in` check alone
  // leaves a union return type that leaks into the sync caller.
  if (Object.prototype.hasOwnProperty.call(payload, 'result')) {
    return (payload as { result?: VideoCallAttendeesPayload }).result ?? {}
  }
  return payload as VideoCallAttendeesPayload
}

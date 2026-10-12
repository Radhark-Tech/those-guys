import { createCalendarClient } from 'calendar-sync'
import { createMeetingClient } from 'meeting-capture'

const baseUrl = (process.env.TG_TOOLKIT_URL ?? '').replace(/\/$/, '')

export const available = !!baseUrl

const json = async <T>(path: string, init?: RequestInit): Promise<T> => {
  if (!baseUrl) throw new Error('Toolkit não está disponível.')
  const response = await fetch(`${baseUrl}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error ?? `Toolkit respondeu ${response.status}.`)
  return payload as T
}

export const calendar = createCalendarClient(json, '/calendar')
export const meetings = createMeetingClient({ baseUrl, basePath: '/meetings' })

/** The build carries the same Desktop OAuth client that the old Calendar adapter used. */
export async function configureCalendar() {
  const id = import.meta.env.MAIN_VITE_GOOGLE_CLIENT_ID as string | undefined
  const secret = import.meta.env.MAIN_VITE_GOOGLE_CLIENT_SECRET as string | undefined
  if (id && secret) await calendar.setCredentials(id, secret)
}

/** One-time bridge for accounts written by the pre-Toolkit Calendar adapter. */
export const importCalendarAccount = (email: string, token: string, on?: Record<string, boolean>) =>
  json<void>('/calendar/import', { method: 'POST', body: JSON.stringify({ email, token, on: on ?? {} }) })

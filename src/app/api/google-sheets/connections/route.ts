import { NextResponse } from 'next/server'
import crypto from 'crypto'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { encrypt, decrypt } from '@/lib/whatsapp/encryption'
import { syncSheetRows } from '@/lib/integrations/google-sheets-sync'

export const runtime = 'nodejs'

function trustedGoogleUrl(value: string): URL | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
    if (url.hostname !== 'script.google.com') return null
    if (!/^\/macros\/s\/[^/]+\/exec$/.test(url.pathname)) return null
    return url
  } catch {
    return null
  }
}

async function fetchScriptMetadata(scriptUrl: string): Promise<Record<string, unknown>> {
  const parsedUrl = trustedGoogleUrl(scriptUrl)
  if (!parsedUrl) throw new Error('Use the deployed Google Apps Script Web App URL ending in /exec.')
  let currentUrl: URL = parsedUrl
  for (let attempt = 0; attempt < 5; attempt++) {
    const response: Response = await fetch(currentUrl.href, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
      headers: { Accept: 'application/json' },
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const redirectLocation: string | null = response.headers.get('location')
      if (!redirectLocation) throw new Error('Google returned an invalid deployment redirect.')
      const nextUrl: URL = new URL(redirectLocation, currentUrl.href)
      if (nextUrl.protocol !== 'https:' || nextUrl.username || nextUrl.password ||
        !['script.google.com', 'script.googleusercontent.com'].includes(nextUrl.hostname)) {
        throw new Error('Google Apps Script redirected to an untrusted host.')
      }
      currentUrl = nextUrl
      continue
    }
    if (!response.ok) throw new Error('Could not read your Apps Script deployment. Check that it is deployed as a Web App.')
    const contentType = response.headers.get('content-type') || ''
    if (!contentType.includes('json')) throw new Error('The Apps Script did not return JSON. Deploy the supplied SutraAPI script and try again.')
    const data = await response.json() as Record<string, unknown>
    if (data.ok !== true || data.service !== 'SutraAPI Sheets Connector') {
      throw new Error('This URL is not a SutraAPI Google Sheets connector deployment.')
    }
    if (data.version !== 2) {
      throw new Error('This Apps Script deployment is out of date. Replace it with the latest connector file and deploy a new version.')
    }
    const headers = Array.isArray(data.headers) ? data.headers.map((header) => String(header).trim().toLowerCase()) : []
    if (!headers.includes('phone')) {
      throw new Error('Add a column named "phone" in the first row of the spreadsheet, then try again.')
    }
    return data
  }
  throw new Error('Google Apps Script redirected too many times.')
}

export async function GET() {
  try {
    const { accountId } = await requireRole('admin')
    const db = supabaseAdmin()
    const { data, error } = await db.from('google_sheet_connections')
      .select('id,name,script_url,spreadsheet_metadata,enabled,last_sync_at,last_sync_status,last_sync_error,created_at')
      .eq('account_id', accountId).order('created_at', { ascending: false })
    if (error) throw error
    return NextResponse.json({ connections: data ?? [] })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    const body = await request.json()
    const scriptUrl = String(body.script_url ?? '').trim()
    const name = String(body.name ?? 'Google Sheets').trim().slice(0, 80) || 'Google Sheets'
    if (!trustedGoogleUrl(scriptUrl)) {
      return NextResponse.json({ error: 'Enter a valid Google Apps Script Web App URL ending in /exec.' }, { status: 400 })
    }

    // Verify the endpoint and discover the spreadsheet/tab/header information before saving.
    const metadata = await fetchScriptMetadata(scriptUrl)
    const db = supabaseAdmin()
    const { data: existing, error: existingError } = await db.from('google_sheet_connections')
      .select('id').eq('account_id', accountId).eq('script_url', scriptUrl).maybeSingle()
    if (existingError) throw existingError
    if (existing) {
      return NextResponse.json({ error: 'This spreadsheet is already connected. Remove the existing connection first to create a new one.' }, { status: 409 })
    }
    const secret = crypto.randomBytes(32).toString('hex')
    const { data, error } = await db.from('google_sheet_connections').insert({
      account_id: accountId,
      created_by: userId,
      name,
      script_url: scriptUrl,
      spreadsheet_metadata: metadata,
      secret_encrypted: encrypt(secret),
      enabled: true,
      updated_at: new Date().toISOString(),
      last_sync_status: 'setup_pending',
      last_sync_error: null,
    })
      .select('id,name,script_url,spreadsheet_metadata,enabled')
      .single()
    if (error) throw error
    return NextResponse.json({
      connection: data,
      secret,
      message: 'Copy the connection ID and secret into your Apps Script, then save and redeploy.',
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.startsWith('Use the deployed') || message.startsWith('Google ') ||
      message.startsWith('Could not read') || message.startsWith('The Apps Script') ||
      message.startsWith('This URL') || message.startsWith('This Apps Script') || message.startsWith('Add a column') || message.startsWith('Google Apps Script')) {
      return NextResponse.json({ error: message }, { status: 400 })
    }
    return toErrorResponse(error)
  }
}

export async function DELETE(request: Request) {
  try {
    const { accountId } = await requireRole('admin')
    const { id } = await request.json()
    if (!id) return NextResponse.json({ error: 'Connection id is required.' }, { status: 400 })
    const db = supabaseAdmin()
    const { error } = await db.from('google_sheet_connections').delete().eq('id', id).eq('account_id', accountId)
    if (error) throw error
    return NextResponse.json({ ok: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function PATCH(request: Request) {
  try {
    const { accountId } = await requireRole('admin')
    const { id, enabled } = await request.json()
    if (!id) return NextResponse.json({ error: 'Connection id is required.' }, { status: 400 })
    const db = supabaseAdmin()
    const { error } = await db.from('google_sheet_connections').update({ enabled: enabled === true })
      .eq('id', id).eq('account_id', accountId)
    if (error) throw error
    return NextResponse.json({ ok: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}

// Google Apps Script calls this route using its connection-specific secret.
export async function PUT(request: Request) {
  let runId: string | null = null
  try {
    const body = await request.json()
    const connectionId = String(body.connection_id ?? '')
    const secret = request.headers.get('x-sutra-sheet-secret') ?? ''
    if (!connectionId || !secret) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const db = supabaseAdmin()
    const { data: connection, error: connectionError } = await db
      .from('google_sheet_connections')
      .select('id,account_id,created_by,secret_encrypted,enabled')
      .eq('id', connectionId).eq('enabled', true).maybeSingle()
    if (connectionError || !connection || !connection.created_by) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const expected = decrypt(connection.secret_encrypted)
    const supplied = Buffer.from(secret)
    const stored = Buffer.from(expected)
    if (supplied.length !== stored.length || !crypto.timingSafeEqual(supplied, stored)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const rows = Array.isArray(body.rows) ? body.rows.slice(0, 500) : []
    const { data: run, error: runError } = await db.from('google_sheet_sync_runs').insert({
      account_id: connection.account_id,
      connection_id: connection.id,
      direction: 'sheets_to_crm',
      status: 'running',
      rows_read: rows.length,
    }).select('id').single()
    if (runError) throw runError
    runId = run.id

    const result = await syncSheetRows(db, {
      accountId: connection.account_id,
      userId: connection.created_by,
      connectionId: connection.id,
      rows,
    })
    const status = result.errorCount || result.conflictCount
      ? (result.rowsWritten ? 'partial' : 'failed')
      : 'success'
    const errors = result.results
      .filter((item) => item.error)
      .slice(0, 10)
      .map((item) => item.error)
      .join('; ')
    await db.from('google_sheet_sync_runs').update({
      status,
      rows_written: result.rowsWritten,
      error: errors.slice(0, 2000) || null,
      finished_at: new Date().toISOString(),
    }).eq('id', runId)
    await db.from('google_sheet_connections').update({
      last_sync_at: new Date().toISOString(),
      last_sync_status: status,
      last_sync_error: errors.slice(0, 1000) || (result.conflictCount ? result.conflictCount + ' row conflict(s) need attention.' : null),
    }).eq('id', connection.id)

    return NextResponse.json({
      ok: result.errorCount === 0 && result.conflictCount === 0,
      rows_read: rows.length,
      rows_written: result.rowsWritten,
      conflicts: result.conflictCount,
      errors: result.errorCount,
      results: result.results,
    })
  } catch (error) {
    console.error('[google-sheets] inbound sync failed', error)
    if (runId) {
      await supabaseAdmin().from('google_sheet_sync_runs').update({
        status: 'failed',
        error: 'Sync request failed.',
        finished_at: new Date().toISOString(),
      }).eq('id', runId)
    }
    return NextResponse.json({ error: 'Sync failed. Check the connection and try again.' }, { status: 500 })
  }
}

import { NextResponse } from 'next/server'
import crypto from 'crypto'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { encrypt, decrypt } from '@/lib/whatsapp/encryption'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'

export const runtime = 'nodejs'

function validScriptUrl(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && (url.hostname === 'script.google.com' || url.hostname === 'script.googleusercontent.com') && url.pathname.includes('/macros/s/')
  } catch { return false }
}

export async function GET() {
  try {
    const { accountId } = await requireRole('admin')
    const db = supabaseAdmin()
    const { data, error } = await db.from('google_sheet_connections')
      .select('id,name,script_url,enabled,last_sync_at,last_sync_status,last_sync_error,created_at')
      .eq('account_id', accountId).order('created_at', { ascending: false })
    if (error) throw error
    return NextResponse.json({ connections: data ?? [] })
  } catch (error) { return toErrorResponse(error) }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    const body = await request.json()
    const scriptUrl = String(body.script_url ?? '').trim()
    const name = String(body.name ?? 'Google Sheets').trim().slice(0, 80) || 'Google Sheets'
    if (!validScriptUrl(scriptUrl)) return NextResponse.json({ error: 'Enter a valid Google Apps Script Web App URL.' }, { status: 400 })
    const secret = crypto.randomBytes(32).toString('hex')
    const db = supabaseAdmin()
    const { data, error } = await db.from('google_sheet_connections').upsert({
      account_id: accountId, created_by: userId, name, script_url: scriptUrl,
      secret_encrypted: encrypt(secret), enabled: true, updated_at: new Date().toISOString()
    }, { onConflict: 'account_id,script_url' }).select('id,name,script_url,enabled').single()
    if (error) throw error
    return NextResponse.json({ connection: data, secret, message: 'Copy this secret into the Apps Script settings. It is shown only once.' })
  } catch (error) { return toErrorResponse(error) }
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
  } catch (error) { return toErrorResponse(error) }
}

export async function PATCH(request: Request) {
  try {
    const { accountId } = await requireRole('admin')
    const { id, enabled } = await request.json()
    const db = supabaseAdmin()
    const { error } = await db.from('google_sheet_connections').update({ enabled: enabled === true })
      .eq('id', id).eq('account_id', accountId)
    if (error) throw error
    return NextResponse.json({ ok: true })
  } catch (error) { return toErrorResponse(error) }
}

// Apps Script calls this endpoint with a connection secret. The secret is never returned by GET.
export async function PUT(request: Request) {
  try {
    const body = await request.json()
    const connectionId = String(body.connection_id ?? '')
    const secret = request.headers.get('x-sutra-sheet-secret') ?? ''
    if (!connectionId || !secret) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const db = supabaseAdmin()
    const { data: connection, error } = await db.from('google_sheet_connections').select('*').eq('id', connectionId).eq('enabled', true).maybeSingle()
    if (error || !connection) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const expected = decrypt(connection.secret_encrypted)
    if (secret.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(expected))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const rows = Array.isArray(body.rows) ? body.rows.slice(0, 500) : []
    const run = await db.from('google_sheet_sync_runs').insert({ account_id: connection.account_id, connection_id: connection.id, direction: 'sheets_to_crm', status: 'running', rows_read: rows.length }).select('id').single()
    if (run.error) throw run.error
    let written = 0
    const failures: string[] = []
    for (const row of rows) {
      const phone = String(row.phone ?? row.Phone ?? '').trim()
      const normalized = normalizePhone(phone)
      if (!normalized || normalized.length < 7 || normalized.length > 15) { failures.push('A row has a missing or invalid phone number.'); continue }
      const { data: existing } = await db.from('contacts').select('id').eq('account_id', connection.account_id).eq('phone_normalized', normalized).maybeSingle()
      const contactPayload = {
        account_id: connection.account_id, user_id: connection.created_by,
        phone, name: String(row.name ?? row.Name ?? '').trim() || null,
        email: String(row.email ?? row.Email ?? '').trim() || null,
        company: String(row.company ?? row.Company ?? '').trim() || null,
        updated_at: new Date().toISOString()
      }
      let contactId = existing?.id
      if (contactId) {
        const { error: updateError } = await db.from('contacts').update(contactPayload).eq('id', contactId)
        if (updateError) { failures.push(updateError.message); continue }
      } else {
        const { data: created, error: insertError } = await db.from('contacts').insert(contactPayload).select('id').single()
        if (insertError) { failures.push(insertError.message); continue }
        contactId = created.id
      }
      await db.from('google_sheet_connection_contacts').upsert({
        account_id: connection.account_id, connection_id: connection.id, contact_id: contactId
      }, { onConflict: 'connection_id,contact_id', ignoreDuplicates: true })
      const known = new Set(['phone','Phone','name','Name','email','Email','company','Company','_sutra_row_id','_sutra_updated_at'])
      for (const [key, rawValue] of Object.entries(row)) {
        if (known.has(key) || rawValue == null || String(key).startsWith('_sutra_')) continue
        const fieldName = key.trim().slice(0, 80)
        if (!fieldName) continue
        let { data: field } = await db.from('custom_fields').select('id').eq('account_id', connection.account_id).ilike('field_name', fieldName).maybeSingle()
        if (!field) {
          const { data: createdField } = await db.from('custom_fields').insert({ account_id: connection.account_id, user_id: connection.created_by, field_name: fieldName, field_type: 'text' }).select('id').single()
          field = createdField
        }
        if (field) await db.from('contact_custom_values').upsert({ contact_id: contactId, custom_field_id: field.id, value: String(rawValue) }, { onConflict: 'contact_id,custom_field_id' })
      }
      written++
    }
    const status = failures.length ? (written ? 'partial' : 'failed') : 'success'
    await db.from('google_sheet_sync_runs').update({ status, rows_written: written, error: failures.slice(0, 10).join('; ').slice(0, 2000) || null, finished_at: new Date().toISOString() }).eq('id', run.data.id)
    await db.from('google_sheet_connections').update({ last_sync_at: new Date().toISOString(), last_sync_status: status, last_sync_error: failures.slice(0, 3).join('; ').slice(0, 1000) || null }).eq('id', connection.id)
    return NextResponse.json({ ok: failures.length === 0, rows_read: rows.length, rows_written: written, errors: failures.slice(0, 10) })
  } catch (error) {
    console.error('[google-sheets] inbound sync failed', error)
    return NextResponse.json({ error: 'Sync failed. Check the connection and try again.' }, { status: 500 })
  }
}

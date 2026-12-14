import { NextResponse } from 'next/server'
import crypto from 'crypto'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { decrypt } from '@/lib/whatsapp/encryption'

export const runtime = 'nodejs'

export async function GET(request: Request) {
  const url = new URL(request.url)
  const connectionId = url.searchParams.get('connection_id') ?? ''
  const secret = request.headers.get('x-sutra-sheet-secret') ?? ''
  if (!connectionId || !secret) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const db = supabaseAdmin()
  const { data: connection } = await db.from('google_sheet_connections').select('*').eq('id', connectionId).eq('enabled', true).maybeSingle()
  if (!connection) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const expected = decrypt(connection.secret_encrypted)
  if (secret.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(expected))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const page = Math.max(0, Number(url.searchParams.get('page') ?? 0))
  const from = page * 500
  const { data: links, error: linkError } = await db.from('google_sheet_connection_contacts')
    .select('contact_id').eq('connection_id', connection.id).eq('account_id', connection.account_id)
    .order('created_at', { ascending: true }).range(from, from + 499)
  if (linkError) return NextResponse.json({ error: 'Could not load spreadsheet contacts.' }, { status: 500 })
  const contactIds = (links ?? []).map((link) => link.contact_id)
  const { data: contacts, error } = contactIds.length
    ? await db.from('contacts').select('id,name,phone,email,company,updated_at').eq('account_id', connection.account_id).in('id', contactIds)
    : { data: [], error: null }
  if (error) return NextResponse.json({ error: 'Could not export contacts.' }, { status: 500 })
  const ids = (contacts ?? []).map((c) => c.id)
  const { data: values } = ids.length ? await db.from('contact_custom_values')
    .select('contact_id,value,custom_fields(field_name)').in('contact_id', ids) : { data: [] as never[] }
  const customByContact = new Map<string, Record<string,string>>()
  for (const value of values ?? []) {
    const field = Array.isArray(value.custom_fields) ? value.custom_fields[0] : value.custom_fields
    if (!field?.field_name) continue
    const map = customByContact.get(value.contact_id) ?? {}
    map[field.field_name] = value.value ?? ''
    customByContact.set(value.contact_id, map)
  }
  const rows = (contacts ?? []).map((contact) => ({
    ...contact, ...customByContact.get(contact.id), _sutra_row_id: contact.id
  }))
  return NextResponse.json({ rows, page, has_more: (links ?? []).length === 500 })
}

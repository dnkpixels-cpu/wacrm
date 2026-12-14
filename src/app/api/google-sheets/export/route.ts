import { NextResponse } from 'next/server'
import crypto from 'crypto'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { decrypt } from '@/lib/whatsapp/encryption'

export const runtime = 'nodejs'

export async function GET(request: Request) {
  try {
    const url = new URL(request.url)
    const connectionId = url.searchParams.get('connection_id') ?? ''
    const secret = request.headers.get('x-sutra-sheet-secret') ?? ''
    const since = url.searchParams.get('since')
    if (!connectionId || !secret) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const db = supabaseAdmin()
    const { data: connection, error: connectionError } = await db
      .from('google_sheet_connections')
      .select('id,account_id,secret_encrypted,enabled')
      .eq('id', connectionId).eq('enabled', true).maybeSingle()
    if (connectionError || !connection) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const expected = decrypt(connection.secret_encrypted)
    const supplied = Buffer.from(secret)
    const stored = Buffer.from(expected)
    if (supplied.length !== stored.length || !crypto.timingSafeEqual(supplied, stored)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const pageValue = Number(url.searchParams.get('page') ?? 0)
    const page = Number.isSafeInteger(pageValue) && pageValue >= 0 ? pageValue : 0
    const from = page * 500
    let linksQuery = db.from('google_sheet_connection_contacts')
      .select('contact_id,contact_updated_at')
      .eq('connection_id', connection.id)
      .eq('account_id', connection.account_id)
      .order('contact_updated_at', { ascending: true })
      .range(from, from + 499)
    if (since) {
      const parsedSince = new Date(since)
      if (Number.isNaN(parsedSince.getTime())) {
        return NextResponse.json({ error: 'Invalid sync cursor.' }, { status: 400 })
      }
      linksQuery = linksQuery.gt('contact_updated_at', parsedSince.toISOString())
    }

    const { data: links, error: linkError } = await linksQuery
    if (linkError) return NextResponse.json({ error: 'Could not load changed spreadsheet contacts.' }, { status: 500 })
    const contactIds = (links ?? []).map((link) => link.contact_id)
    const { data: contacts, error: contactsError } = contactIds.length
      ? await db.from('contacts')
          .select('id,name,phone,email,company,updated_at')
          .eq('account_id', connection.account_id)
          .in('id', contactIds)
      : { data: [], error: null }
    if (contactsError) return NextResponse.json({ error: 'Could not load contact details.' }, { status: 500 })

    const ids = (contacts ?? []).map((contact) => contact.id)
    const { data: customFields, error: fieldsError } = await db.from('custom_fields')
      .select('id,field_name')
      .eq('account_id', connection.account_id)
    if (fieldsError) return NextResponse.json({ error: 'Could not load custom field definitions.' }, { status: 500 })
    const fieldNames = new Map((customFields ?? []).map((field) => [field.id, field.field_name]))
    const { data: values, error: valuesError } = ids.length
      ? await db.from('contact_custom_values').select('contact_id,custom_field_id,value').in('contact_id', ids)
      : { data: [], error: null }
    if (valuesError) return NextResponse.json({ error: 'Could not load contact custom values.' }, { status: 500 })

    const customByContact = new Map<string, Record<string, string>>()
    for (const value of values ?? []) {
      const fieldName = fieldNames.get(value.custom_field_id)
      if (!fieldName) continue
      const row = customByContact.get(value.contact_id) ?? {}
      row[fieldName] = value.value ?? ''
      customByContact.set(value.contact_id, row)
    }

    const contactsById = new Map((contacts ?? []).map((contact) => [contact.id, contact]))
    const rows = (links ?? []).flatMap((link) => {
      const contact = contactsById.get(link.contact_id)
      if (!contact) return []
      const contactCustomValues = customByContact.get(contact.id) ?? {}
      const completeCustomSnapshot = Object.fromEntries(
        (customFields ?? []).map((field) => [field.field_name, contactCustomValues[field.field_name] ?? '']),
      )
      const snapshot = {
        name: contact.name ?? '',
        phone: contact.phone ?? '',
        email: contact.email ?? '',
        company: contact.company ?? '',
        ...completeCustomSnapshot,
      }
      return [{
        ...snapshot,
        _sutra_row_id: contact.id,
        _sutra_sync_state: JSON.stringify(snapshot),
        _sutra_updated_at: contact.updated_at,
      }]
    })

    return NextResponse.json({
      rows,
      page,
      has_more: (links ?? []).length === 500,
      exported_at: new Date().toISOString(),
    })
  } catch (error) {
    console.error('[google-sheets] export failed', error)
    return NextResponse.json({ error: 'Could not export contacts.' }, { status: 500 })
  }
}

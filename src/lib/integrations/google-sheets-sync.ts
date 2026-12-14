import type { SupabaseClient } from '@supabase/supabase-js'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'

type JsonRecord = Record<string, string>
type IncomingRow = Record<string, unknown>
type Field = { id: string; field_name: string }

export type SheetSyncResult = {
  row_index: number
  status: 'synced' | 'conflict' | 'error' | 'skipped'
  contact_id?: string
  merged?: JsonRecord
  sync_state?: string
  conflicts?: string[]
  error?: string
}

const SYSTEM_FIELDS = new Set(['name', 'phone', 'email', 'company'])
const TECH_FIELDS = new Set(['_sutra_row_id', '_sutra_sync_state', '_sutra_sync_status'])

function keyOf(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/\s+/g, ' ')
}

function asText(value: unknown): string {
  return value == null ? '' : String(value).trim()
}

function sameValue(left: unknown, right: unknown): boolean {
  return asText(left) === asText(right)
}

function parseState(value: unknown): JsonRecord | null {
  if (typeof value !== 'string' || !value || value.length > 50000) return null
  try {
    const parsed: unknown = JSON.parse(value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const result: JsonRecord = {}
    for (const [key, item] of Object.entries(parsed)) {
      if (typeof item === 'string' || item == null) result[key] = asText(item)
    }
    return result
  } catch {
    return null
  }
}

export function compareSheetAndCrm(
  base: JsonRecord,
  current: JsonRecord,
  incoming: JsonRecord,
): { changedKeys: string[]; conflicts: string[] } {
  const changedKeys: string[] = []
  const conflicts: string[] = []
  for (const [key, sheetValue] of Object.entries(incoming)) {
    const baseValue = base[key] ?? ''
    const crmValue = current[key] ?? ''
    const sheetChanged = !sameValue(sheetValue, baseValue)
    const crmChanged = !sameValue(crmValue, baseValue)
    if (sheetChanged && crmChanged && !sameValue(sheetValue, crmValue)) {
      conflicts.push(key)
    } else if (sheetChanged) {
      changedKeys.push(key)
    }
  }
  return { changedKeys, conflicts }
}

async function readSnapshot(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  fields: Field[],
): Promise<JsonRecord> {
  const { data: contact, error: contactError } = await db
    .from('contacts')
    .select('id,name,phone,email,company')
    .eq('id', contactId)
    .eq('account_id', accountId)
    .maybeSingle()
  if (contactError || !contact) throw new Error('Contact could not be loaded.')

  const snapshot: JsonRecord = {
    name: asText(contact.name),
    phone: asText(contact.phone),
    email: asText(contact.email),
    company: asText(contact.company),
  }
  const { data: values, error: valuesError } = await db
    .from('contact_custom_values')
    .select('custom_field_id,value')
    .eq('contact_id', contactId)
  if (valuesError) throw new Error('Contact custom fields could not be loaded.')

  const names = new Map(fields.map((field) => [field.id, field.field_name]))
  for (const value of values ?? []) {
    const fieldName = names.get(value.custom_field_id)
    if (fieldName) snapshot[fieldName] = asText(value.value)
  }
  return snapshot
}

async function ensureCustomField(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  name: string,
  fieldsByName: Map<string, Field>,
): Promise<Field> {
  const key = keyOf(name)
  const existing = fieldsByName.get(key)
  if (existing) return existing

  const { data, error } = await db
    .from('custom_fields')
    .select('id,field_name')
    .eq('account_id', accountId)
    .ilike('field_name', name)
    .limit(1)
    .maybeSingle()
  if (error) throw new Error('Could not check the custom field list.')
  if (data) {
    const field = { id: data.id, field_name: data.field_name }
    fieldsByName.set(key, field)
    return field
  }

  const { data: created, error: createError } = await db
    .from('custom_fields')
    .insert({
      account_id: accountId,
      user_id: userId,
      field_name: name.slice(0, 80),
      field_type: 'text',
    })
    .select('id,field_name')
    .single()
  if (createError || !created) throw new Error('Could not create the shared custom field.')
  const field = { id: created.id, field_name: created.field_name }
  fieldsByName.set(key, field)
  return field
}

function readIncomingValues(row: IncomingRow, fieldsByName: Map<string, Field>): JsonRecord {
  const values: JsonRecord = {}
  for (const [rawKey, rawValue] of Object.entries(row)) {
    const key = keyOf(rawKey)
    if (TECH_FIELDS.has(key) || rawKey.startsWith('_sutra_')) continue
    if (SYSTEM_FIELDS.has(key)) {
      values[key] = asText(rawValue)
      continue
    }
    const field = fieldsByName.get(key)
    if (field) values[field.field_name] = asText(rawValue)
  }
  return values
}

async function findContact(
  db: SupabaseClient,
  accountId: string,
  row: IncomingRow,
): Promise<{ contact: { id: string; name?: string | null; phone: string; email?: string | null; company?: string | null } | null; isNew: boolean }> {
  const suppliedId = asText(row._sutra_row_id)
  if (suppliedId) {
    const { data, error } = await db.from('contacts')
      .select('id,name,phone,email,company')
      .eq('id', suppliedId).eq('account_id', accountId).maybeSingle()
    if (error) throw new Error('Could not look up the linked contact.')
    if (data) return { contact: data, isNew: false }
  }

  const phoneEntry = Object.entries(row).find(([key]) => keyOf(key) === 'phone')
  const phone = asText(phoneEntry?.[1])
  const normalized = normalizePhone(phone)
  if (!normalized || !/^[1-9]\d{6,14}$/.test(normalized)) {
    return { contact: null, isNew: false }
  }
  const { data, error } = await db.from('contacts')
    .select('id,name,phone,email,company')
    .eq('account_id', accountId)
    .eq('phone_normalized', normalized)
    .maybeSingle()
  if (error) throw new Error('Could not match the contact by phone number.')
  return { contact: data, isNew: !data }
}

async function applyValues(
  db: SupabaseClient,
  contactId: string,
  values: JsonRecord,
  changedKeys: string[],
  fieldsByName: Map<string, Field>,
  isNew: boolean,
): Promise<void> {
  const contactUpdate: Record<string, unknown> = {}
  const customUpdates: Array<{ custom_field_id: string; value: string }> = []

  for (const key of changedKeys) {
    const value = values[key] ?? ''
    if (SYSTEM_FIELDS.has(key)) {
      if (key === 'phone') {
        const normalized = normalizePhone(value)
        if (!/^[1-9]\d{6,14}$/.test(normalized)) {
          throw new Error('Phone number must include a valid country code and 7–15 digits.')
        }
        contactUpdate.phone = value
      } else {
        contactUpdate[key] = value || null
      }
    } else {
      const field = fieldsByName.get(keyOf(key))
      if (field) customUpdates.push({ custom_field_id: field.id, value })
    }
  }

  if (Object.keys(contactUpdate).length) {
    const { error } = await db.from('contacts').update(contactUpdate).eq('id', contactId)
    if (error) {
      if (String(error.code) === '23505') throw new Error('This phone number already belongs to another contact.')
      throw new Error('Could not update the contact details.')
    }
  }

  for (const update of customUpdates) {
    const { error } = await db.from('contact_custom_values').upsert({
      contact_id: contactId,
      custom_field_id: update.custom_field_id,
      value: update.value,
    }, { onConflict: 'contact_id,custom_field_id' })
    if (error) throw new Error('Could not update a contact custom field.')
  }

  // New contacts are inserted separately before custom fields are attached.
  void isNew
}

export async function syncSheetRows(
  db: SupabaseClient,
  input: {
    accountId: string
    userId: string
    connectionId: string
    rows: IncomingRow[]
  },
): Promise<{ results: SheetSyncResult[]; rowsWritten: number; conflictCount: number; errorCount: number }> {
  const { accountId, userId, connectionId, rows } = input
  const { data: existingFields, error: fieldsError } = await db
    .from('custom_fields')
    .select('id,field_name')
    .eq('account_id', accountId)
    .order('field_name')
  if (fieldsError) throw new Error('Could not load shared custom fields.')

  const fieldsByName = new Map<string, Field>()
  for (const field of existingFields ?? []) {
    const key = keyOf(field.field_name)
    if (!fieldsByName.has(key)) fieldsByName.set(key, field)
  }

  // Discover new headers once, before processing records.
  for (const row of rows) {
    for (const rawKey of Object.keys(row)) {
      const key = keyOf(rawKey)
      if (!key || SYSTEM_FIELDS.has(key) || TECH_FIELDS.has(key) || rawKey.startsWith('_sutra_')) continue
      await ensureCustomField(db, accountId, userId, rawKey.trim(), fieldsByName)
    }
  }

  const results: SheetSyncResult[] = []
  let rowsWritten = 0
  let conflictCount = 0
  let errorCount = 0

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]
    try {
      const incoming = readIncomingValues(row, fieldsByName)
      const { contact, isNew } = await findContact(db, accountId, row)
      let contactId = contact?.id ?? ''

      if (!contact) {
        const phone = asText(incoming.phone)
        const normalized = normalizePhone(phone)
        if (!/^[1-9]\d{6,14}$/.test(normalized)) {
          results.push({ row_index: rowIndex, status: 'skipped', error: 'Add a valid phone number with country code.' })
          continue
        }
        const { data: created, error } = await db.from('contacts').insert({
          account_id: accountId,
          user_id: userId,
          phone,
          name: incoming.name || null,
          email: incoming.email || null,
          company: incoming.company || null,
        }).select('id').single()
        if (error || !created) {
          results.push({ row_index: rowIndex, status: 'error', error: String(error?.code) === '23505' ? 'This phone number already exists. Sync again to match it.' : 'Could not create this contact.' })
          errorCount++
          continue
        }
        contactId = created.id
        const customKeys = Object.keys(incoming).filter((key) => !SYSTEM_FIELDS.has(key))
        if (customKeys.length) await applyValues(db, contactId, incoming, customKeys, fieldsByName, true)
      } else {
        const current = await readSnapshot(db, accountId, contact.id, Array.from(fieldsByName.values()))
        const base = parseState(row._sutra_sync_state)

        if (!base) {
          // First connection to an existing CRM contact: only non-empty sheet values
          // are imported; empty cells must not erase data already held by the CRM.
          const initialKeys = Object.keys(incoming).filter((key) => incoming[key] !== '')
          if (initialKeys.length) await applyValues(db, contact.id, incoming, initialKeys, fieldsByName, false)
        } else {
          const { conflicts, changedKeys } = compareSheetAndCrm(base, current, incoming)
          if (conflicts.length) {
            results.push({
              row_index: rowIndex,
              status: 'conflict',
              contact_id: contact.id,
              conflicts,
              error: 'This row was edited in both places. Match the values in the sheet and CRM to resolve it.',
            })
            conflictCount++
            continue
          }
          if (changedKeys.length) await applyValues(db, contact.id, incoming, changedKeys, fieldsByName, false)
        }
      }

      const { error: linkError } = await db.from('google_sheet_connection_contacts').upsert({
        account_id: accountId,
        connection_id: connectionId,
        contact_id: contactId,
      }, { onConflict: 'connection_id,contact_id', ignoreDuplicates: true })
      if (linkError) throw new Error('Could not link this contact to the spreadsheet.')

      const merged = await readSnapshot(db, accountId, contactId, Array.from(fieldsByName.values()))
      results.push({
        row_index: rowIndex,
        status: 'synced',
        contact_id: contactId,
        merged,
        sync_state: JSON.stringify(merged),
      })
      rowsWritten++
    } catch (error) {
      errorCount++
      results.push({
        row_index: rowIndex,
        status: 'error',
        error: error instanceof Error ? error.message : 'Could not sync this row.',
      })
    }
  }

  return { results, rowsWritten, conflictCount, errorCount }
}

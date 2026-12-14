import type { SupabaseClient } from '@supabase/supabase-js'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'

type JsonRecord = Record<string, string>
type IncomingRow = Record<string, unknown>
type Field = { id: string; field_name: string }
type Contact = {
  id: string
  user_id: string
  name?: string | null
  phone: string
  phone_normalized: string
  email?: string | null
  company?: string | null
}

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
  return value.trim().toLowerCase().replace(/\s+/g, ' ')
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

function buildSnapshot(contact: Contact, fields: Field[]): JsonRecord {
  const snapshot: JsonRecord = {
    name: asText(contact.name),
    phone: asText(contact.phone),
    email: asText(contact.email),
    company: asText(contact.company),
  }
  // Keep empty custom fields in the baseline too. This makes clearing a CRM
  // custom value propagate to the sheet instead of leaving a stale sheet value.
  for (const field of fields) snapshot[field.field_name] = ''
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

function getRowPhone(row: IncomingRow): string {
  const entry = Object.entries(row).find(([key]) => keyOf(key) === 'phone')
  return asText(entry?.[1])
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
  const results: SheetSyncResult[] = rows.map((_, row_index) => ({ row_index, status: 'skipped' }))
  let rowsWritten = 0
  let conflictCount = 0
  let errorCount = 0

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

  // Discover each new header once per batch, not once per contact.
  for (const row of rows) {
    for (const rawKey of Object.keys(row)) {
      const key = keyOf(rawKey)
      if (!key || SYSTEM_FIELDS.has(key) || TECH_FIELDS.has(key) || rawKey.startsWith('_sutra_')) continue
      await ensureCustomField(db, accountId, userId, rawKey.trim(), fieldsByName)
    }
  }

  const fieldList = Array.from(fieldsByName.values())
  const incomingByRow = new Map<number, JsonRecord>()
  const rowIdSet = new Set<string>()
  const phoneSet = new Set<string>()
  const normalizedPhonesByRow = new Map<number, string>()

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const incoming = readIncomingValues(rows[rowIndex], fieldsByName)
    incomingByRow.set(rowIndex, incoming)
    const rowId = asText(rows[rowIndex]._sutra_row_id)
    if (rowId) rowIdSet.add(rowId)
    const normalized = normalizePhone(getRowPhone(rows[rowIndex]))
    if (normalized && /^[1-9]\d{6,14}$/.test(normalized)) {
      phoneSet.add(normalized)
      normalizedPhonesByRow.set(rowIndex, normalized)
    }
  }

  const selectColumns = 'id,user_id,name,phone,phone_normalized,email,company'
  const contactsById = new Map<string, Contact>()
  const contactsByPhone = new Map<string, Contact>()

  if (rowIdSet.size) {
    const { data, error } = await db.from('contacts')
      .select(selectColumns)
      .eq('account_id', accountId)
      .in('id', Array.from(rowIdSet))
    if (error) throw new Error('Could not look up linked contacts.')
    for (const contact of data ?? []) contactsById.set(contact.id, contact as Contact)
  }
  if (phoneSet.size) {
    const { data, error } = await db.from('contacts')
      .select(selectColumns)
      .eq('account_id', accountId)
      .in('phone_normalized', Array.from(phoneSet))
    if (error) throw new Error('Could not match contacts by phone number.')
    for (const contact of data ?? []) contactsByPhone.set(contact.phone_normalized, contact as Contact)
  }

  const rowContacts = new Map<number, Contact>()
  const allContactIds = new Set<string>()
  const duplicatePhones = new Set<string>()
  const rowIdCounts = new Map<string, number>()
  for (const row of rows) { const id = asText(row._sutra_row_id); if (id) rowIdCounts.set(id, (rowIdCounts.get(id) ?? 0) + 1) }
  const phoneCounts = new Map<string, number>()
  for (const phone of normalizedPhonesByRow.values()) phoneCounts.set(phone, (phoneCounts.get(phone) ?? 0) + 1)

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const rowId = asText(rows[rowIndex]._sutra_row_id)
    const normalized = normalizedPhonesByRow.get(rowIndex) ?? ''
    if (normalized && (phoneCounts.get(normalized) ?? 0) > 1) duplicatePhones.add(normalized)
    const contact = (rowId ? contactsById.get(rowId) : undefined) ??
      (normalized ? contactsByPhone.get(normalized) : undefined)
    if (contact) {
      rowContacts.set(rowIndex, contact)
      allContactIds.add(contact.id)
    }
  }

  const customValuesByContact = new Map<string, Map<string, string>>()
  if (allContactIds.size) {
    const { data, error } = await db.from('contact_custom_values')
      .select('contact_id,custom_field_id,value')
      .in('contact_id', Array.from(allContactIds))
    if (error) throw new Error('Could not load current contact custom values.')
    const fieldNames = new Map(fieldList.map((field) => [field.id, field.field_name]))
    for (const value of data ?? []) {
      const fieldName = fieldNames.get(value.custom_field_id)
      if (!fieldName) continue
      const values = customValuesByContact.get(value.contact_id) ?? new Map<string, string>()
      values.set(fieldName, asText(value.value))
      customValuesByContact.set(value.contact_id, values)
    }
  }

  type Plan = {
    rowIndex: number
    contactId?: string
    contact?: Contact
    incoming: JsonRecord
    merged: JsonRecord
    customChangedKeys: string[]
    systemChanged: boolean
    newContact?: boolean
  }
  const plans: Plan[] = []
  const newRows: Array<{ rowIndex: number; incoming: JsonRecord; normalized: string }> = []
  const contactUpdates = new Map<string, Record<string, unknown>>()
  const customUpdates: Array<{ contact_id: string; custom_field_id: string; value: string }> = []

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]
    const incoming = incomingByRow.get(rowIndex) ?? {}
    const phone = getRowPhone(row)
    const normalized = normalizedPhonesByRow.get(rowIndex) ?? ''
    const rowId = asText(row._sutra_row_id)

    if (rowId && (rowIdCounts.get(rowId) ?? 0) > 1) {\n      results[rowIndex] = { row_index: rowIndex, status: 'error', error: 'This contact appears more than once in the same spreadsheet.' }\n      errorCount++\n      continue\n    }\n    if (!rowId && !normalized) {
      results[rowIndex] = { row_index: rowIndex, status: 'skipped', error: 'Add a valid phone number with country code.' }
      continue
    }
    if (normalized && duplicatePhones.has(normalized)) {
      results[rowIndex] = { row_index: rowIndex, status: 'error', error: 'This phone number appears more than once in the same spreadsheet.' }
      errorCount++
      continue
    }

    const contact = rowContacts.get(rowIndex)
    if (!contact) {
      if (!/^[1-9]\d{6,14}$/.test(normalized)) {
        results[rowIndex] = { row_index: rowIndex, status: 'skipped', error: 'Add a valid phone number with country code.' }
        continue
      }
      newRows.push({ rowIndex, incoming, normalized })
      continue
    }

    const merged = buildSnapshot(contact, fieldList)
    const customValues = customValuesByContact.get(contact.id)
    if (customValues) for (const [key, value] of customValues) merged[key] = value
    const base = parseState(row._sutra_sync_state)
    let changedKeys: string[]
    if (!base) {
      // On first match, non-empty sheet values enrich the CRM contact but
      // blank sheet cells never erase data already present in the CRM.
      changedKeys = Object.keys(incoming).filter((key) => incoming[key] !== '')
    } else {
      const comparison = compareSheetAndCrm(base, merged, incoming)
      if (comparison.conflicts.length) {
        results[rowIndex] = {
          row_index: rowIndex,
          status: 'conflict',
          contact_id: contact.id,
          conflicts: comparison.conflicts,
          error: 'This row was edited in both places. Match the values in the CRM and sheet to resolve it.',
        }
        conflictCount++
        continue
      }
      changedKeys = comparison.changedKeys
    }

    let invalidPhone = false
    const nextMerged = { ...merged }
    for (const key of changedKeys) nextMerged[key] = incoming[key] ?? ''
    if (changedKeys.includes('phone')) {
      const nextPhone = normalizePhone(nextMerged.phone)
      const phoneOwner = contactsByPhone.get(nextPhone)
      if (!/^[1-9]\d{6,14}$/.test(nextPhone) || (phoneOwner && phoneOwner.id !== contact.id)) invalidPhone = true
    }
    if (invalidPhone) {
      results[rowIndex] = { row_index: rowIndex, status: 'error', contact_id: contact.id, error: 'That phone number is invalid or already belongs to another contact.' }
      errorCount++
      continue
    }

    const systemChanged = changedKeys.some((key) => SYSTEM_FIELDS.has(key))
    if (systemChanged) {
      contactUpdates.set(contact.id, {
        id: contact.id,
        account_id: accountId,
        user_id: contact.user_id,
        phone: nextMerged.phone,
        name: nextMerged.name || null,
        email: nextMerged.email || null,
        company: nextMerged.company || null,
      })
    }
    const customChangedKeys = changedKeys.filter((key) => !SYSTEM_FIELDS.has(key))
    for (const key of customChangedKeys) {
      const field = fieldsByName.get(keyOf(key))
      if (field) customUpdates.push({ contact_id: contact.id, custom_field_id: field.id, value: nextMerged[key] ?? '' })
    }
    plans.push({
      rowIndex,
      contactId: contact.id,
      contact,
      incoming,
      merged: nextMerged,
      customChangedKeys,
      systemChanged,
    })
  }

  // Insert all genuinely new sheet contacts in one database round trip.
  const insertedByPhone = new Map<string, string>()
  if (newRows.length) {
    const insertPayload = newRows.map(({ incoming, normalized }) => ({
      account_id: accountId,
      user_id: userId,
      phone: incoming.phone,
      name: incoming.name || null,
      email: incoming.email || null,
      company: incoming.company || null,
      phone_normalized: normalized,
    }))
    const { data, error } = await db.from('contacts').insert(insertPayload)
      .select('id,phone_normalized')
    if (error) {
      for (const row of newRows) {
        results[row.rowIndex] = {
          row_index: row.rowIndex,
          status: 'error',
          error: String(error.code) === '23505'
            ? 'A contact with this phone number was added elsewhere. Sync again to match it.'
            : 'Could not create this contact.',
        }
        errorCount++
      }
    } else {
      for (const contact of data ?? []) insertedByPhone.set(contact.phone_normalized, contact.id)
      for (const item of newRows) {
        const contactId = insertedByPhone.get(item.normalized)
        if (!contactId) {
          results[item.rowIndex] = { row_index: item.rowIndex, status: 'error', error: 'The new contact could not be confirmed.' }
          errorCount++
          continue
        }
        const merged = buildSnapshot({
          id: contactId,
          user_id: userId,
          name: item.incoming.name || null,
          phone: item.incoming.phone,
          phone_normalized: item.normalized,
          email: item.incoming.email || null,
          company: item.incoming.company || null,
        }, fieldList)
        for (const [key, value] of Object.entries(item.incoming)) merged[key] = value
        for (const key of Object.keys(item.incoming).filter((fieldKey) => !SYSTEM_FIELDS.has(fieldKey))) {
          const field = fieldsByName.get(keyOf(key))
          if (field) customUpdates.push({ contact_id: contactId, custom_field_id: field.id, value: item.incoming[key] ?? '' })
        }
        plans.push({
          rowIndex: item.rowIndex,
          contactId,
          incoming: item.incoming,
          merged,
          customChangedKeys: Object.keys(item.incoming).filter((key) => !SYSTEM_FIELDS.has(key)),
          systemChanged: false,
          newContact: true,
        })
      }
    }
  }

  // Apply the changes in sets. Database triggers advance the incremental CRM sync cursor.
  let contactUpdateFailed = false\n  if (contactUpdates.size) {\n    const { error } = await db.from('contacts').upsert(Array.from(contactUpdates.values()), { onConflict: 'id' })\n    if (error) {\n      contactUpdateFailed = true
      for (const plan of plans) {
        if (!plan.newContact && contactUpdates.has(plan.contactId || '')) {
          results[plan.rowIndex] = { row_index: plan.rowIndex, status: 'error', contact_id: plan.contactId, error: 'Could not update the contact. Check for a duplicate phone number.' }
          errorCount++
        }
      }
    }
  }

  const successfulPlans = plans.filter((plan) => results[plan.rowIndex].status === 'skipped')\n  const failedContactIds = contactUpdateFailed ? new Set(contactUpdates.keys()) : new Set<string>()\n  const applicableCustomUpdates = customUpdates.filter((item) => !failedContactIds.has(item.contact_id))\n  if (applicableCustomUpdates.length) {\n    const { error } = await db.from('contact_custom_values').upsert(applicableCustomUpdates, {
      onConflict: 'contact_id,custom_field_id',
    })
    if (error) {
      for (const plan of successfulPlans) {
        if (plan.customChangedKeys.length || plan.newContact) {
          results[plan.rowIndex] = { row_index: plan.rowIndex, status: 'error', contact_id: plan.contactId, error: 'Could not update contact custom fields.' }
          errorCount++
        }
      }
    }
  }

  const links = successfulPlans
    .filter((plan) => plan.contactId)
    .map((plan) => ({ account_id: accountId, connection_id: connectionId, contact_id: plan.contactId }))
  if (links.length) {
    const { error } = await db.from('google_sheet_connection_contacts').upsert(links, {
      onConflict: 'connection_id,contact_id',
      ignoreDuplicates: true,
    })
    if (error) {
      for (const plan of successfulPlans) {
        results[plan.rowIndex] = { row_index: plan.rowIndex, status: 'error', contact_id: plan.contactId, error: 'Could not link this contact to the spreadsheet.' }
        errorCount++
      }
    }
  }

  for (const plan of successfulPlans) {
    if (results[plan.rowIndex].status !== 'skipped') continue
    const state = JSON.stringify(plan.merged)
    results[plan.rowIndex] = {
      row_index: plan.rowIndex,
      status: 'synced',
      contact_id: plan.contactId,
      merged: plan.merged,
      sync_state: state,
    }
    rowsWritten++
  }

  return { results, rowsWritten, conflictCount, errorCount }
}

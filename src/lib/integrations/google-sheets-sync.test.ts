import { describe, expect, it } from 'vitest'
import { compareSheetAndCrm } from './google-sheets-sync'

describe('Google Sheets sync conflict detection', () => {
  it('accepts spreadsheet-only edits', () => {
    expect(compareSheetAndCrm(
      { name: 'Old', email: 'old@example.com' },
      { name: 'Old', email: 'old@example.com' },
      { name: 'New', email: 'old@example.com' },
    )).toEqual({ changedKeys: ['name'], conflicts: [] })
  })

  it('flags the same field edited differently in both places', () => {
    expect(compareSheetAndCrm(
      { name: 'Old' },
      { name: 'CRM edit' },
      { name: 'Sheet edit' },
    )).toEqual({ changedKeys: [], conflicts: ['name'] })
  })

  it('accepts concurrent edits when both sides reached the same value', () => {
    expect(compareSheetAndCrm(
      { email: 'old@example.com' },
      { email: 'new@example.com' },
      { email: 'new@example.com' },
    )).toEqual({ changedKeys: ['email'], conflicts: [] })
  })

  it('does not overwrite a CRM-only edit', () => {
    expect(compareSheetAndCrm(
      { company: 'Old Co' },
      { company: 'CRM Co' },
      { company: 'Old Co' },
    )).toEqual({ changedKeys: [], conflicts: [] })
  })
})

'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useAuth } from '@/hooks/use-auth'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Copy, FileSpreadsheet, Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react'

type SheetMetadata = {
  spreadsheetName?: string
  sheetName?: string
  headers?: string[]
}
type Connection = {
  id: string
  name: string
  script_url: string
  spreadsheet_metadata?: SheetMetadata
  enabled: boolean
  last_sync_at: string | null
  last_sync_status: string | null
  last_sync_error: string | null
}

export default function GoogleSheetsPage() {
  const initialLoadStarted = useRef(false)
  const { canEditSettings } = useAuth()
  const [connections, setConnections] = useState<Connection[]>([])
  const [url, setUrl] = useState('')
  const [name, setName] = useState('')
  const [secret, setSecret] = useState('')
  const [connectionId, setConnectionId] = useState('')
  const [newMetadata, setNewMetadata] = useState<SheetMetadata | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    const response = await fetch('/api/google-sheets/connections')
    const result = await response.json()
    if (!response.ok) toast.error(result.error || 'Could not load connections.')
    else setConnections(result.connections || [])
    setLoading(false)
  }, [])

  useEffect(() => {
    if (initialLoadStarted.current) return
    initialLoadStarted.current = true
    void Promise.resolve().then(load)
  }, [load])

  async function connect() {
    setSaving(true)
    const response = await fetch('/api/google-sheets/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ script_url: url.trim(), name: name.trim() || 'Google Sheets' }),
    })
    const result = await response.json()
    setSaving(false)
    if (!response.ok) {
      toast.error(result.error || 'Could not connect Google Sheets.')
      return
    }
    setSecret(result.secret)
    setConnectionId(result.connection.id)
    setNewMetadata(result.connection.spreadsheet_metadata || null)
    setUrl('')
    setName('')
    await load()
  }

  async function remove(id: string) {
    if (!window.confirm('Remove this Google Sheets connection?')) return
    const response = await fetch('/api/google-sheets/connections', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    if (!response.ok) toast.error('Could not remove connection.')
    else {
      toast.success('Connection removed.')
      await load()
    }
  }

  async function toggle(connection: Connection) {
    const response = await fetch('/api/google-sheets/connections', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: connection.id, enabled: !connection.enabled }),
    })
    if (!response.ok) toast.error('Could not update connection.')
    else await load()
  }

  async function copy(value: string) {
    await navigator.clipboard.writeText(value)
    toast.success('Copied to clipboard.')
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Google Sheets CRM</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Connect spreadsheets to SutraAPI. Contact changes sync in both directions.
        </p>
      </div>

      {canEditSettings ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <FileSpreadsheet className="size-5" />
              Connect a spreadsheet
            </CardTitle>
            <CardDescription>
              First deploy the supplied Apps Script as a Web App with the placeholder ID and secret.
              Paste the deployment URL below; SutraAPI will verify it and discover the sheet columns.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="Connection name (e.g. TTC Leads)" />
            <Input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://script.google.com/macros/s/.../exec" />
            <Button onClick={connect} disabled={saving || !url.trim()}>
              {saving ? <Loader2 className="mr-2 size-4 animate-spin" /> : <Plus className="mr-2 size-4" />}
              Verify and connect
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {secret ? (
        <Card className="border-primary/40">
          <CardHeader>
            <CardTitle>Spreadsheet verified</CardTitle>
            <CardDescription>
              SutraAPI connected to the deployed script and discovered its headers. Copy these credentials into Apps Script now; the secret is shown only once.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {newMetadata ? (
              <div className="rounded-md bg-muted/50 p-3 text-sm">
                <p className="font-medium">{newMetadata.spreadsheetName || 'Google Spreadsheet'}</p>
                <p className="text-muted-foreground">Tab: {newMetadata.sheetName || 'Active sheet'}</p>
                <p className="mt-2 text-xs text-muted-foreground">Discovered columns</p>
                <p className="mt-1 break-words">{(newMetadata.headers || []).join(' · ') || 'No headers found yet'}</p>
              </div>
            ) : null}
            <div>
              <p className="mb-1 text-xs text-muted-foreground">Connection ID</p>
              <div className="flex gap-2">
                <Input readOnly value={connectionId} />
                <Button variant="outline" size="icon" onClick={() => copy(connectionId)} aria-label="Copy connection ID">
                  <Copy className="size-4" />
                </Button>
              </div>
            </div>
            <div>
              <p className="mb-1 text-xs text-muted-foreground">Secret</p>
              <div className="flex gap-2">
                <Input readOnly value={secret} />
                <Button variant="outline" size="icon" onClick={() => copy(secret)} aria-label="Copy secret">
                  <Copy className="size-4" />
                </Button>
              </div>
            </div>
            <div className="text-sm text-muted-foreground">
              Paste both values into the Apps Script constants, save, then update the Web App deployment to a new version.
            </div>
            <Button variant="outline" onClick={() => { setSecret(''); setConnectionId(''); setNewMetadata(null) }}>
              I have copied these values
            </Button>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-3">
            <div>
              <CardTitle>Connected spreadsheets</CardTitle>
              <CardDescription>Pause, resume or remove each connection independently.</CardDescription>
            </div>
            <Button size="sm" variant="outline" onClick={() => void load()}>
              <RefreshCw className="mr-2 size-4" />
              Refresh
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex justify-center py-8"><Loader2 className="size-5 animate-spin" /></div>
          ) : connections.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">No spreadsheets connected yet.</p>
          ) : (
            <div className="divide-y divide-border">
              {connections.map((connection) => (
                <div key={connection.id} className="flex flex-wrap items-center justify-between gap-3 py-4">
                  <div className="min-w-0">
                    <p className="font-medium">{connection.name}</p>
                    <p className="max-w-xl truncate text-xs text-muted-foreground">
                      {connection.spreadsheet_metadata?.spreadsheetName || connection.script_url}
                      {connection.spreadsheet_metadata?.sheetName ? ' · ' + connection.spreadsheet_metadata.sheetName : ''}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Last sync: {connection.last_sync_at ? new Date(connection.last_sync_at).toLocaleString() : 'Not synced yet'}
                    </p>
                    {connection.last_sync_error ? (
                      <p className="mt-1 text-xs text-destructive">{connection.last_sync_error}</p>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant={connection.enabled ? 'default' : 'secondary'}>
                      {!connection.enabled ? 'Paused' : connection.last_sync_status === 'setup_pending' ? 'Setup pending' : connection.last_sync_status || 'Connected'}
                    </Badge>
                    {canEditSettings ? (
                      <>
                        <Button size="sm" variant="outline" onClick={() => void toggle(connection)}>
                          {connection.enabled ? 'Pause' : 'Resume'}
                        </Button>
                        <Button size="icon" variant="ghost" onClick={() => void remove(connection.id)} aria-label="Remove connection">
                          <Trash2 className="size-4" />
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Setup instructions</CardTitle></CardHeader>
        <CardContent className="space-y-2 text-sm text-muted-foreground">
          <p>1. In Google Sheets, open Extensions → Apps Script.</p>
          <p>2. Copy both files from the repository: <code>apps-script/sutraapi-google-sheets.gs</code> and <code>apps-script/appsscript.json</code>.</p>
          <p>3. Enable the manifest file in Apps Script Project Settings, paste the manifest, save, then deploy as a Web App (execute as you; access as anyone).</p>
          <p>4. Paste the deployed URL here. After SutraAPI verifies the sheet, copy the Connection ID and Secret into the script constants.</p>
          <p>5. Save and update the Web App deployment to a new version. Reload the spreadsheet and choose SutraAPI → Install five-minute sync.</p>
          <p>6. Use SutraAPI → Sync now for the first import. Larger sheets continue in batches every five minutes.</p>
          <p>Keep a <code>phone</code> column with country codes. The connector adds two hidden tracking columns and a visible sync status column; do not delete or rename them.</p>
          <p>Conflicting edits are marked in the visible sync status column. Formula cells are left sheet-owned; use fixed values in columns that should sync.</p>
        </CardContent>
      </Card>
    </div>
  )
}

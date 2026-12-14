-- Google Sheets CRM connector. Apply only after reviewing this feature branch.
CREATE TABLE IF NOT EXISTS public.google_sheet_connections (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  name text NOT NULL DEFAULT 'Google Sheets',
  script_url text NOT NULL,
  spreadsheet_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  secret_encrypted text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  last_sync_at timestamptz,
  last_sync_status text,
  last_sync_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(account_id, script_url)
);
CREATE INDEX IF NOT EXISTS idx_google_sheet_connections_due
  ON public.google_sheet_connections(enabled, last_sync_at);

CREATE TABLE IF NOT EXISTS public.google_sheet_sync_runs (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL REFERENCES public.google_sheet_connections(id) ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('sheets_to_crm','crm_to_sheets')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','success','partial','failed')),
  rows_read integer NOT NULL DEFAULT 0,
  rows_written integer NOT NULL DEFAULT 0,
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_google_sheet_sync_runs_account
  ON public.google_sheet_sync_runs(account_id, started_at DESC);

ALTER TABLE public.google_sheet_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_sheet_sync_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS google_sheet_connections_read ON public.google_sheet_connections;
CREATE POLICY google_sheet_connections_read ON public.google_sheet_connections
  FOR SELECT USING (public.is_account_member(account_id, 'viewer'));
DROP POLICY IF EXISTS google_sheet_connections_admin ON public.google_sheet_connections;
CREATE POLICY google_sheet_connections_admin ON public.google_sheet_connections
  FOR ALL USING (public.is_account_member(account_id, 'admin'))
  WITH CHECK (public.is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS google_sheet_runs_read ON public.google_sheet_sync_runs;
CREATE POLICY google_sheet_runs_read ON public.google_sheet_sync_runs
  FOR SELECT USING (public.is_account_member(account_id, 'viewer'));

DROP TRIGGER IF EXISTS set_google_sheet_connections_updated_at ON public.google_sheet_connections;
CREATE TRIGGER set_google_sheet_connections_updated_at
  BEFORE UPDATE ON public.google_sheet_connections
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Keep each spreadsheet scoped to the contacts it has imported or edited.
-- A contact may be linked to multiple connections in the same account.
CREATE TABLE IF NOT EXISTS public.google_sheet_connection_contacts (
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL REFERENCES public.google_sheet_connections(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  contact_updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, contact_id)
);
CREATE INDEX IF NOT EXISTS idx_google_sheet_connection_contacts_contact
  ON public.google_sheet_connection_contacts(account_id, contact_id);
ALTER TABLE public.google_sheet_connection_contacts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS google_sheet_connection_contacts_read ON public.google_sheet_connection_contacts;
CREATE POLICY google_sheet_connection_contacts_read ON public.google_sheet_connection_contacts
  FOR SELECT USING (public.is_account_member(account_id, 'viewer'));

-- Enforce that a sheet connection and linked contact always belong to the same account.
CREATE UNIQUE INDEX IF NOT EXISTS idx_google_sheet_connections_id_account
  ON public.google_sheet_connections(id, account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_id_account
  ON public.contacts(id, account_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'google_sheet_links_connection_account_fk'
  ) THEN
    ALTER TABLE public.google_sheet_connection_contacts
      ADD CONSTRAINT google_sheet_links_connection_account_fk
      FOREIGN KEY (connection_id, account_id)
      REFERENCES public.google_sheet_connections(id, account_id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'google_sheet_links_contact_account_fk'
  ) THEN
    ALTER TABLE public.google_sheet_connection_contacts
      ADD CONSTRAINT google_sheet_links_contact_account_fk
      FOREIGN KEY (contact_id, account_id)
      REFERENCES public.contacts(id, account_id) ON DELETE CASCADE;
  END IF;
END $$;

ALTER TABLE public.google_sheet_connection_contacts
  ADD COLUMN IF NOT EXISTS contact_updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS idx_google_sheet_links_changed
  ON public.google_sheet_connection_contacts(connection_id, contact_updated_at);

CREATE OR REPLACE FUNCTION public.touch_google_sheet_links_after_contact_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.google_sheet_connection_contacts
  SET contact_updated_at = COALESCE(NEW.updated_at, now())
  WHERE contact_id = NEW.id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS google_sheet_links_after_contact_update ON public.contacts;
CREATE TRIGGER google_sheet_links_after_contact_update
  AFTER UPDATE OF name, phone, email, company, updated_at ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.touch_google_sheet_links_after_contact_update();

CREATE OR REPLACE FUNCTION public.touch_contact_after_custom_value_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  target_contact uuid;
BEGIN
  target_contact := CASE WHEN TG_OP = 'DELETE' THEN OLD.contact_id ELSE NEW.contact_id END;
  UPDATE public.contacts SET updated_at = now() WHERE id = target_contact;
  IF TG_OP = 'DELETE' THEN\n    RETURN OLD;\n  END IF;\n  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS google_sheet_touch_contact_after_custom_value_change ON public.contact_custom_values;
CREATE TRIGGER google_sheet_touch_contact_after_custom_value_change
  AFTER INSERT OR UPDATE OR DELETE ON public.contact_custom_values
  FOR EACH ROW EXECUTE FUNCTION public.touch_contact_after_custom_value_change();

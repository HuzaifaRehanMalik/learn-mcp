-- 007 (step 8): search by meaning. pgvector, sales-policy passages, and product descriptions.
-- Same rules as every company table: org_id in every key, RLS enabled AND forced, USING + WITH CHECK.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document (e.g. "discounts"), per company.
CREATE TABLE policy_documents (
  org_id      text NOT NULL,
  document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9-]{1,60}$'), -- a slug, e.g. "discounts"
  title       text NOT NULL CHECK (title <> ''),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per passage: one numbered rule of a document, with its line number so every answer can cite it.
-- vector(1024) because bge-m3 makes 1,024 numbers per text. A different model needs a different column.
CREATE TABLE policy_passages (
  org_id      text    NOT NULL,
  document_id text    NOT NULL,
  line        integer NOT NULL CHECK (line > 0),
  content     text    NOT NULL CHECK (content <> ''),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products get a plain description to search by meaning, and its embedding (filled by `npm run embed`).
ALTER TABLE products ADD COLUMN description text;
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

DO $$
DECLARE t regclass;
BEGIN
  FOREACH t IN ARRAY ARRAY['policy_documents'::regclass, 'policy_passages'::regclass] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %s
                        USING (org_id = current_setting('app.tenant_id', true))
                        WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO sales_connector;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, CURRENT_USER;

-- One plain sentence per demo product (RLS is forced, so set the company for this transaction first).
SELECT set_config('app.tenant_id', 'demo', true);
UPDATE products SET description = d.description
FROM (VALUES
  ('Notebook A5',          'A small ruled paper notebook for writing notes, lists and meeting minutes by hand.'),
  ('Printer Paper A4',     'A ream of white A4 sheets for office printers and photocopiers.'),
  ('Sticky Notes',         'Small yellow self-adhesive paper squares for quick reminders stuck on desks and screens.'),
  ('Gel Pen Blue',         'A smooth blue ink pen for everyday writing and signing forms.'),
  ('Highlighter Set',      'Bright fluorescent markers for marking important lines in documents and textbooks.'),
  ('Fountain Pen',         'A refillable ink pen with a metal nib, an elegant gift for signing contracts.'),
  ('Stapler',              'A desk tool that fastens sheets of paper together with metal staples.'),
  ('Desk Lamp',            'An adjustable electric light that brightens a work desk for reading at night.'),
  ('Calculator',           'A battery-powered device for adding up totals, percentages and invoices.'),
  ('USB Flash Drive 64GB', 'A pocket-sized storage stick for carrying and backing up computer files.'),
  ('Desk Organizer',       'A tray with compartments that keeps pens, clips and small office items tidy on a desk.')
) AS d(name, description)
WHERE products.org_id = 'demo' AND products.name = d.name;

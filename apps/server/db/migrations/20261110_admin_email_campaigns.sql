CREATE TABLE IF NOT EXISTS admin_email_campaigns (
  id text PRIMARY KEY,
  subject text NOT NULL,
  message text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS admin_email_recipients (
  campaign_id text NOT NULL REFERENCES admin_email_campaigns(id) ON DELETE CASCADE,
  email text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  error text,
  PRIMARY KEY (campaign_id, email)
);

CREATE INDEX IF NOT EXISTS admin_email_recipients_queue_idx
  ON admin_email_recipients (status, updated_at) WHERE status IN ('pending', 'sending');

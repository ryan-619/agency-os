-- 0032: what "Delete everywhere" keeps of an email that went, so that its
-- opt-out can still be recorded.
--
-- Delete everywhere (companyPurge, 2026-10-22) removes a company, its people
-- and every message about them. But an email that already went is still in
-- somebody's inbox, carrying a one-click unsubscribe link that names only the
-- message's row (`${touchId}.${hmac}`) and a Message-ID that a "please stop"
-- reply names in its References. With the row gone, the click answered "This
-- link is not valid." and recorded nothing, and the reply matched nothing and
-- was dropped — the one write a stranger must always be able to make (§2.1),
-- silently switched off for every message the purge removed (review,
-- 2026-10-22).
--
-- So the purge keeps, per outbound email that went or may have gone, exactly
-- what recording its opt-out needs: the row's id (what the token names), its
-- Message-ID (what a reply names), the address it went to, and when it went.
-- Nothing else of the message, and nothing that names a company or a person
-- here. An unsubscribe click on a kept message suppresses that address; a
-- reply to one that asks to stop suppresses the reply's From. Nobody is
-- suppressed who did not ask.
--
-- Kept PURGED_MESSAGE_KEEP_DAYS (90) from the delete, then pruned by the
-- daily digest cron; a click after that takes the loud path (the org is
-- still known from the message's `send.sent` audit row). Rows are inserted
-- and deleted, never updated; `updated_at` is the house column.
CREATE TABLE purged_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  -- The deleted message's id: what its unsubscribe token names. A uuid is
  -- unique across orgs, and the token is checked across orgs as the touch was.
  touch_id uuid NOT NULL,
  -- Its Message-ID, as the provider assigned it: what a reply's References name.
  provider_id text,
  -- The address it was delivered to, as the suppression list stores an email.
  recipient text NOT NULL,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz,
  CONSTRAINT purged_messages_one_per_message UNIQUE (touch_id),
  CONSTRAINT purged_messages_recipient_is_normalised
    CHECK (recipient = lower(btrim(recipient)) AND length(recipient) BETWEEN 3 AND 254 AND position('@' in recipient) > 1),
  CONSTRAINT purged_messages_provider_id_is_bounded
    CHECK (provider_id IS NULL OR length(provider_id) BETWEEN 1 AND 998)
);

-- A reply is matched by its References, across orgs, as a touch is.
CREATE INDEX purged_messages_provider_idx ON purged_messages (provider_id) WHERE provider_id IS NOT NULL;
-- The prune reads by age.
CREATE INDEX purged_messages_created_idx ON purged_messages (created_at);

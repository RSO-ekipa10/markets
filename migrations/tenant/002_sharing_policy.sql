-- Who may make share links of a market, and of which types. Chosen with the market and never changed. The defaults are
-- the domain's: they give the markets that exist already the policy of one that is made without a choice, and let the
-- version before this one go on inserting during a rollout.
ALTER TABLE markets
  ADD COLUMN sharing_who        text NOT NULL DEFAULT 'members',
  ADD COLUMN sharing_link_types text[] NOT NULL DEFAULT '{members}',
  ADD CONSTRAINT markets_sharing_who_values CHECK (sharing_who IN ('none', 'admins', 'members')),
  ADD CONSTRAINT markets_sharing_link_types_values CHECK (sharing_link_types <@ '{members,profiles,everyone}'::text[]);

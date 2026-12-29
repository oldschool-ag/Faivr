-- Never infer approval from an existing pin. An old tag-only writer cannot approve a different tag.
ALTER TABLE company_os_release_channels
  ADD COLUMN approved_tag text,
  ADD COLUMN approved_commit text,
  ADD COLUMN manifest_digest text,
  ADD COLUMN approval_ref text;

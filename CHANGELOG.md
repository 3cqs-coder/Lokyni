# Changelog

## Unreleased

- Added a shared document metadata schema with local suggestions for type, date,
  amount, currency, organization, language, and title.
- Added user metadata overrides, version groups, duplicate reporting, and pin,
  archive, split, and merge controls.
- Added saved scopes with explicit documents and validated metadata filters.
- Added a sensitive-data guard at the shared model boundary, covering retrieved
  passages, attachments, web results, summaries, prior turns, extraction, and synthesis.
- Added a corpus health view and portable answer records.
- Added read-only WebDAV, CalDAV, IMAP, and Maildir connectors with sealed
  credentials, incremental reuse, bounded transfers, and a mass-deletion guard.
- Added a prepared-change queue: suggestions are applied only after explicit
  approval, and a stale proposal is refused.
- Added connector editing, mailbox listing, and a shared connector type catalog.
- Added user-guide and API documentation for the new surfaces.
- Added unit and browser coverage for the new workflows and connectors.

No version has been released yet.

# Release checklist

No public release exists yet, so the package version stays where it is until the
first release is cut.

- Run `npm run test:unit` and confirm every file passes.
- Run `npm run test:e2e` for Chromium and Firefox.
- Run `npm run e2e:safari` and confirm every step passes.
- Run `npm run test:connectors:live` with at least one real WebDAV, CalDAV, IMAP, or
  Maildir source configured. Check the counts and read errors; confirm the source was
  not modified. The check pulls twice, so the second line shows the incremental pass.
  Optional flags: `_AUTH` (basic, digest, or bearer), `_TOKEN`, `_TLS_FP`, `_TLS_CA`,
  and for IMAP `_STARTTLS=true`. Test one self-signed server, one mailbox with
  non-ASCII mailbox names, and one mailbox with a deleted message.
- Start a large sync, confirm the Cancel control stops it, and confirm the previous
  documents remain. Confirm the next-run time updates after a scheduled sync.
- Confirm a Digest, bearer-token, OAuth, and STARTTLS connection works against a test
  server, and that a wrong fingerprint or wrong token is refused.
- Run the Linux, Windows, macOS, and desktop packaging workflows.
- Restore a backup into a fresh workspace and confirm documents, connector config,
  sync cursors, metadata, and pending proposals are present.
- Regenerate the PDF guide from `docs/README.md`.
- Scan the tracked tree for real names, real organizations, or reference-project
  names. Use synthetic names only.
- Confirm the repository description and public metadata are unchanged.
- Confirm `git status` is clean. The maintainer pushes the release commit.

Do not add a version bump, tag, or release notes entry until the first release is
actually being cut.

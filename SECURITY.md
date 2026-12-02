# Security policy

## Supported versions

Lokyni 1.0.x receives security fixes. Pre-1.0 builds and unpublished branches are
not supported for production use.

## Reporting a vulnerability

Do not open a public issue for a security problem. Use the repository's Security
tab and choose **Report a vulnerability** to send a private advisory. Reports may
be written in any language; include the version, operating system, affected
surface, reproduction steps, and impact if you can.

The maintainers will acknowledge the report, confirm the affected versions, and
coordinate a fix and disclosure with you. Please allow time for a release before
discussing the issue publicly.

## Scope

This policy covers the local server, the desktop shell, the web interface, the
HTTP and MCP APIs, connectors that read external sources, credential handling, and
the build and update scripts. It does not cover third-party models, external
providers, or the operating system.

## Recommended practice

- Keep Lokyni and its dependencies current from the published release.
- Do not expose the server beyond localhost unless you have enabled authentication
  and reviewed the network guidance in the user guide.
- Treat connector credentials and API keys as secrets. Lokyni seals them at rest,
  but a compromised host still exposes the data they reach.

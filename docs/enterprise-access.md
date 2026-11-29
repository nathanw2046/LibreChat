# LC-001: MT enterprise resource access

Authoritative change record: https://app.notion.com/p/4276cb1758e581288f83eade45bacca5

This optional adapter intersects native LC permissions with MT direct-person grants.
It governs only explicitly mapped MCP server names and database Skill IDs. An absent
configuration preserves native behavior; missing request identity denies managed resources.
Personal/unmapped resources retain native LC rules. MCP grants cover a complete server,
not individual tools. Deployment Skills and unattended jobs are outside the supported scope.

```yaml
enterpriseAccess:
  url: https://mt.example/api/v1/integrations/librechat/me/capabilities
  timeoutMs: 3000
  mcpServers:
    equipment: mt-resource-uuid
  skills:
    '0123456789abcdef01234567': another-mt-resource-uuid
```

Register the LC resource in MT first, grant test people, and explicitly configure these
bindings. The resource directory alone does not publish LC content or change its ACL.
Addresses/credentials remain in native MCP config; Skill content remains in LC storage.
Do not put department-private Skills in globally readable deployment directories.
Only HTTPS and loopback HTTP are accepted for the MT endpoint. Redirects are rejected.
MCP local addresses still require the native domain/address allowlists including ports.

Authenticated LC middleware opens an async request scope. The adapter uses native OIDC
access-token metadata, or the authenticated request Bearer candidate when no snapshot exists.
MT always verifies signature, issuer, audience, expiry, access-token purpose and current
account qualification. A local LC session token or ID token is not an MT credential.
One decision promise is reused within one request only, never between people/requests.
No-context managed resource access is rejected; system startup inspection is unscoped.

Review entry points: `enterprise/access.ts`, native auth middleware, PermissionService,
Skill direct-resource middleware and merged public list, MCP registry single/list lookups,
and the final MCP tool invocation wrapper. Retain all checks when rebasing. Skill-added
tools pass the same invocation wrapper. Raw Skill reads must still pass native ACL.

Upgrade checks: explicit schema loads; missing config remains compatible; A/B/zero
catalogs differ; direct body/file access and MCP invocation enforce grants; OAuth/browser
auth and bearer-only OIDC both work; errors never expose tokens; run focused tests,
workspace typechecks, build, lint and isolated Lighthouse. Do not rely on a clean merge.

Local immutable overlay builder: MT `scripts/prepare_resource_access_overlay.py`.
Full baseline patch: MT `docs/open-source/LC-001.patch`; accompanying manifest records
baseline and SHA-256 for every affected file; implementation commits are recorded in Notion.

Rollback: restore the pre-feature LC YAML backup and remove only the resource-access
Compose layer, retaining the existing model/access layers. Stop the two test MCP containers.
Removing the gate alone while keeping managed content exposed would reopen native access;
first disable/unshare those test resources. The additive MT migration may remain for data safety.
Cache revocation, connection teardown and in-flight cancellation remain MT issue #31.

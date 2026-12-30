# Automatic MCP routing (MT #118, #121)

## User behavior

The composer Tools menu offers **Automatically select MCP** on supported primary
chats. On a host that supports on-demand selection it starts checked for an account
with no saved choice and no manual selection. A saved opt-out stays off. The legacy
picker starts unchecked. The current unified entry accepts neither automatic nor
manual selection, so it hides those controls and leaves the preference intact.
The last choice is stored only in browser localStorage under `mt:auto-mcp:<LC user ID>`.
New chats inherit it. Each submitted turn snapshots its value; changing a switch does
not alter an in-flight generation. Other accounts do not share the preference. Clearing
browser data resets it. Existing chat snapshots are browser-memory-only, not synced
across devices. Auto mode omits manual servers from the request, hides their rows and keeps the selection for
when auto is turned off. Web search, code execution, file search and Skills retain their
independent controls. Saved Agents and fixed/hidden model-spec menus are not auto-routed.

## Deployment configuration and approval

This is an additive candidate feature, not enabled on the running service by this patch.
The existing `enterpriseAccess` integration must already be configured. Add `autoMcp`
under it in the **server-controlled** YAML. Do not put access tokens, DSNs or keys in cards.
Example (replace the hash and exact published tool names; placeholders are NOT deployable):

```yaml
enterpriseAccess:
  url: https://console.example/api/v1/integrations/librechat/me/capabilities
  mcpServers:
    database_sql_sales: <MT-resource-id>
  autoMcp:
    model: deepseek
    timeoutMs: 5000
    maxServers: 2
    maxTools: 12
    maxCalls: 12
    durationMs: 90000
    maxSchemaBytes: 32000
    cards:
      database_sql_sales:
        description: Read-only AdventureWorks sales analysis; discover schema and dictionary before querying.
        revision: reviewed-publication-1
        readOnly: true
        tools:
          database_connections_mcp_database_sql_sales: <64-lowercase-hex-schema-hash>
```

All tools needed for the workflow must be listed (e.g. start task, discover dictionary,
execute, task status). The service must enforce read-only credentials/SQL policy itself;
`readOnly: true` is the operator's explicit review declaration, not a remote annotation.
No personal/unmapped server or unreviewed tool is discovered automatically.
Only deployment operators may edit these cards. MT card-editing UI is a separate follow-up;
the current source of truth for resource authorization remains MT's capabilities endpoint.

Obtain real tool definitions through the existing authorized publication/probe path,
then calculate SHA-256 of canonical JSON of each `parameters` schema using exported
`schemaHash` (`packages/api/src/enterprise/automatic.ts`). Do not hash descriptions or
trust a model to supply fingerprints. A schema change must be reviewed and republished.
The runtime compares exact loaded names and hashes before generation; incompatible
tools fail closed rather than silently inheriting permission. Normalized-name collisions
also fail closed. Whole reviewed tool sets are bounded, never silently truncated.

## Runtime and authorization

1. Client sends `ephemeralAgent.autoMcp: true` for the current turn only.
2. Primary ephemeral agent defers MCP loading. The initializer intersects reviewed
   mapped cards with MT current grants and the native LC accessible registry/USE role.
3. One non-streaming selection request goes to the **same-origin MT gateway** at
   `/v1/chat/completions`, with the authenticated employee's existing server-side CD
   access token. The default model is MT `deepseek`; its own permission/quota/metering
   remain authoritative. There are no new upstream secrets and no silent model fallback.
4. The selector receives the current question, bounded prior user questions from
   its parent chain and authorized curated descriptions. Only exact allowlisted IDs
   can be accepted. Empty selection loads no MCP. There is no automatic retry or
   source substitution. A follow-up may still need clarification.
5. Load exact reviewed tools via the native LC loader; verify parameter fingerprints
   and schema size. Skills cannot enlarge this set. Actual native MCP tool traces remain.
6. Each real MCP call rechecks MT grants and native access, then atomically consumes
   the request-scoped call budget. The deadline is forwarded as an abort signal and
   checked before new calls and result delivery. Cancellation of already accepted remote
   work is best effort. Results are withheld after a detected revocation.
7. After a tool succeeds or fails, reaching the call cap or deadline removes this
   turn's automatic MCPs from the primary agent's next model request. Previously
   verified results remain available for a limited answer. A local notice records
   the limit even if the model omits it. Missing answers remain unfinished and
   cancelled turns stay cancelled. This does not change the employee token quota.
   Diagnostics distinguish requests reaching the MCP wrapper, admissions and
   transport dispatches. Parallel calls already admitted still check the deadline.

Manual primary ephemeral chats continue selecting MCPs explicitly. Skill-added tools
cannot add a different MCP beyond those selected by the user. Existing saved-Agent
configuration remains authoritative; this patch does not rewrite stored Agents.

## Failure, accounting and limits

No configuration/verified identity => safe error, never open access. Malformed output,
unknown IDs, oversized catalogs/schema or changed tools => safe error. Selector errors
do not echo provider bodies. Trusted upstream 401/403/429 retain their status; no router
retry/reset of database task attempts is introduced. Existing authentication-session
hardening (#89) still needs to be integrated into the actual runtime before rollout;
this feature does not claim that an old token snapshot can transparently refresh itself.

The router's extra model request is metered by MT, separately from the main generation.
It is not included in LC's main-response token total in this version; do not equate that
UI total with the employee's complete MT usage. MT's gateway records each request.
Budgets count MCP dispatch attempts, including business errors; an MCP's own task TTL
and SQL attempt cap remain stricter independent limits. A browser flag or new prompt
cannot reset a live task's limits. No writes, autonomous source expansion, new background
delegation or transparent replay after uncertain remote results is implemented.

## Upgrade / rollback

Baseline: `eb969211c348ad9a210839b89397874146a6255a`, branch `feature/auto-mcp`.
No database migration or CD/MT source changes. Keep native transport, tool approval,
domain validation, connection ownership and generation/SSE recovery intact. During an LC
upgrade review composer entries, submission getter, launch snapshot, ephemeral loader,
initializer, enterprise adapter and final MCP wrapper together. A clean merge is not proof.

To stop new automatic calls remove `enterpriseAccess.autoMcp` and reload via the supported
deployment path; auto-on requests fail explicitly, users can turn it off and use manual
selection. Removing configuration does not grant access or restore old credentials.
For full rollback deploy the previous reviewed build. No user grants/data are deleted.

## Acceptance boundary

Focused tests cover account/browser preference, menu/manual behavior, permission filtering,
invalid output, schema hashing, fresh revocation and concurrent call limits. This is not
equivalent to a deployed real-user acceptance run. Record production build, exact image,
real DeepSeek/aw_sales workflow, token expiry, SSE recovery/cancel and browser screenshots
before enabling an employee cohort. Candidate evidence belongs to MT #118 and the Notion
LC customization record; do not close the task merely because unit tests pass.

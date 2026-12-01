# Control-plane integration contract

This is the only supported integration surface for the separate control plane.
Onboarding, invitations, plans, billing, placement decisions and their UI remain
outside this repository. Connect directly to private PostgreSQL using the
restricted `control_plane` login and its own credential from Key Vault. No
password or deployment identifier belongs in source control. The API and worker
continue to use their existing request and platform roles.

## Permissions

The login has no role memberships, schema creation, content-table privileges,
sequence rights or application-function rights beyond the twenty-one signatures
below. Five views provide narrowly projected metadata. Application table names
and other functions are implementation details, not an integration API.

Like PostgreSQL builtins, installed non-definer `pgcrypto` / `pg_trgm` utility
functions may retain their bootstrap owner's PUBLIC execute rights. A restricted
migration owner cannot revoke those rights. This exception provides no tenant
content access and does not include security-definer functions or other extensions.
All other inherited PUBLIC application-function/table rights are converted to
explicit grants for the existing role tier. New migration-owned functions default
to no PUBLIC execute. `app.tenant_rls_gaps()` includes the control-plane ACL gate.

## Mutations

All arguments use PostgreSQL `text` unless shown otherwise. Functions return
`void` (except `cp_set_tenant_debug`, which returns its end time), run atomically, use fixed search paths and are also available to the
existing platform `service_role`. Ordinary request roles cannot execute them.

| Function | Behaviour |
| --- | --- |
| `cp_upsert_tenant(p_tenant_id, p_display_name, p_region, p_stamp)` | Creates an active tenant or updates its display/placement metadata. Never changes status or tenant ID. IDs and stamp names are nonempty identifiers of at most 128 characters; region/stamp may be null. |
| `cp_set_tenant_status(p_tenant_id, p_status)` | Accepts active, suspended or offboarding. Suspension/offboarding revoke sessions and unused Word handoffs in the same transaction. Offboarding cannot be reversed. |
| `cp_set_storage_location(p_tenant_id, p_account, p_container)` | Sets a validated Azure account/container pair. Both null restores install storage fallback. Existing storage registry caching is five minutes; this function does not move bytes. |
| `cp_set_entitlements(p_tenant_id, p_entitlements jsonb)` | Applies the entitlement object below, without resetting usage or outstanding credit holds. |
| `cp_set_secret_refs(p_tenant_id, p_refs jsonb)` | Replaces the entire canonical-name to Key Vault secret-name map. Values must name this tenant's secrets with the `tenant-<tenant_id>-` prefix. Credential values are rejected. Empty object removes references. |
| `cp_request_model_refresh(p_tenant_id text)` | Queues an immediate catalogue read for an active tenant, including when a key is rotated under the same secret name. The worker picks up the request and publishes the completed snapshot. |
| `cp_set_group_policies(p_tenant_id, p_policies jsonb)` | Replaces group policies with an array of `{groupObjectId: UUID string, role: TenantAdmin or Member}`. Empty array clears policies. Revokes the sessions of directory-link members only (since migration 0204); named members stay signed in, because roles are resolved from the current policies on every request. A TenantAdmin row also elevates a named Microsoft member (role Member) who is in that group to TenantAdmin, whatever the enterprise role source; it never demotes, and a Member row does nothing for a named member. External ID and local members are unaffected. |
| `cp_set_enterprise_role_source(p_tenant_id, p_source)` | Explicitly selects app_roles or groups. Mike.Admin/Mike.User app roles remain authoritative; groups are an explicitly configured fallback. Revokes observed member sessions. |
| `cp_add_member(p_tenant_id, p_user_id, p_role default 'Member')` | Adds an identity as TenantAdmin or Member. Duplicate identities fail instead of silently moving. |
| `cp_add_directory_member(p_tenant_id, p_directory_id, p_object_id, p_role default 'Member')` | Adds a named Microsoft member (work or personal account): the token's verified `tid` and `oid`, both GUIDs, stored lower-cased. Sign-in admits that exact person with this role before any directory link. Raises 23503 for an unknown tenant, 23505 if the person already has a membership, 22023 for invalid input. Revokes the person's sessions. |
| `cp_remove_member(p_user_id)` | Removes membership and revokes sessions. The last admin cannot strand other members. |
| `cp_move_member(p_user_id, p_to_tenant)` | Starts fresh as Member in an active destination, retaining verified identity provenance. Revokes sessions. Content, blobs and billing stay in the source tenant. |
| `cp_set_member_role(p_user_id, p_role)` | Updates standard/local/named Microsoft membership role, protects the last admin and revokes sessions on change. Directory-linked enterprise roles must be changed in Entra. |
| `cp_link_identity_source(p_tid, p_tenant_id)` | Links one enterprise directory to a tenant. A directory cannot silently relink. The personal-account directory `9188040d-6c67-4c5b-b112-36a304b66dad` is refused (22023). |
| `cp_unlink_identity_source(p_tid)` | Removes the enterprise directory link. |
| `cp_set_tenant_debug(p_tenant_id, p_minutes integer default 120)` | Turns debug logging on for the tenant until `now() + p_minutes` and returns that end as `timestamptz`. Calling again sets a new end from now. Any tenant status is accepted. Raises 22023 if `p_minutes` is null or outside 1–1440, 23503 for an unknown tenant. Takes effect within 30 s on every replica and worker. See [structured logging](../structured-logging.md). |
| `cp_clear_tenant_debug(p_tenant_id)` | Turns debug logging off. Idempotent. Raises 23503 for an unknown tenant. |

Except for metadata/status changes, offboarding tenants reject new configuration
and content writes. Membership/directory changes retain the existing one-tenant
identity and last-admin rules. To move a member, arrange their self-service export
first; this API does not transfer rows or storage between tenants.

### Entitlement object

Unknown fields and invalid types fail the entire transaction. The following
camelCase fields map to the existing tenant settings; absent settings fields keep
their existing value. Arrays and maps replace their corresponding value.

| Field | Value |
| --- | --- |
| keyMode | platform, byo or hybrid (below) |
| tier | Optional credential-tier identifier, or null to inherit |
| modelAllowlist | Array of exact application model IDs; null inherits policy, empty array permits no models |
| memberKeyModels | Array of exact application model IDs that a member may use with their own key in listed mode. Null and empty arrays permit none in this mode. |
| memberKeyPolicies | Map from eligible provider IDs to off, listed or any. An omitted provider defaults to off. Sending a map replaces the previous map. |
| enabledConnectors | Array of connector names, or null to inherit |
| featureFlags | Object containing boolean values |
| config | Non-secret configuration map accepted by the tenant-settings validator; endpoints/scopes only |
| budget | The object below, or absent/null to remove the budget policy |

A budget requires `monthlyCredits` (nonnegative finite decimal string) and
`priceVersion` (an already published version). Optional `perUserCredits` is a
nonnegative finite decimal string or null. Optional `softThreshold` is a decimal
string between zero and one or null. Numbers, unknown fields and non-finite values
are rejected. PostgreSQL performs all decimal arithmetic. For example:

```json
{
  "keyMode": "hybrid",
  "featureFlags": { "exampleFeature": true },
  "modelAllowlist": null,
  "memberKeyModels": ["claude-sonnet-5-5", "openrouter/openai/gpt-6-luna"],
  "memberKeyPolicies": { "claude": "listed", "openrouter": "listed", "openai": "any" },
  "budget": null
}
```

### Key modes and member keys

Provider keys are named in `cp_set_secret_refs` by canonical secret name; each
value is a Key Vault secret named `tenant-<tenant_id>-<anything>`. The canonical
names per provider are `anthropic-api-key` (Claude), `openai-api-key`,
`gemini-api-key`, `mistral-api-key`, `moonshot-api-key` (Kimi), `xai-api-key`,
`openrouter-api-key`, `ai-gateway-api-key` (Vercel), `opencode-api-key`,
`zai-api-key`, `deepseek-search-api-key` (DeepSeek chat and search), and `cohere-api-key`.
endpoint providers take all of theirs: `azure-openai-api-key` and
`azure-openai-endpoint`, `azure-foundry-api-key` and `azure-foundry-endpoint`,
`aws-bearer-token-bedrock` and `bedrock-aws-region`,
`google-vertex-credentials-json` and `google-vertex-location`, `custom-api-key`
and `custom-base-url`, and `meta-api-key`, `meta-base-url`, `meta-models`.

| keyMode | A provider with a reference | A provider without one |
| --- | --- | --- |
| platform | Reference ignored; platform key | Platform key |
| byo | Tenant key | Refused (fails closed) |
| hybrid | Tenant key | Platform key |

In hybrid, referencing any one of a provider's names makes the whole provider the
tenant's: its unreferenced names resolve to nothing rather than to the platform's.

Company Admin may enable member keys per provider for Claude, OpenAI, Gemini,
Mistral, Kimi, xAI, OpenRouter, Vercel, OpenCode Go, Z.ai, DeepSeek and Cohere.
In `listed` mode the member may use their own key only with models in
`memberKeyModels`. In `any` mode the member may use models available to their
key. In `off` mode Mike uses the shared credentials as described above.
Member keys are encrypted in the stamp database under the stamp's
`user-api-keys-encryption-key` Key Vault secret.
Members choose models from a catalogue read with their own key. The control
plane views contain only catalogue metadata from shared keys.

`cp_tenant_models` lists model IDs for a tenant's member-key picker. The
Company Admin worker copies the snapshot for each account on its stamp, falling
back to the stamp's `cp_models` catalogue until it has a tenant snapshot.

Budget policy updates never clear counters or reservations. A missing budget
refuses pooled platform-paid calls; BYO continues without platform credits. A
hybrid call on the tenant's key and a call on a member's key count as BYO: they
are recorded in usage with `key_mode` `byo` and reserve no credits. Price
publication remains a separate service-role operator operation, not a
control-plane grant. See [credit policy](credit-policy.md).

## Support reports

A user can report an issue with one assistant response and, by ticking one box,
allow support to inspect the conversation up to and including that response and
the documents of its project (or, without a project, the documents attached to
the chat up to that response) for 14 days. The database enforces consent, the
cut-off, expiry and withdrawal; the report ID alone determines the tenant. The
`p_actor` argument (nonempty, at most 200 characters) names the support person
and is recorded with every read except the listing in an append-only access log.

| Function | Behaviour |
| --- | --- |
| `cp_list_support_reports(p_since timestamptz default null, p_tenant_id default null, p_limit integer default 100)` | Reports created after `p_since`, oldest first, at most 500: report_id, tenant_id, user_id, chat_id, project_id, message_id, description, allow_conversation, allow_documents, created_at, access_expires_at, withdrawn_at, access_live. |
| `cp_read_support_report(p_report_id uuid, p_actor)` | `jsonb`: the report (with consent_text) and a content-free trace of the chat up to the response (message shape, stream runs, audit status, usage, credit reservations). Needs no consent. |
| `cp_read_support_conversation(p_report_id uuid, p_actor)` | The chat's messages up to and including the reported response. Needs live conversation consent. |
| `cp_list_support_documents(p_report_id uuid, p_actor)` | The in-scope documents' current-version metadata and text status. Needs live document consent. |
| `cp_read_support_document(p_report_id uuid, p_document_id uuid, p_actor)` | `jsonb`: one in-scope document's metadata, blob paths and extracted text when ready. Needs live document consent. |

Errors: 22023 invalid actor, 23503 unknown report or out-of-scope document,
42501 missing consent, withdrawn or expired access.

## Read-only views

| View | Columns |
| --- | --- |
| cp_daily_usage | tenant_id, usage_date (UTC admission day for budgeted calls), feature, provider, model, key_mode, calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, credit_period, credits |
| cp_audit_events | id, tenant_id, created_at, action, status, surface |
| cp_storage_locations | tenant_id, display_name, status, region, stamp, storage_account, storage_container, purged_at |
| cp_user_counts | tenant_id, users, admins (observed membership counts) |
| cp_models | model_id, provider, label: the built-in models whose provider takes a member key, in Mike's catalogue order. Not tenant data; the same for every tenant. |
| cp_tenant_models | tenant_id, provider, model_id, label, read_at: the latest model catalogue snapshot per tenant, read with the shared tenant or operator key. |

`cp_models` is replaced by the deployment migration job on every deploy, so it
matches the running image. `model_id` is the exact application model ID to put
in `memberKeyModels`; `provider` is Mike's provider ID (claude, gemini, openai,
mistral, kimi, opencode-go); `label` is currently the model ID.

The worker refreshes `cp_tenant_models` at most once a day by default. Saving a
shared key or requesting a refresh also queues a read. Provider failures use the
fixed catalogue where available. Model IDs already in the built-in catalogue
keep their existing form. Other IDs are prefixed with the provider ID.

The views use the platform owner's rights for cross-tenant reporting, with fixed
projections. Audit detail, actor IDs, email, titles, prompts, document/chat IDs,
provider payloads and secret references are not exposed. Enterprise counts reflect
observed sign-ins rather than the customer's entire directory.

## Offboarding and erasure

Setting offboarding blocks authentication, revokes sessions, fences new content
INSERT/UPDATE operations and atomically enqueues a deduplicated `tenant.purge`
job. The fenced worker RPC requires the actual tenant/job/claim token and a live
lease; request and control-plane roles cannot call it. It deletes tenant content
and dependent records in one transaction, retrying foreign-key and ownership-guard ordering within the pass.
An interrupted/failed transaction is safe to retry. Delivery retries without a
terminal attempt limit; failed purge receipts are retained for diagnosis.

The tenant row, budget policy, credit counters/reservations and usage ledger remain.
Actor identifiers in billing are replaced with tenant-scoped random pseudonyms.
Account erasure similarly pseudonymises existing billing rows and retains its
scoped tombstone. A database insert guard and shared usage lock cover calls that
finish after erasure, including late credit settlement; user counter subjects and
reservation ownership follow the same pseudonym. Holds and exact credit amounts
remain intact. The request/platform roles still cannot update the ledger.

Wait until `cp_storage_locations.purged_at` is non-null, then delete the tenant's
storage account using the external infrastructure control plane. This repository
does not delete Azure accounts. Do not delete a shared install fallback account;
its ownership/placement must first be resolved externally. Retrying the offboarding
status call deduplicates live work and can enqueue another attempt if an older
worker left a failed job. After purge, late billing remains acceptable but content
writes remain fenced. Offboarding never reactivates the tenant.

## Development adapter

`scripts/multi-tenant/control-plane.mjs` accepts a JSON object with a nonempty
`tenants` array. Each tenant accepts tenantId, displayName, region, stamp, storage
(account/container), entitlements, secretRefs, groupPolicies, enterpriseRoleSource,
members, identitySources and status. It applies all tenants in one transaction
using only the functions above. Set `CONTROL_PLANE_DATABASE_URL` from secure
operator configuration; legacy `DATABASE_URL` is accepted as a fallback. The CLI
verifies `current_user = control_plane`.

The module exports `applyTenantConfiguration(db, config)` for local smoke tests
and `localUserId(email)`. Development members may supply email instead of userId;
the email is normalised and hashed exactly as the real local-login route does.
This convenience creates no identity provider account and implements no commercial
onboarding flow. Production identities use their verified provider user IDs.

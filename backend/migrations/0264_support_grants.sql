-- Consented support access to one conversation (docs/prd/support-access).
--
-- A grant lets an Altien support agent holding its credential read one
-- conversation until the expiry the user chose. The backend's support-access
-- module owns the lifecycle; this table only stores it. The credential is
-- stored as a SHA-256 hash, never in clear. Expiry is decided by the server
-- clock against expires_at on every call, so an "active" row past its expiry
-- is already refused.
--
-- Self-contained by design (spec: user story 32): dropping this table and the
-- module removes the feature.
create table public.support_grants (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null default app.tenant_id_default() references public.tenants(tenant_id),
  user_id text not null,
  chat_id uuid not null,
  -- The support copy (issue 003) and the operator request (issue 007) fill these.
  support_chat_id uuid,
  operator_id text check (char_length(operator_id) <= 200),
  operator_name text check (char_length(operator_name) <= 200),
  ticket_ref text check (char_length(ticket_ref) <= 200),
  reason text check (char_length(reason) <= 2000),
  status text not null default 'pending'
    check (status in ('pending', 'active', 'declined', 'revoked', 'expired')),
  requested_at timestamptz not null default now(),
  approved_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by text check (char_length(revoked_by) <= 200),
  credential_hash text unique check (credential_hash ~ '^[0-9a-f]{64}$'),
  constraint support_grants_active_expiry check (status <> 'active' or expires_at is not null),
  constraint support_grants_chat_fkey foreign key (tenant_id, chat_id)
    references public.chats(tenant_id, id) on delete cascade
);
create index support_grants_chat_idx on public.support_grants(tenant_id, chat_id);
create index support_grants_user_idx on public.support_grants(tenant_id, user_id, requested_at desc);

select app.enable_tenant_rls('public.support_grants');
create trigger tenant_offboarding_fence before insert or update on public.support_grants
  for each row execute function app.reject_offboarded_write();

revoke all on public.support_grants
  from public, web_anon, authenticated, tenant_app, tenant_definer, control_plane;
grant select, insert(user_id, chat_id, status),
  update(status, approved_at, expires_at, credential_hash, revoked_at, revoked_by)
  on public.support_grants to tenant_app;
grant all on public.support_grants to service_role;

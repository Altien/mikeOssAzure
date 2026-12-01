create table public.tenant_model_catalog (
  tenant_id text not null references public.tenants(tenant_id) on delete cascade,
  provider text not null check (btrim(provider) <> ''),
  model_id text not null check (btrim(model_id) <> ''),
  label text not null check (btrim(label) <> ''),
  read_at timestamptz not null,
  primary key (tenant_id, provider, model_id)
);
select app.enable_tenant_rls('public.tenant_model_catalog');
revoke all on public.tenant_model_catalog from public, web_anon, authenticated, tenant_app, tenant_definer, service_role, control_plane;
grant select on public.tenant_model_catalog to tenant_app, service_role;
grant insert, delete on public.tenant_model_catalog to service_role;

create view public.cp_tenant_models with (security_barrier=true) as
  select tenant_id, provider, model_id, label, read_at from public.tenant_model_catalog;
do $$ declare v_had boolean := has_schema_privilege('service_role', 'public', 'CREATE'); begin
  grant create on schema public to service_role;
  alter view public.cp_tenant_models owner to service_role;
  if not v_had then revoke create on schema public from service_role; end if;
end $$;
revoke all on public.cp_tenant_models from public, web_anon, authenticated, tenant_app, tenant_definer;
grant select on public.cp_tenant_models to control_plane;

create table public.tenant_model_refreshes (
  tenant_id text primary key references public.tenants(tenant_id) on delete cascade,
  requested_at timestamptz not null default clock_timestamp(),
  attempted_at timestamptz,
  lease_until timestamptz
);
select app.enable_tenant_rls('public.tenant_model_refreshes');
revoke all on public.tenant_model_refreshes from public, web_anon, authenticated, tenant_app, tenant_definer, service_role, control_plane;
grant select, insert, update on public.tenant_model_refreshes to service_role;

create function public.cp_request_model_refresh(p_tenant_id text)
returns void language sql security definer set search_path = pg_catalog, pg_temp as $$
  insert into public.tenant_model_refreshes (tenant_id)
    select tenant_id from public.tenants where tenant_id = p_tenant_id and status = 'active'
  on conflict (tenant_id) do update set requested_at = clock_timestamp();
$$;
do $$ declare v_had boolean := has_schema_privilege('service_role', 'public', 'CREATE'); begin
  grant create on schema public to service_role;
  alter function public.cp_request_model_refresh(text) owner to service_role;
  if not v_had then revoke create on schema public from service_role; end if;
end $$;
revoke all on function public.cp_request_model_refresh(text)
  from public, web_anon, authenticated, tenant_app, tenant_definer;
grant execute on function public.cp_request_model_refresh(text) to control_plane, service_role;

create function app.request_models_on_secret_change()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' or new.secret_refs is distinct from old.secret_refs then
    perform public.cp_request_model_refresh(new.tenant_id);
  end if;
  return new;
end $$;
revoke all on function app.request_models_on_secret_change()
  from public, web_anon, authenticated, tenant_app, tenant_definer, control_plane;
create trigger request_models_on_secret_change
  after insert or update of secret_refs on public.tenant_settings
  for each row execute function app.request_models_on_secret_change();

-- Claim one tenant once per day, or after an explicit request. A lease fences
-- overlapping replicas and allows another explicit request to survive a read.
create function public.claim_tenant_model_refresh(p_tenant_id text)
returns timestamptz language sql set search_path = pg_catalog, pg_temp as $$
  insert into public.tenant_model_refreshes as r (tenant_id, requested_at, attempted_at, lease_until)
    select tenant_id, '-infinity', clock_timestamp(), clock_timestamp() + interval '3 minutes'
    from public.tenants where tenant_id = p_tenant_id and status = 'active'
  on conflict (tenant_id) do update
    set attempted_at = clock_timestamp(), lease_until = clock_timestamp() + interval '3 minutes'
    where (r.lease_until is null or r.lease_until <= clock_timestamp())
      and (r.attempted_at is null or r.requested_at > r.attempted_at
        or r.attempted_at <= clock_timestamp() - interval '1 day')
  returning attempted_at;
$$;
revoke all on function public.claim_tenant_model_refresh(text)
  from public, web_anon, authenticated, tenant_app, tenant_definer, control_plane;
grant execute on function public.claim_tenant_model_refresh(text) to service_role;

create function public.finish_tenant_model_refresh(p_tenant_id text, p_attempted_at timestamptz, p_models jsonb)
returns void language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  update public.tenant_model_refreshes set lease_until = null
    where tenant_id = p_tenant_id and attempted_at = p_attempted_at;
  if not found or p_models is null then return; end if;
  delete from public.tenant_model_catalog where tenant_id = p_tenant_id;
  insert into public.tenant_model_catalog (tenant_id, provider, model_id, label, read_at)
    select distinct on (provider, model_id) p_tenant_id, provider, model_id, label, p_attempted_at
    from jsonb_to_recordset(p_models) as models(provider text, model_id text, label text)
    order by provider, model_id, label;
end $$;
revoke all on function public.finish_tenant_model_refresh(text,timestamptz,jsonb)
  from public, web_anon, authenticated, tenant_app, tenant_definer, control_plane;
grant execute on function public.finish_tenant_model_refresh(text,timestamptz,jsonb) to service_role;

do $$ declare v_old text; v_new text; begin
  select pg_get_functiondef('app.control_plane_gaps()'::regprocedure) into v_old;
  v_new := replace(v_old, '''public.cp_models''::regclass,',
    '''public.cp_tenant_models''::regclass,''public.cp_models''::regclass,');
  v_new := replace(v_new, '''public.cp_set_entitlements(text,jsonb)''::regprocedure,',
    '''public.cp_request_model_refresh(text)''::regprocedure,''public.cp_set_entitlements(text,jsonb)''::regprocedure,');
  if v_new = v_old then raise exception 'control-plane catalogue anchors not found'; end if;
  execute v_new;
end $$;

do $$ declare v_old text; v_new text; begin
  select pg_get_functiondef('app.tenant_rls_gaps()'::regprocedure) into v_old;
  v_new := replace(v_old, '''cp_set_secret_refs'',',
    '''cp_request_model_refresh'',''cp_set_secret_refs'',');
  if v_new = v_old then raise exception 'tenant RLS catalogue anchor not found'; end if;
  execute v_new;
end $$;

do $$ declare v_gaps text; begin
  select string_agg(object || ': ' || problem, '; ') into v_gaps
    from (select * from app.tenant_rls_gaps() union all select * from app.control_plane_gaps()) g;
  if v_gaps is not null then raise exception 'tenant model catalogue: %', v_gaps; end if;
end $$;
notify pgrst, 'reload schema';

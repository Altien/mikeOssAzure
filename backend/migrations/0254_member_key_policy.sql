alter table public.tenant_settings
  add column member_key_policies jsonb not null default '{}' check (jsonb_typeof(member_key_policies) = 'object'),
  add column install_member_key_models jsonb not null default '{}' check (jsonb_typeof(install_member_key_models) = 'object');

create function app.valid_member_key_policies(p_policies jsonb)
returns boolean language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when jsonb_typeof(p_policies) = 'object' then not exists (
    select 1 from jsonb_each_text(p_policies) as policy(provider, mode)
    where provider not in ('claude','gemini','openai','mistral','kimi','xai','zai','deepseek','cohere','openrouter','vercel','opencode-go')
      or mode is null or mode not in ('off','listed','any')
  ) else false end;
$$;
revoke all on function app.valid_member_key_policies(jsonb) from public, web_anon, authenticated, tenant_app, tenant_definer, control_plane;
grant execute on function app.valid_member_key_policies(jsonb) to service_role;

-- Keep the existing entitlement signature, budget validation and grants.
do $$ declare v_old text; v_new text; begin
  select pg_get_functiondef('public.cp_set_entitlements(text,jsonb)'::regprocedure) into v_old;
  v_new := replace(v_old, '''memberKeyModels'',''enabledConnectors'',''featureFlags''',
    '''memberKeyModels'',''memberKeyPolicies'',''enabledConnectors'',''featureFlags''');
  if v_new = v_old then raise exception 'entitlement fields anchor not found'; end if;
  v_old := v_new;
  v_new := replace(v_new, '  perform 1 from public.tenants', $policy$
  if p_entitlements ? 'memberKeyPolicies'
    and not app.valid_member_key_policies(p_entitlements->'memberKeyPolicies') then
    raise exception using errcode='22023', message='Invalid member key policy';
  end if;
  perform 1 from public.tenants$policy$);
  if v_new = v_old then raise exception 'entitlement validation anchor not found'; end if;
  v_old := v_new;
  v_new := replace(v_new, '    member_key_models=case', $policy$
    member_key_policies=case when p_entitlements?'memberKeyPolicies'
      then p_entitlements->'memberKeyPolicies' else member_key_policies end,
    member_key_models=case$policy$);
  if v_new = v_old then raise exception 'entitlement update anchor not found'; end if;
  execute v_new;
end $$;

-- The authenticated Mike service checks the Marketplace administrator's role.
-- Replace only this provider's entry so simultaneous edits do not lose data.
create function public.set_install_member_key_policy(p_tenant_id text, p_provider text, p_mode text, p_models text[])
returns void language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if p_provider is null or not app.valid_member_key_policies(jsonb_build_object(p_provider, p_mode))
    or cardinality(p_models) > 50
    or exists (select 1 from unnest(p_models) model_id where model_id is null or model_id !~ '^[^[:space:]]{1,220}$') then
    raise exception using errcode='22023', message='Invalid member key policy';
  end if;
  perform 1 from public.tenants where tenant_id = p_tenant_id and status = 'active' for update;
  if not found then raise exception using errcode='23503', message='Active tenant not found'; end if;
  insert into public.tenant_settings(tenant_id) values(p_tenant_id) on conflict do nothing;
  update public.tenant_settings set
    member_key_policies = jsonb_set(member_key_policies, array[p_provider], to_jsonb(p_mode)),
    install_member_key_models = case when p_models is null then install_member_key_models
      else jsonb_set(install_member_key_models, array[p_provider], to_jsonb(p_models)) end,
    updated_at = now()
    where tenant_id = p_tenant_id;
end $$;
revoke all on function public.set_install_member_key_policy(text,text,text,text[])
  from public, web_anon, authenticated, tenant_app, tenant_definer, control_plane;
grant execute on function public.set_install_member_key_policy(text,text,text,text[]) to service_role;

do $$ declare v_gaps text; begin
  select string_agg(object || ': ' || problem, '; ') into v_gaps
    from (select * from app.tenant_rls_gaps() union all select * from app.control_plane_gaps()) g;
  if v_gaps is not null then raise exception 'member key policy: %', v_gaps; end if;
end $$;
notify pgrst, 'reload schema';

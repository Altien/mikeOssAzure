-- A member's choices are valid for the credential version that listed them.
-- Existing shared selections have no credential version.
alter table public.user_api_keys alter column user_id type text using user_id::text;
alter table public.user_router_models add column member_key_iv text;

create function public.replace_member_router_models(
  p_user_id text, p_router text, p_model_ids text[], p_key_iv text
) returns boolean language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if p_user_id is distinct from nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub', '') then
    return false;
  end if;
  perform 1 from public.tenant_settings
    where tenant_id = app.current_tenant_id() and member_key_policies->>p_router in ('listed', 'any');
  if not found then return false; end if;

  perform 1 from public.user_api_keys
    where tenant_id = app.current_tenant_id() and user_id = p_user_id and provider = p_router and iv = p_key_iv
    for update;
  if not found then return false; end if;

  perform public.replace_user_router_models(p_user_id, p_router, p_model_ids);
  update public.user_router_models set member_key_iv = p_key_iv
    where tenant_id = app.current_tenant_id() and user_id = p_user_id and router = p_router;
  return true;
end $$;
revoke all on function public.replace_member_router_models(text,text,text[],text)
  from public, web_anon, authenticated, tenant_definer, control_plane;
grant execute on function public.replace_member_router_models(text,text,text[],text) to tenant_app, service_role;

notify pgrst, 'reload schema';

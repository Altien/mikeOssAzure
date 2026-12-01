create table public.project_prompts (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null default app.tenant_id_default() references public.tenants(tenant_id),
  owner_type text not null default 'project' check (owner_type = 'project'),
  project_id uuid not null,
  title text not null check (char_length(btrim(title)) between 1 and 200),
  body text not null check (char_length(body) between 1 and 100000 and btrim(body) <> ''),
  position integer not null check (position >= 0),
  created_by text,
  created_at timestamptz not null default date_trunc('milliseconds', now()),
  updated_at timestamptz not null default date_trunc('milliseconds', now()),
  constraint project_prompts_project_fkey foreign key (tenant_id, project_id)
    references public.projects(tenant_id, id) on delete cascade
);

create index project_prompts_order_idx on public.project_prompts(tenant_id, project_id, position, id);
create index project_prompts_creator_idx on public.project_prompts(tenant_id, created_by) where created_by is not null;
select app.enable_tenant_rls('public.project_prompts');
create trigger tenant_offboarding_fence before insert or update on public.project_prompts
  for each row execute function app.reject_offboarded_write();

revoke all on public.project_prompts from public, web_anon, authenticated;
grant select, insert, update, delete on public.project_prompts to tenant_app, service_role;

-- Profile IDs are UUIDs today, while actor IDs on prompts are text. Account
-- erasure removes attribution and preserves prompts in surviving projects.
create function app.clear_deleted_profile_prompt_attribution() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  update public.project_prompts set created_by = null
    where tenant_id = old.tenant_id and created_by = old.user_id::text;
  return old;
end;
$$;
revoke all on function app.clear_deleted_profile_prompt_attribution()
  from public, web_anon, authenticated;
create trigger clear_deleted_profile_prompt_attribution after delete on public.user_profiles
  for each row execute function app.clear_deleted_profile_prompt_attribution();

-- The reference is historical, so removing a prompt does not erase which
-- prompt and revision a member started a saved chat message from.
alter table public.chat_messages
  add column prompt_id uuid,
  add column prompt_updated_at timestamptz,
  add constraint chat_messages_prompt_provenance_check check (
    (prompt_id is null and prompt_updated_at is null) or
    (role = 'user' and prompt_id is not null)
  ) not valid;

-- Create, delete and reorder share the project row lock, so a stale list
-- cannot silently reorder only part of the library during another edit.
-- This runs as the caller under tenant RLS. Only the authorized backend
-- invokes it after checking the actor's project access.
create function public.mutate_project_prompts(
  p_project_id uuid,
  p_action text,
  p_actor_id text,
  p_prompt_id uuid default null,
  p_title text default null,
  p_body text default null,
  p_order uuid[] default null
) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_tenant text;
  v_count integer;
  v_prompt public.project_prompts;
  v_order jsonb;
begin
  select p.tenant_id into v_tenant from public.projects p
    where p.id = p_project_id and p.tenant_id = app.tenant_id_default()
      and p.archived_at is null
    for no key update;
  if not found then return null; end if;

  case p_action
    when 'create' then
      insert into public.project_prompts (tenant_id, project_id, title, body, position, created_by)
        select v_tenant, p_project_id, p_title, p_body, coalesce(max(prompt.position) + 1, 0), p_actor_id
        from public.project_prompts prompt where prompt.tenant_id = v_tenant and prompt.project_id = p_project_id
        returning * into v_prompt;
    when 'update' then
      update public.project_prompts prompt set title = p_title, body = p_body,
        updated_at = case when (prompt.title, prompt.body) is distinct from (p_title, p_body)
          then greatest(date_trunc('milliseconds', clock_timestamp()), prompt.updated_at + interval '1 millisecond')
          else prompt.updated_at end
        where prompt.tenant_id = v_tenant and prompt.project_id = p_project_id and prompt.id = p_prompt_id
        returning * into v_prompt;
    when 'delete' then
      delete from public.project_prompts prompt
        where prompt.tenant_id = v_tenant and prompt.project_id = p_project_id and prompt.id = p_prompt_id
        returning * into v_prompt;
    when 'reorder' then
      select count(*) into v_count from public.project_prompts prompt
        where prompt.tenant_id = v_tenant and prompt.project_id = p_project_id;
      if cardinality(p_order) is distinct from v_count or v_count <> (
        select count(*) from public.project_prompts prompt
          where prompt.tenant_id = v_tenant and prompt.project_id = p_project_id and prompt.id = any(p_order)
      ) then
        raise exception using errcode = '22023', message = 'Project prompt order changed';
      end if;

      update public.project_prompts prompt set position = requested.ordinality - 1
        from unnest(p_order) with ordinality as requested(id, ordinality)
        where prompt.tenant_id = v_tenant and prompt.project_id = p_project_id and prompt.id = requested.id
          and prompt.position <> requested.ordinality - 1;
      select coalesce(jsonb_agg(to_jsonb(prompt) order by prompt.position), '[]'::jsonb)
        into v_order from public.project_prompts prompt
        where prompt.tenant_id = v_tenant and prompt.project_id = p_project_id;
      return v_order;
    else
      raise exception using errcode = '22023', message = 'Unknown project prompt action';
  end case;
  if v_prompt.id is null then return null; end if;
  return to_jsonb(v_prompt);
end;
$$;

revoke all on function public.mutate_project_prompts(uuid, text, text, uuid, text, text, uuid[])
  from public, web_anon, authenticated;
grant execute on function public.mutate_project_prompts(uuid, text, text, uuid, text, text, uuid[])
  to tenant_app, service_role;

notify pgrst, 'reload schema';

-- Project grouping labels are first-class project metadata. The tenant-aware
-- parent key is supplied by 0177; it prevents a label from referencing a
-- project in another tenant even on maintenance connections that bypass RLS.
create table public.project_labels (
  tenant_id text not null default app.tenant_id_default() references public.tenants (tenant_id),
  project_id uuid not null,
  dimension text not null check (dimension ~ '^[a-z][a-z0-9_]{0,39}$'),
  value text not null check (char_length(value) <= 120 and value ~ '[^[:space:]]' and value = btrim(value)),
  primary key (tenant_id, project_id, dimension, value),
  foreign key (tenant_id, project_id) references public.projects (tenant_id, id) on delete cascade
);

create unique index project_labels_case_insensitive_value
  on public.project_labels (tenant_id, project_id, dimension, lower(value));

select app.enable_tenant_rls('public.project_labels');
create trigger tenant_offboarding_fence before insert or update on public.project_labels
  for each row execute function app.reject_offboarded_write();
revoke all on public.project_labels from public, web_anon, authenticated, tenant_app;
grant select, insert, delete on public.project_labels to tenant_app, service_role;

-- The caller supplies only fields that changed. Authorize and lock the
-- project before replacing labels so retries and concurrent saves cannot
-- leave a mixture of two label sets. The metadata patch shares this
-- transaction, including when it changes the project's visibility.
create function public.set_project_labels(
  p_project_id uuid,
  p_user_id text,
  p_user_email text,
  p_labels jsonb,
  p_project_updates jsonb default '{}'::jsonb
)
returns table (project_data jsonb, labels jsonb)
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
declare
  project public.projects;
begin
  select p.* into project from public.projects p
  where p.id = p_project_id and p.tenant_id = app.current_tenant_id()
  for no key update;
  if not found or public.project_access_role(
    project.id, project.user_id, project.org_id, p_user_id, p_user_email
  ) is distinct from 'owner' then
    return;
  end if;

  if jsonb_typeof(p_labels) is distinct from 'array' then
    raise exception using errcode = '22023', message = 'Project labels must be an array';
  end if;
  if jsonb_array_length(p_labels) > 100 then
    raise exception using errcode = '22023', message = 'A project supports up to 100 grouping labels';
  end if;

  delete from public.project_labels l
  where l.tenant_id = project.tenant_id and l.project_id = project.id;

  insert into public.project_labels (tenant_id, project_id, dimension, value)
  select distinct on (label.dimension, lower(btrim(label.value)))
    project.tenant_id, project.id, label.dimension, btrim(label.value)
  from jsonb_array_elements(p_labels) with ordinality as entry(item, position)
  cross join lateral jsonb_to_record(entry.item) as label(dimension text, value text)
  order by label.dimension, lower(btrim(label.value)), entry.position;

  update public.projects p
  set name = case when p_project_updates ? 'name' then p_project_updates->>'name' else p.name end,
      cm_number = case when p_project_updates ? 'cm_number' then p_project_updates->>'cm_number' else p.cm_number end,
      practice = case when p_project_updates ? 'practice' then p_project_updates->>'practice' else p.practice end,
      visibility = coalesce(p_project_updates->>'visibility', p.visibility),
      updated_at = now()
  where p.tenant_id = project.tenant_id and p.id = project.id
  returning p.* into project;
  return query
  select to_jsonb(project), coalesce(jsonb_agg(jsonb_build_object('dimension', l.dimension, 'value', l.value)
    order by l.dimension, l.value), '[]'::jsonb)
  from public.project_labels l
  where l.tenant_id = project.tenant_id and l.project_id = project.id;
end;
$$;

-- Both the paginated list and the bulk ID list use the same predicates.
-- Grouping filters are ANDed across dimensions; a legacy practice is an
-- additional way to match the practice-area selection.
create function app.project_matches_grouping_labels(
  p_tenant_id text,
  p_project_id uuid,
  p_legacy_practice text,
  p_practice text,
  p_label_filters jsonb
)
returns boolean
language sql
stable
set search_path = pg_catalog, pg_temp
as $$
  select not exists (
    select 1
    from jsonb_each_text(coalesce(p_label_filters, '{}'::jsonb)
      || case when p_practice is null then '{}'::jsonb
              else jsonb_build_object('practice_area', p_practice) end
    ) as selection(dimension, value)
    where not (
      (selection.dimension = 'practice_area' and lower(btrim(coalesce(p_legacy_practice, ''))) = lower(selection.value))
      or exists (
        select 1 from public.project_labels l
        where l.tenant_id = p_tenant_id and l.project_id = p_project_id
          and l.dimension = selection.dimension and lower(l.value) = lower(selection.value)
      )
    )
  );
$$;

-- Extend the paginated RPCs while preserving their positional arguments and
-- defaults, the 0230 page-first count plan and the 0210 access/scope rules.
-- The separate, unpaginated two-argument overview still serves older pickers.
drop function public.get_projects_overview(text, text, text, integer, integer, text, text, text, text, text, text, boolean);
drop function public.get_project_ids_overview(text, text, text, text, text, text, integer, integer, text);
drop function public.get_project_filter_options(text, text, text);


create function public.get_projects_overview(
  p_user_id text,
  p_user_email text,
  p_scope text,
  p_limit integer,
  p_offset integer,
  p_search_term text,
  p_sort_key text,
  p_sort_direction text,
  p_practice text,
  p_owner_user_id text,
  p_workspace text default null,
  p_participating_only boolean default false,
  p_label_filters jsonb default '{}'::jsonb
)
returns table (
  id uuid,
  user_id text,
  org_id uuid,
  access_scope text,
  organization_name text,
  name text,
  cm_number text,
  practice text,
  created_at timestamptz,
  updated_at timestamptz,
  is_owner boolean,
  owner_display_name text,
  owner_email text,
  access_role text,
  document_count integer,
  chat_count integer,
  review_count integer,
  labels jsonb
)
language sql
stable
set search_path=public,pg_temp
as $$
  with visible_projects as (
    select p.*, access.role as list_access_role
    from public.project_list_access(p_user_id,p_user_email,p_workspace) access
    join public.projects p on p.id=access.project_id
    where (
        p_participating_only is not true
        or p.user_id = p_user_id
        or (p.org_id is null and exists (
          select 1 from public.project_access_grants participation
          where participation.project_id=p.id and participation.email=lower(trim(p_user_email))
        ))
        or (p.org_id is not null and exists (
          select 1 from public.project_org_access_overrides participation
          where participation.project_id=p.id
            and participation.user_id=(case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
            and participation.role in ('owner','editor','viewer')
        ))
      )
      and public.workspace_matches(p_workspace, p.org_id)
      and (
        coalesce(p_scope, 'all') = 'all'
        or (p_scope = 'mine' and p.user_id = p_user_id)
        or (p_scope = 'shared' and (p.user_id is null or p.user_id::text <> p_user_id))
        or (
          p_scope = 'collaborative'
          and (
            p.user_id is null
            or p.user_id::text <> p_user_id
            or public.project_access_scope(p.id, p.org_id, p.visibility) <> 'private'
          )
        )
        or (
          p_scope = 'private'
          and p.user_id = p_user_id
          and public.project_access_scope(p.id, p.org_id, p.visibility) = 'private'
        )
        -- The Public and Private tabs: public is open to the whole
        -- organization; everything else, shared with individuals or not, is
        -- private.
        or (
          p_scope = 'public'
          and public.project_access_scope(p.id, p.org_id, p.visibility) = 'organization'
        )
        or (
          p_scope = 'nonpublic'
          and public.project_access_scope(p.id, p.org_id, p.visibility) <> 'organization'
        )
      )
      and (
        p_search_term is null
        or p_search_term = ''
        or lower(coalesce(p.name, '')) like
          '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
          escape '\'
        or lower(coalesce(p.cm_number, '')) like
          '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
          escape '\'
        or lower(coalesce(p.practice, '')) like
          '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
          escape '\'
      )
      and case when p_practice is null and p_label_filters = '{}'::jsonb then true
        else app.project_matches_grouping_labels(p.tenant_id, p.id, p.practice, p_practice, p_label_filters)
      end
      and (p_owner_user_id is null or p.user_id = p_owner_user_id)
  ),
  -- Page first. Counts are computed for every visible project only when the
  -- caller sorts by one (it orders the whole list); otherwise only for the
  -- page's rows. CASE evaluates a count subquery only when its key is chosen.
  page as materialized (
    select * from (
      select vp.*,
        case when p_sort_key = 'files' then (select count(*)::integer from public.documents d where d.project_id = vp.id) end as sort_document_count,
        case when p_sort_key = 'chats' then (select count(*)::integer from public.chats c where c.project_id = vp.id) end as sort_chat_count,
        case when p_sort_key = 'reviews' then (select count(*)::integer from public.tabular_reviews tr where tr.project_id = vp.id) end as sort_review_count
      from visible_projects vp
    ) vp
    order by
    case when p_sort_key = 'name' and p_sort_direction = 'asc' then lower(coalesce(vp.name, '')) else null end asc,
    case when p_sort_key = 'name' and p_sort_direction = 'desc' then lower(coalesce(vp.name, '')) else null end desc,
    case when p_sort_key = 'cm' and p_sort_direction = 'asc' then lower(coalesce(vp.cm_number, '')) else null end asc,
    case when p_sort_key = 'cm' and p_sort_direction = 'desc' then lower(coalesce(vp.cm_number, '')) else null end desc,
    case when p_sort_key = 'files' and p_sort_direction = 'asc' then vp.sort_document_count else null end asc,
    case when p_sort_key = 'files' and p_sort_direction = 'desc' then vp.sort_document_count else null end desc,
    case when p_sort_key = 'chats' and p_sort_direction = 'asc' then vp.sort_chat_count else null end asc,
    case when p_sort_key = 'chats' and p_sort_direction = 'desc' then vp.sort_chat_count else null end desc,
    case when p_sort_key = 'reviews' and p_sort_direction = 'asc' then vp.sort_review_count else null end asc,
    case when p_sort_key = 'reviews' and p_sort_direction = 'desc' then vp.sort_review_count else null end desc,
    case when p_sort_key = 'created' and p_sort_direction = 'asc' then vp.created_at else null end asc,
    case when p_sort_key = 'created' and p_sort_direction = 'desc' then vp.created_at else null end desc,
    case when p_sort_key = 'updated' and p_sort_direction = 'asc' then vp.updated_at else null end asc,
    case when p_sort_key = 'updated' and p_sort_direction = 'desc' then vp.updated_at else null end desc,
    vp.created_at desc,
    vp.id asc
    limit greatest(coalesce(p_limit, 20), 1)
    offset greatest(coalesce(p_offset, 0), 0)
  )
  select
    vp.id,
    vp.user_id::text as user_id,
    vp.org_id,
    public.project_access_scope(vp.id, vp.org_id, vp.visibility) as access_scope,
    (
      select nullif(trim(o.name), '')
      from public.organizations o
      where o.id = vp.org_id
    ) as organization_name,
    vp.name,
    vp.cm_number,
    vp.practice,
    vp.created_at,
    vp.updated_at,
    coalesce(vp.user_id = p_user_id, false) as is_owner,
    nullif(trim(up.display_name), '') as owner_display_name,
    -- Populated at last. The column has always been declared and always
    -- returned NULL, so the UI's "ask the project admin" line had no address
    -- to render and silently collapsed to nothing.
    up.email as owner_email,
    vp.list_access_role as access_role,
    coalesce(vp.sort_document_count, (select count(*)::integer from public.documents d where d.project_id = vp.id)) as document_count,
    coalesce(vp.sort_chat_count, (select count(*)::integer from public.chats c where c.project_id = vp.id)) as chat_count,
    coalesce(vp.sort_review_count, (select count(*)::integer from public.tabular_reviews tr where tr.project_id = vp.id)) as review_count,
    (
      select coalesce(jsonb_agg(jsonb_build_object('dimension', l.dimension, 'value', l.value)
        order by l.dimension, l.value), '[]'::jsonb)
      from public.project_labels l
      where l.tenant_id = vp.tenant_id and l.project_id = vp.id
    ) as labels
  from page vp
  left join public.user_profiles up
    on up.user_id::text = vp.user_id
  order by
    case when p_sort_key = 'name' and p_sort_direction = 'asc' then lower(coalesce(vp.name, '')) else null end asc,
    case when p_sort_key = 'name' and p_sort_direction = 'desc' then lower(coalesce(vp.name, '')) else null end desc,
    case when p_sort_key = 'cm' and p_sort_direction = 'asc' then lower(coalesce(vp.cm_number, '')) else null end asc,
    case when p_sort_key = 'cm' and p_sort_direction = 'desc' then lower(coalesce(vp.cm_number, '')) else null end desc,
    case when p_sort_key = 'files' and p_sort_direction = 'asc' then vp.sort_document_count else null end asc,
    case when p_sort_key = 'files' and p_sort_direction = 'desc' then vp.sort_document_count else null end desc,
    case when p_sort_key = 'chats' and p_sort_direction = 'asc' then vp.sort_chat_count else null end asc,
    case when p_sort_key = 'chats' and p_sort_direction = 'desc' then vp.sort_chat_count else null end desc,
    case when p_sort_key = 'reviews' and p_sort_direction = 'asc' then vp.sort_review_count else null end asc,
    case when p_sort_key = 'reviews' and p_sort_direction = 'desc' then vp.sort_review_count else null end desc,
    case when p_sort_key = 'created' and p_sort_direction = 'asc' then vp.created_at else null end asc,
    case when p_sort_key = 'created' and p_sort_direction = 'desc' then vp.created_at else null end desc,
    case when p_sort_key = 'updated' and p_sort_direction = 'asc' then vp.updated_at else null end asc,
    case when p_sort_key = 'updated' and p_sort_direction = 'desc' then vp.updated_at else null end desc,
    vp.created_at desc,
    vp.id asc;
$$;

create function public.get_project_ids_overview(
  p_user_id text,
  p_user_email text,
  p_scope text,
  p_search_term text,
  p_practice text,
  p_owner_user_id text,
  p_limit integer,
  p_offset integer,
  p_workspace text default null,
  p_label_filters jsonb default '{}'::jsonb
)
returns table (
  id uuid,
  user_id text
)
language sql
stable
set search_path=public,pg_temp
as $$
  select p.id, p.user_id::text as user_id
  from public.project_list_access(p_user_id,p_user_email,p_workspace) access
    join public.projects p on p.id=access.project_id
  where true
    and public.workspace_matches(p_workspace, p.org_id)
    and (
      coalesce(p_scope, 'all') = 'all'
      or (p_scope = 'mine' and p.user_id = p_user_id)
      or (p_scope = 'shared' and (p.user_id is null or p.user_id::text <> p_user_id))
      or (
        p_scope = 'collaborative'
        and (
          p.user_id is null
          or p.user_id::text <> p_user_id
          or public.project_access_scope(p.id, p.org_id, p.visibility) <> 'private'
        )
      )
      or (
        p_scope = 'private'
        and p.user_id = p_user_id
        and public.project_access_scope(p.id, p.org_id, p.visibility) = 'private'
      )
      -- The Public and Private tabs: public is open to the whole
      -- organization; everything else, shared with individuals or not, is
      -- private.
      or (
        p_scope = 'public'
        and public.project_access_scope(p.id, p.org_id, p.visibility) = 'organization'
      )
      or (
        p_scope = 'nonpublic'
        and public.project_access_scope(p.id, p.org_id, p.visibility) <> 'organization'
      )
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(coalesce(p.name, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
      or lower(coalesce(p.cm_number, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
      or lower(coalesce(p.practice, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
    )
    and case when p_practice is null and p_label_filters = '{}'::jsonb then true
      else app.project_matches_grouping_labels(p.tenant_id, p.id, p.practice, p_practice, p_label_filters)
    end
    and (p_owner_user_id is null or p.user_id = p_owner_user_id)
  order by p.created_at desc, p.id asc
  limit greatest(coalesce(p_limit, 1000), 1)
  offset greatest(coalesce(p_offset, 0), 0);
$$;

create function public.get_project_filter_options(
  p_user_id text,
  p_user_email text default null,
  p_workspace text default null,
  p_label_filters jsonb default '{}'::jsonb
)
returns table (practices text[], owners jsonb, label_options jsonb)
language sql
stable
set search_path=public,pg_temp
as $$
  with visible_projects as (
    select p.id, p.tenant_id, p.user_id, nullif(trim(p.practice), '') as practice
    from public.project_list_access(p_user_id,p_user_email,p_workspace) access
    join public.projects p on p.id=access.project_id
    where public.workspace_matches(p_workspace, p.org_id)
      and case when p_label_filters = '{}'::jsonb then true
        else app.project_matches_grouping_labels(p.tenant_id, p.id, p.practice, null, p_label_filters)
      end
  ),
  label_values as (
    select l.dimension, min(l.value collate "C") as value
    from visible_projects vp
      join public.project_labels l on l.tenant_id = vp.tenant_id and l.project_id = vp.id
    group by l.dimension, lower(l.value)
  ),
  practice_values as (
    select min(practice collate "C") as practice from (
      select vp.practice from visible_projects vp where vp.practice is not null
      union all
      select lv.value from label_values lv where lv.dimension = 'practice_area'
    ) practices
    group by lower(practice)
  ),
  distinct_owners as (
    -- NULL is not an owner. A project whose creator's account was deleted
    -- carries user_id = NULL (on delete set null), and emitting it here put
    -- an option with value null in the owner dropdown -- selecting which made
    -- `p_owner_user_id is null or ...` true for EVERY row, so the filter
    -- silently turned itself off instead of filtering.
    select distinct vp.user_id
    from visible_projects vp
    where vp.user_id is not null
  ),
  owner_options as (
    select
      o.user_id,
      case
        when o.user_id = p_user_id then 'Me'
        else coalesce(
          nullif(trim(up.display_name), ''),
          nullif(trim(up.email), ''),
          'Shared'
        )
      end as label
    from distinct_owners o
    left join public.user_profiles up
      on up.user_id::text = o.user_id
  )
  select
    coalesce(
      (select array_agg(practice order by practice) from practice_values),
      array[]::text[]
    ) as practices,
    coalesce(
      (select jsonb_agg(
          jsonb_build_object('value', user_id, 'label', label)
          order by label, user_id
       ) from owner_options),
      '[]'::jsonb
    ) as owners,
    coalesce(
      (select jsonb_object_agg(dimension, dimension_values) from (
        select dimension, jsonb_agg(value order by value) as dimension_values
        from label_values
        where dimension <> 'practice_area'
        group by dimension
      ) groups),
      '{}'::jsonb
    ) as label_options;
$$;


revoke all on function public.set_project_labels(uuid, text, text, jsonb, jsonb) from public, web_anon, authenticated;
revoke all on function app.project_matches_grouping_labels(text, uuid, text, text, jsonb) from public, web_anon, authenticated;
revoke all on function public.get_projects_overview(text, text, text, integer, integer, text, text, text, text, text, text, boolean, jsonb) from public, web_anon, authenticated;
revoke all on function public.get_project_ids_overview(text, text, text, text, text, text, integer, integer, text, jsonb) from public, web_anon, authenticated;
revoke all on function public.get_project_filter_options(text, text, text, jsonb) from public, web_anon, authenticated;
grant execute on function public.set_project_labels(uuid, text, text, jsonb, jsonb) to tenant_app, service_role;
grant execute on function app.project_matches_grouping_labels(text, uuid, text, text, jsonb) to tenant_app, service_role;
grant execute on function public.get_projects_overview(text, text, text, integer, integer, text, text, text, text, text, text, boolean, jsonb) to tenant_app, service_role;
grant execute on function public.get_project_ids_overview(text, text, text, text, text, text, integer, integer, text, jsonb) to tenant_app, service_role;
grant execute on function public.get_project_filter_options(text, text, text, jsonb) to tenant_app, service_role;

notify pgrst, 'reload schema';

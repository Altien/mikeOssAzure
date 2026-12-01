-- Resolve the same eligible versions for PostgreSQL search and the island's
-- allowlist. Parent placement wins over a document's own workspace stamp.
create function app.document_text_search_candidates(
  p_user_id text,p_user_email text,p_workspace text,p_scope text,
  p_project_id uuid,p_document_id uuid,p_version_id uuid
) returns table(document_id uuid,library_kind text,version_id uuid,version_number integer,
  filename text,file_type text,storage_path text,revision uuid,source jsonb,linked boolean)
language sql stable security invoker set search_path=public,pg_temp as $$
  with project_access as materialized (
    select public.project_access_role(p.id,p.user_id,p.org_id,p_user_id,p_user_email) is not null as allowed
    from public.projects p where p_scope='project' and p.id=p_project_id and p.tenant_id=app.tenant_id_default()
  )
  select d.id,d.library_kind::text,v.id,v.version_number,v.filename,v.file_type,v.storage_path,v.text_revision,
    case when p.demo_content_mode='linked' and p.project_kind='workspace' and p.org_id=d.org_id
      and v.demo_source->>'taskId'=p.demo_task_id
      and v.demo_source->'taskVersion'=to_jsonb(p.task_version) then v.demo_source end,
    v.demo_source is not null
  from public.documents d join public.document_versions v on v.document_id=d.id and v.tenant_id=d.tenant_id
  left join public.projects p on p.id=d.project_id and p.tenant_id=d.tenant_id
  left join public.workflows w on w.id=d.workflow_id and w.tenant_id=d.tenant_id
  where d.tenant_id=app.tenant_id_default() and d.archived_at is null and v.deleted_at is null
    and v.id=coalesce(p_version_id,d.current_version_id)
    and case
      when d.project_id is not null then p.id is not null
      when d.workflow_id is not null then w.id is not null
      else true
    end
    and public.workspace_matches(coalesce(p_workspace,'personal'),case
      when d.project_id is not null then p.org_id
      when d.workflow_id is not null then w.org_id
      else d.org_id
    end)
    and case p_scope
      when 'project' then d.project_id=p_project_id
      when 'library' then d.project_id is null and d.workflow_id is null and d.library_kind='file' and d.user_id=p_user_id
      when 'templates' then d.project_id is null and d.workflow_id is null and d.library_kind='template' and d.user_id=p_user_id
      when 'document' then d.id=p_document_id
      else false
    end
    and case when p_scope='project' then coalesce((select allowed from project_access),false)
      else public.document_text_access(d.id,p_user_id,p_user_email) end
$$;

-- Recheck the ordered allowlist after the outbound request, before returning
-- excerpts. Keep this check independent of the potentially large local text.
create function public.find_linked_document_text_candidates(
  p_user_id text,p_user_email text,p_workspace text,p_scope text,
  p_project_id uuid,p_document_id uuid,p_version_id uuid
) returns jsonb language sql stable security invoker set search_path=public,pg_temp as $$
  select coalesce(jsonb_agg(to_jsonb(e)-'linked' order by e.document_id,e.version_id),'[]'::jsonb)
  from app.document_text_search_candidates(p_user_id,p_user_email,p_workspace,p_scope,p_project_id,p_document_id,p_version_id) e
  where e.linked
$$;

-- The numeric offset traverses local matches, then linked matches. Preserve
-- the per-version primary-key probes from 0231 for coverage and phrase hits.
create or replace function public.find_document_text(
  p_user_id text,p_user_email text,p_workspace text,p_scope text,p_query text,
  p_project_id uuid default null,p_document_id uuid default null,p_version_id uuid default null,
  p_limit integer default 10,p_offset integer default 0
) returns jsonb language plpgsql stable security invoker set search_path=public,pg_temp as $$
declare result jsonb; page_limit integer:=least(greatest(coalesce(p_limit,10),1),20);
begin
  if p_scope is null or p_scope not in ('project','library','templates','document') or p_query is null
    or char_length(trim(p_query))<2 or char_length(p_query)>500
    or p_offset is null or p_offset<0 or p_offset>100000
    or (p_scope='project' and p_project_id is null)
    or (p_scope='document' and p_document_id is null)
    or (p_version_id is not null and p_scope<>'document') then
    raise exception 'Invalid document search' using errcode='22023';
  end if;
  with candidates as materialized (
    select * from app.document_text_search_candidates(p_user_id,p_user_email,p_workspace,p_scope,p_project_id,p_document_id,p_version_id)
  ), eligible as materialized (
    select * from candidates where not linked
  ), coverage as (
    select count(*) total_versions,
      count(*) filter(where t.status='ready') indexed_versions,
      count(*) filter(where t.status='failed') failed_versions,
      count(*) filter(where t.status is null or t.status in ('pending','processing')) pending_versions,
      count(*) filter(where t.status='ready' and t.textless_page_count>0) versions_needing_ocr
    from eligible e left join lateral (
      select item.status,item.textless_page_count from public.document_version_texts item
      where item.version_id=e.version_id and item.source_revision=e.revision and item.extractor_version=1
      offset 0
    ) t on true
  ), matching_versions as (
    select e.*
    from eligible e cross join lateral (
      select 1 from public.document_version_texts item
      where item.version_id=e.version_id and item.source_revision=e.revision
        and item.status='ready' and item.extractor_version=1
        and strpos(lower(item.text_content),lower(p_query))>0
      offset 0
    ) t
  ), hits as (
    select * from matching_versions order by document_id,version_id limit page_limit+1 offset p_offset
  ), page as (
    select h.*,t.text_content,strpos(lower(t.text_content),lower(p_query)) pos
    from (select * from hits order by document_id,version_id limit page_limit) h
    join public.document_version_texts t on t.version_id=h.version_id
      and t.source_revision=h.revision and t.extractor_version=1
  )
  select jsonb_build_object('coverage',(select to_jsonb(coverage) from coverage),
    'next_offset',case when (select count(*) from hits)>page_limit then p_offset+page_limit else null end,
    'linked_candidates',coalesce((select jsonb_agg(to_jsonb(c)-'linked' order by c.document_id,c.version_id)
      from candidates c where c.linked),'[]'::jsonb),
    'linked_offset',case when exists(select 1 from candidates where linked) and not exists(select 1 from hits)
      then greatest(p_offset-(select count(*) from matching_versions),0) else 0 end,
    'matches',coalesce((select jsonb_agg(jsonb_build_object(
      'document_id',document_id,'version_id',version_id,'version_number',version_number,
      'revision',revision,'filename',filename,'file_type',file_type,'storage_path',storage_path,
      'library_kind',library_kind,'start_char',pos-1,'end_char',pos-1+char_length(p_query),
      'excerpt_start_char',greatest(pos-161,0),
      'excerpt',substring(text_content from greatest(pos-160,1) for char_length(p_query)+320)
    ) order by document_id,version_id) from page),'[]'::jsonb)) into result;
  return result;
end;
$$;

create or replace function public.read_document_text(
  p_user_id text,p_user_email text,p_document_id uuid,p_version_id uuid,p_expected_storage_path text default null
) returns jsonb language sql stable security invoker set search_path=public,pg_temp as $$
  select jsonb_build_object('revision',v.text_revision,'status',coalesce(t.status,'pending'),
    'text',t.text_content,'textless_page_count',t.textless_page_count,'demo_source',v.demo_source)
  from public.document_versions v
  join public.documents d on d.id=v.document_id and d.tenant_id=v.tenant_id
  left join public.projects p on p.id=d.project_id and p.tenant_id=d.tenant_id
  left join public.document_version_texts t on v.demo_source is null
    and t.version_id=v.id and t.source_revision=v.text_revision and t.extractor_version=1
  where v.tenant_id=app.tenant_id_default() and v.id=p_version_id and v.document_id=p_document_id and v.deleted_at is null
    and (p_expected_storage_path is null or v.storage_path=p_expected_storage_path)
    and (v.demo_source is null or (p.demo_content_mode='linked' and p.project_kind='workspace' and p.org_id=d.org_id
      and v.demo_source->>'taskId'=p.demo_task_id
      and v.demo_source->'taskVersion'=to_jsonb(p.task_version)))
    and public.document_text_access(p_document_id,p_user_id,p_user_email)
$$;

revoke all on function app.document_text_search_candidates(text,text,text,text,uuid,uuid,uuid),
  public.find_linked_document_text_candidates(text,text,text,text,uuid,uuid,uuid)
  from public, web_anon, authenticated;
grant execute on function app.document_text_search_candidates(text,text,text,text,uuid,uuid,uuid),
  public.find_linked_document_text_candidates(text,text,text,text,uuid,uuid,uuid)
  to service_role, tenant_app;

notify pgrst,'reload schema';

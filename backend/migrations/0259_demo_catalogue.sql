create table public.demo_catalogue_organizations (
  tenant_id text not null default app.tenant_id_default() references public.tenants(tenant_id),
  org_id uuid not null,
  enabled boolean not null default false,
  primary key (tenant_id, org_id),
  foreign key (tenant_id, org_id) references public.organizations(tenant_id,id) on delete cascade
);

create table public.demo_catalogue_installation (
  tenant_id text primary key default app.tenant_id_default() references public.tenants(tenant_id),
  base_url text,
  encrypted_key text,
  key_iv text,
  key_tag text,
  check (num_nonnulls(encrypted_key, key_iv, key_tag) in (0,3))
);

create table public.demo_catalogue_starts (
  tenant_id text not null default app.tenant_id_default() references public.tenants(tenant_id),
  job_id uuid primary key,
  org_id uuid not null,
  user_id text not null,
  task_id text not null,
  task_version int not null check (task_version > 0),
  manifest_sha256 text not null,
  documents_total int not null check (documents_total between 0 and 5000),
  documents_done int not null default 0 check (documents_done between 0 and documents_total),
  project_id uuid,
  result jsonb,
  completed_at timestamptz,
  foreign key (tenant_id, org_id) references public.organizations(tenant_id,id) on delete cascade
);

do $$ declare rel text; begin
  foreach rel in array array['demo_catalogue_organizations','demo_catalogue_installation','demo_catalogue_starts'] loop
    perform app.enable_tenant_rls(format('public.%I', rel)::regclass);
    execute format('create trigger tenant_offboarding_fence before insert or update on public.%I for each row execute function app.reject_offboarded_write()', rel);
    execute format('revoke all on public.%I from public, web_anon, authenticated', rel);
    execute format('grant select, insert, update, delete on public.%I to service_role, tenant_app', rel);
  end loop;
end $$;

alter table public.projects add column demo_task_id text, add column task_version integer,
  add constraint projects_demo_task_version_check check (
    (demo_task_id is null and task_version is null) or
    (demo_task_id is not null and task_version is not null and task_version > 0)
  );

create function public.enqueue_demo_catalogue_start(p_org_id uuid, p_user_id text, p_user_email text,
  p_task_id text, p_task_version int, p_manifest_sha256 text, p_documents_total int) returns uuid
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare tenant text := app.tenant_id_default(); new_job uuid := gen_random_uuid();
begin
  if not exists(select 1 from public.demo_catalogue_organizations c
    join public.organizations o on o.tenant_id=c.tenant_id and o.id=c.org_id and o.deleted_at is null and o.kind <> 'personal'
    join public.org_members m on m.tenant_id=c.tenant_id and m.org_id=c.org_id and m.user_id::text=p_user_id
    where c.tenant_id=tenant and c.org_id=p_org_id and c.enabled)
  then return null; end if;
  insert into public.db_jobs(id,tenant_id,kind,payload,max_attempts)
    values(new_job,tenant,'demo_catalogue.start',jsonb_build_object('userId',p_user_id,'userEmail',p_user_email),3);
  insert into public.demo_catalogue_starts(tenant_id,job_id,org_id,user_id,task_id,task_version,manifest_sha256,documents_total)
    values(tenant,new_job,p_org_id,p_user_id,p_task_id,p_task_version,p_manifest_sha256,p_documents_total);
  return new_job;
end $$;

create function public.demo_catalogue_start_status(p_job_id uuid, p_org_id uuid, p_user_id text) returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('jobId',s.job_id,'documentsTotal',s.documents_total,'documentsDone',s.documents_done,
    'status',case when s.completed_at is not null then 'completed'
      when j.status='running' then 'preparing'
      when j.status='pending' then case when s.project_id is null then 'queued' else 'preparing' end
      else 'failed' end,
    'result',case when s.completed_at is not null then s.result else null end)
  from public.demo_catalogue_starts s left join public.db_jobs j
    on j.tenant_id=s.tenant_id and j.id=s.job_id and j.kind='demo_catalogue.start'
  where s.tenant_id=app.tenant_id_default() and s.job_id=p_job_id and s.org_id=p_org_id and s.user_id=p_user_id
    and exists(select 1 from public.org_members m join public.organizations o on o.tenant_id=m.tenant_id and o.id=m.org_id
      where m.tenant_id=s.tenant_id and m.org_id=s.org_id and m.user_id::text=p_user_id and o.deleted_at is null)
$$;

create function public.discard_failed_demo_catalogue_project(p_job_id uuid) returns void
language sql set search_path = pg_catalog, pg_temp as $$
  delete from public.projects p using public.demo_catalogue_starts s, public.db_jobs j
    where s.tenant_id=app.tenant_id_default() and s.job_id=p_job_id and s.completed_at is null
      and j.tenant_id=s.tenant_id and j.id=s.job_id and j.kind='demo_catalogue.start' and j.status='failed'
      and j.payload->>'userId'=s.user_id and p.tenant_id=s.tenant_id and p.id=s.project_id and p.org_id=s.org_id
      and p.user_id::text=s.user_id and p.project_kind='workspace' and p.visibility='private'
      and p.demo_task_id is null and p.archived_at is null
$$;

create function app.lock_demo_catalogue_start(p_job_id uuid, p_attempt int, p_token uuid)
returns public.demo_catalogue_starts language plpgsql set search_path = pg_catalog, pg_temp as $$
declare job public.db_jobs; work public.demo_catalogue_starts;
begin
  select j.* into job from public.db_jobs j where j.tenant_id=app.tenant_id_default()
    and j.id=p_job_id and j.kind='demo_catalogue.start' and j.status='running' and j.attempts=p_attempt
    and j.claim_token=p_token and j.lease_expires_at>clock_timestamp() for update;
  if not found then return null; end if;
  select s.* into work from public.demo_catalogue_starts s where s.tenant_id=job.tenant_id and s.job_id=job.id
    and s.user_id=job.payload->>'userId' for update;
  if not found then return null; end if;
  return work;
end $$;

create function public.advance_demo_catalogue_start(p_job_id uuid, p_attempt int, p_token uuid,
  p_prepared jsonb default null, p_finish boolean default false)
returns jsonb language plpgsql set search_path = pg_catalog, pg_temp as $$
declare work public.demo_catalogue_starts;
begin
  work := app.lock_demo_catalogue_start(p_job_id,p_attempt,p_token);
  if work.job_id is null then return null; end if;
  if work.completed_at is not null then return to_jsonb(work); end if;
  if not exists(select 1 from public.demo_catalogue_organizations c
    join public.organizations o on o.tenant_id=c.tenant_id and o.id=c.org_id and o.deleted_at is null
    join public.org_members m on m.tenant_id=c.tenant_id and m.org_id=c.org_id and m.user_id::text=work.user_id
    where c.tenant_id=work.tenant_id and c.org_id=work.org_id and c.enabled)
  then return null; end if;
  if p_prepared is not null and work.project_id is null then
    if not exists(select 1 from public.projects p where p.tenant_id=work.tenant_id
      and p.id=(p_prepared->>'projectId')::uuid and p.org_id=work.org_id and p.user_id::text=work.user_id
      and p.project_kind='workspace' and p.visibility='private' and p.archived_at is null)
    then return null; end if;
    update public.demo_catalogue_starts set project_id=(p_prepared->>'projectId')::uuid,result=p_prepared
      where job_id=p_job_id returning * into work;
  end if;
  if p_finish then
    if work.project_id is null or work.documents_done<>work.documents_total
      or not public.attach_demo_project_provenance(work.project_id,work.org_id,work.user_id,work.task_id,work.task_version)
    then return null; end if;
    if not exists(select 1 from public.db_jobs j where j.tenant_id=work.tenant_id and j.id=p_job_id
      and j.claim_token=p_token and j.lease_expires_at>clock_timestamp()) then
      raise exception 'demo_catalogue_claim_lost';
    end if;
    update public.demo_catalogue_starts set completed_at=clock_timestamp() where job_id=p_job_id returning * into work;
  end if;
  return to_jsonb(work);
end $$;

create function public.reserve_demo_catalogue_document(p_job_id uuid, p_attempt int, p_token uuid,
  p_document_index int, p_storage_path text) returns uuid
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare work public.demo_catalogue_starts; cleanup_id uuid;
begin
  work := app.lock_demo_catalogue_start(p_job_id,p_attempt,p_token);
  if work.project_id is null or work.completed_at is not null or work.documents_done<>p_document_index
    or work.documents_done>=work.documents_total then return null; end if;
  -- Reserve cleanup before bytes can land. A worker crash leaves this job
  -- to remove the unpublished candidate. A successful publication removes it.
  insert into public.db_jobs(tenant_id,kind,payload,run_at,max_attempts)
    values(work.tenant_id,'document.cleanup',jsonb_build_object('keys',jsonb_build_array(p_storage_path)),
      clock_timestamp()+interval '1 hour',8) returning id into cleanup_id;
  return cleanup_id;
end $$;

create function public.publish_demo_catalogue_document(p_job_id uuid, p_attempt int, p_token uuid,
  p_document_index int, p_cleanup_id uuid, p_document_id uuid, p_folder_id uuid, p_version jsonb,
  p_text text default null, p_conversion jsonb default null) returns boolean
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare work public.demo_catalogue_starts; saved jsonb; saved_version_id uuid; saved_revision uuid;
begin
  work := app.lock_demo_catalogue_start(p_job_id,p_attempt,p_token);
  if work.project_id is null or work.completed_at is not null or work.documents_done<>p_document_index
    or work.documents_done>=work.documents_total then return false; end if;
  if not exists(select 1 from public.demo_catalogue_organizations c
    join public.organizations o on o.tenant_id=c.tenant_id and o.id=c.org_id and o.deleted_at is null
    join public.org_members m on m.tenant_id=c.tenant_id and m.org_id=c.org_id and m.user_id::text=work.user_id
    where c.tenant_id=work.tenant_id and c.org_id=work.org_id and c.enabled) then return false; end if;
  perform 1 from public.projects p where p.tenant_id=work.tenant_id and p.id=work.project_id
    and p.org_id=work.org_id and p.user_id::text=work.user_id and p.project_kind='workspace'
    and p.visibility='private' and p.archived_at is null for share;
  if not found then return false; end if;
  if p_folder_id is not null then
    perform 1 from public.project_subfolders f where f.tenant_id=work.tenant_id and f.id=p_folder_id and f.project_id=work.project_id for share;
    if not found then return false; end if;
  end if;
  delete from public.db_jobs j where j.tenant_id=work.tenant_id and j.id=p_cleanup_id and j.kind='document.cleanup'
    and j.status='pending' and j.run_at>clock_timestamp()
    and j.payload->'keys'=jsonb_build_array(p_version->>'storage_path');
  if not found then return false; end if;
  insert into public.documents(id,tenant_id,project_id,org_id,user_id,folder_id,status)
    values(p_document_id,work.tenant_id,work.project_id,work.org_id,work.user_id,p_folder_id,'ready');
  saved := public.create_document_version(p_document_id,p_version,true);
  saved_version_id := (saved->>'id')::uuid;
  saved_revision := (saved->>'text_revision')::uuid;
  if p_text is not null then
    update public.document_version_texts t set status='ready',text_content=p_text,source_sha256=saved->>'content_sha256',
      error_code=null,updated_at=clock_timestamp()
    where t.tenant_id=work.tenant_id and t.version_id=saved_version_id and t.source_revision=saved_revision;
    if not found then raise exception 'demo_document_text_revision_missing'; end if;
    -- The lifecycle trigger owns ordinary extraction. Retire its job in
    -- this transaction when a verified extraction is already available.
    delete from public.db_jobs j where j.tenant_id=work.tenant_id and j.kind='document.extract_text' and j.status='pending'
      and j.dedupe_key='document.text:'||saved_version_id||':'||saved_revision;
  end if;
  if p_conversion is not null then
    insert into public.db_jobs(tenant_id,kind,payload,max_attempts)
      values(work.tenant_id,'conversion.convert',p_conversion,3);
  end if;
  if not exists(select 1 from public.db_jobs j where j.tenant_id=work.tenant_id and j.id=p_job_id
    and j.claim_token=p_token and j.lease_expires_at>clock_timestamp()) then
    raise exception 'demo_catalogue_claim_lost';
  end if;
  update public.demo_catalogue_starts set documents_done=documents_done+1 where job_id=p_job_id;
  return true;
end $$;

revoke all on function app.lock_demo_catalogue_start(uuid,int,uuid),
  public.enqueue_demo_catalogue_start(uuid,text,text,text,int,text,int),
  public.demo_catalogue_start_status(uuid,uuid,text),public.advance_demo_catalogue_start(uuid,int,uuid,jsonb,boolean),
  public.discard_failed_demo_catalogue_project(uuid),
  public.reserve_demo_catalogue_document(uuid,int,uuid,int,text),
  public.publish_demo_catalogue_document(uuid,int,uuid,int,uuid,uuid,uuid,jsonb,text,jsonb)
  from public,web_anon,authenticated;
grant execute on function app.lock_demo_catalogue_start(uuid,int,uuid),
  public.enqueue_demo_catalogue_start(uuid,text,text,text,int,text,int),
  public.demo_catalogue_start_status(uuid,uuid,text),public.advance_demo_catalogue_start(uuid,int,uuid,jsonb,boolean),
  public.discard_failed_demo_catalogue_project(uuid),
  public.reserve_demo_catalogue_document(uuid,int,uuid,int,text),
  public.publish_demo_catalogue_document(uuid,int,uuid,int,uuid,uuid,uuid,jsonb,text,jsonb)
  to tenant_app,service_role;

create index projects_demo_started_idx on public.projects (tenant_id, org_id, user_id, demo_task_id, created_at desc, id desc)
  where archived_at is null and project_kind = 'workspace' and demo_task_id is not null;

create function public.latest_demo_projects(p_org_id uuid, p_user_id text, p_task_ids text[])
returns table(task_id text, project_id uuid)
language sql stable set search_path = pg_catalog, pg_temp as $$
  select distinct on (p.demo_task_id) p.demo_task_id, p.id
  from public.projects p where p.tenant_id = app.tenant_id_default() and p.org_id = p_org_id
    and p.user_id::text = p_user_id and p.project_kind = 'workspace' and p.archived_at is null
    and p.demo_task_id=any(p_task_ids)
  order by p.demo_task_id,p.created_at desc,p.id desc
$$;

create function public.attach_demo_project_provenance(
  p_project_id uuid, p_org_id uuid, p_user_id text, p_task_id text, p_task_version integer
) returns boolean
language sql set search_path = pg_catalog, pg_temp as $$
  with promoted as (
    update public.projects p set demo_task_id=p_task_id,task_version=p_task_version
    where p.tenant_id=app.tenant_id_default() and p.id=p_project_id and p.org_id=p_org_id
      and p.user_id::text=p_user_id and p.visibility='private' and p.project_kind='workspace' and p.archived_at is null
      and p.demo_task_id is null
      and exists(select 1 from public.demo_catalogue_organizations c
        join public.organizations o on o.tenant_id=c.tenant_id and o.id=c.org_id and o.deleted_at is null
        join public.org_members m on m.tenant_id=c.tenant_id and m.org_id=c.org_id and m.user_id::text=p_user_id
        where c.tenant_id=p.tenant_id and c.org_id=p.org_id and c.enabled)
    returning 1
  ) select exists(select 1 from promoted)
$$;

create function public.save_demo_catalogue_settings(p_org_id uuid,p_actor_id text,p_enabled boolean,p_installation jsonb)
returns boolean
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare tenant text := app.tenant_id_default(); current_row public.demo_catalogue_installation;
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if not exists(select 1 from public.org_members m join public.organizations o on o.tenant_id=m.tenant_id and o.id=m.org_id
    where m.tenant_id=tenant and m.org_id=p_org_id and m.user_id::text=p_actor_id
      and m.role in ('owner','admin') and o.deleted_at is null and o.kind <> 'personal')
  then return false; end if;
  if p_installation is not null then
    if app.current_tenant_id() is distinct from tenant or claims->>'sub' is distinct from p_actor_id
      or not coalesce(claims->'app_roles' @> '["TenantAdmin"]'::jsonb, false)
    then return false; end if;
    insert into public.demo_catalogue_installation(tenant_id) values(tenant) on conflict do nothing;
    select * into current_row from public.demo_catalogue_installation i where i.tenant_id=tenant for update;
    if p_installation ? 'baseUrl' and p_installation->>'baseUrl' is distinct from current_row.base_url
      and current_row.encrypted_key is not null and not (p_installation ? 'encryptedKey')
    then raise exception using errcode='22023',message='A changed island URL requires a replacement read key'; end if;
    update public.demo_catalogue_installation i set
      base_url=case when p_installation ? 'baseUrl' then p_installation->>'baseUrl' else i.base_url end,
      encrypted_key=case when p_installation ? 'encryptedKey' then p_installation->>'encryptedKey' else i.encrypted_key end,
      key_iv=case when p_installation ? 'encryptedKey' then p_installation->>'iv' else i.key_iv end,
      key_tag=case when p_installation ? 'encryptedKey' then p_installation->>'tag' else i.key_tag end
    where i.tenant_id=tenant;
  end if;
  if p_enabled is not null then
    insert into public.demo_catalogue_organizations(tenant_id,org_id,enabled) values(tenant,p_org_id,p_enabled)
      on conflict(tenant_id,org_id) do update set enabled=excluded.enabled;
  end if;
  return true;
end $$;

revoke all on function public.latest_demo_projects(uuid,text,text[]),
  public.attach_demo_project_provenance(uuid,uuid,text,text,integer),
  public.save_demo_catalogue_settings(uuid,text,boolean,jsonb)
  from public,web_anon,authenticated;
grant execute on function public.latest_demo_projects(uuid,text,text[]),
  public.attach_demo_project_provenance(uuid,uuid,text,text,integer),
  public.save_demo_catalogue_settings(uuid,text,boolean,jsonb)
  to tenant_app,service_role;
notify pgrst, 'reload schema';

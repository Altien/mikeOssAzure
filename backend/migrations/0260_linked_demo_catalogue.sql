alter table public.projects add column demo_content_mode text,
  add constraint projects_demo_content_mode_check check (
    demo_content_mode is null or (demo_content_mode='linked' and demo_task_id is not null)
  );

-- Existing completed projects and in-flight starts keep their copied mode.
alter table public.demo_catalogue_starts add column content_mode text
  check (content_mode is null or content_mode='linked');
alter table public.demo_catalogue_starts alter column content_mode set default 'linked';

alter table public.document_versions add column demo_source jsonb,
  add constraint document_versions_demo_source_check check (
    demo_source is null or (
      jsonb_typeof(demo_source)='object'
      and storage_path='demo-catalogue:'||id::text
      and pdf_storage_path is null and source='upload'
      and size_bytes is not null and size_bytes between 1 and 104857600
      and demo_source ?& array['taskId','taskVersion','documentId','sha256','textSha256','textFormatVersion','textSize']
      and demo_source - array['taskId','taskVersion','documentId','sha256','textSha256','textFormatVersion','textSize']='{}'::jsonb
      and (demo_source->>'taskId' ~ '^[A-Za-z0-9][A-Za-z0-9/_-]{0,239}$') is true
      and (demo_source->>'taskVersion' ~ '^[1-9][0-9]*$') is true
      and (demo_source->>'documentId' ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') is true
      and (demo_source->>'sha256' ~ '^[a-f0-9]{64}$' and demo_source->>'sha256'=content_sha256) is true
      and (
        (demo_source->>'textSha256' is null and demo_source->>'textFormatVersion' is null and demo_source->>'textSize' is null)
        or ((demo_source->>'textSha256' ~ '^[a-f0-9]{64}$')
          and (demo_source->>'textFormatVersion' ~ '^[a-z0-9][a-z0-9-]{0,63}$')
          and (demo_source->>'textSize' ~ '^[0-9]{1,8}$')) is true
      )
    )
  );

create function app.immutable_demo_version() returns trigger
language plpgsql set search_path=pg_catalog,pg_temp as $$
begin
  if new.demo_source is distinct from old.demo_source or (
    old.demo_source is not null and (
      new.storage_path is distinct from old.storage_path or new.size_bytes is distinct from old.size_bytes
      or new.file_type is distinct from old.file_type or new.content_sha256 is distinct from old.content_sha256
    )
  ) then
    raise exception 'linked_demo_source_immutable' using errcode='23514';
  end if;
  return new;
end
$$;
create trigger immutable_demo_version before update on public.document_versions
  for each row execute function app.immutable_demo_version();

-- Linked versions own neither the source nor a local rendition/extract.
drop trigger document_version_cleanup on public.document_versions;
create trigger document_version_cleanup
  after delete or update of storage_path, pdf_storage_path, deleted_at, content_sha256 on public.document_versions
  for each row when (old.demo_source is null) execute function public.queue_document_version_cleanup();

drop trigger document_text_changed on public.document_versions;
create trigger document_text_changed after insert or update on public.document_versions
  for each row when (new.demo_source is null) execute function public.document_text_changed();

create or replace function public.queue_document_text(p_version_id uuid, p_retry_failed boolean default false, p_precompute_job jsonb default null)
returns boolean language plpgsql security invoker set search_path=public,pg_temp as $$
declare v public.document_versions%rowtype; t public.document_version_texts%rowtype; j public.db_jobs%rowtype;
begin
  if p_precompute_job is not null then
    select * into j from public.db_jobs where id=(p_precompute_job->>'id')::uuid for update;
    if not found or j.kind<>'document.precompute_text' or j.status<>'running'
      or j.attempts is distinct from (p_precompute_job->>'attempt')::integer
      or j.claim_token is null or j.claim_token is distinct from (p_precompute_job->>'token')::uuid
      or j.lease_expires_at is null or j.lease_expires_at<=clock_timestamp()
      or j.payload->>'versionId' is distinct from p_version_id::text then return false; end if;
  end if;
  select * into v from public.document_versions
    where id=p_version_id and deleted_at is null and storage_path is not null and demo_source is null for update;
  if not found then return false; end if;
  if p_precompute_job is not null and (v.storage_path is distinct from j.payload->>'storagePath'
    or j.lease_expires_at<=clock_timestamp()) then return false; end if;
  select * into t from public.document_version_texts where version_id=v.id;
  if t.source_revision=v.text_revision and t.extractor_version=1 and
    (t.status='ready' or (t.status='failed' and not p_retry_failed)) then return false; end if;
  if exists(select 1 from public.db_jobs where dedupe_key='document.text:'||v.id||':'||v.text_revision
    and status in ('pending','running')) then return false; end if;
  insert into public.document_version_texts(version_id,source_revision)
    values(v.id,v.text_revision)
    on conflict(version_id) do update set source_revision=excluded.source_revision,
      extractor_version=1,status='pending',text_content=null,source_sha256=null,
      textless_page_count=null,error_code=null,updated_at=now();
  insert into public.db_jobs(kind,payload,dedupe_key,max_attempts,run_at)
    values('document.extract_text',jsonb_build_object('versionId',v.id,'revision',v.text_revision),
      'document.text:'||v.id||':'||v.text_revision,3,now()+interval '2 seconds')
    on conflict do nothing;
  if p_precompute_job is not null and j.lease_expires_at<=clock_timestamp() then
    raise exception 'document_precompute_claim_lost' using errcode='40001';
  end if;
  return true;
end;
$$;

-- A previous worker binary must never reserve or copy bytes for a linked job.
create or replace function public.reserve_demo_catalogue_document(p_job_id uuid, p_attempt int, p_token uuid,
  p_document_index int, p_storage_path text) returns uuid
language plpgsql set search_path=pg_catalog,pg_temp as $$
declare work public.demo_catalogue_starts; cleanup_id uuid;
begin
  work := app.lock_demo_catalogue_start(p_job_id,p_attempt,p_token);
  if work.content_mode is not null or work.project_id is null or work.completed_at is not null
    or work.documents_done<>p_document_index or work.documents_done>=work.documents_total then return null; end if;
  insert into public.db_jobs(tenant_id,kind,payload,run_at,max_attempts)
    values(work.tenant_id,'document.cleanup',jsonb_build_object('keys',jsonb_build_array(p_storage_path)),
      clock_timestamp()+interval '1 hour',8) returning id into cleanup_id;
  return cleanup_id;
end $$;

create function public.publish_linked_demo_document(p_job_id uuid, p_attempt int, p_token uuid,
  p_document_index int, p_document_id uuid, p_folder_id uuid, p_version jsonb, p_demo_source jsonb) returns boolean
language plpgsql set search_path=pg_catalog,pg_temp as $$
declare work public.demo_catalogue_starts; version_id uuid := (p_version->>'id')::uuid;
begin
  work := app.lock_demo_catalogue_start(p_job_id,p_attempt,p_token);
  if work.content_mode is distinct from 'linked' or work.project_id is null or work.completed_at is not null
    or work.documents_done<>p_document_index or work.documents_done>=work.documents_total
    or p_demo_source->>'taskId' is distinct from work.task_id
    or p_demo_source->>'taskVersion' is distinct from work.task_version::text then return false; end if;
  if not exists(select 1 from public.demo_catalogue_organizations c
    join public.organizations o on o.tenant_id=c.tenant_id and o.id=c.org_id and o.deleted_at is null
    join public.org_members m on m.tenant_id=c.tenant_id and m.org_id=c.org_id and m.user_id::text=work.user_id
    where c.tenant_id=work.tenant_id and c.org_id=work.org_id and c.enabled) then return false; end if;
  perform 1 from public.projects p where p.tenant_id=work.tenant_id and p.id=work.project_id
    and p.org_id=work.org_id and p.user_id::text=work.user_id and p.project_kind='workspace'
    and p.visibility='private' and p.archived_at is null and p.demo_task_id is null for share;
  if not found then return false; end if;
  if p_folder_id is not null then
    perform 1 from public.project_subfolders f where f.tenant_id=work.tenant_id and f.id=p_folder_id
      and f.project_id=work.project_id for share;
    if not found then return false; end if;
  end if;
  insert into public.documents(id,tenant_id,project_id,org_id,user_id,folder_id,status)
    values(p_document_id,work.tenant_id,work.project_id,work.org_id,work.user_id,p_folder_id,'ready');
  insert into public.document_versions(id,tenant_id,document_id,storage_path,source,version_number,
    filename,file_type,size_bytes,content_sha256,demo_source)
    values(version_id,work.tenant_id,p_document_id,'demo-catalogue:'||version_id::text,'upload',1,
      p_version->>'filename',p_version->>'file_type',(p_version->>'size_bytes')::integer,p_demo_source->>'sha256',p_demo_source);
  if not public.activate_document_version(p_document_id,version_id) then raise exception 'demo_version_activation_failed'; end if;
  if not exists(select 1 from public.db_jobs j where j.tenant_id=work.tenant_id and j.id=p_job_id
    and j.claim_token=p_token and j.lease_expires_at>clock_timestamp()) then
    raise exception 'demo_catalogue_claim_lost';
  end if;
  update public.demo_catalogue_starts set documents_done=documents_done+1 where job_id=p_job_id and tenant_id=work.tenant_id;
  return true;
end $$;

create function public.finish_linked_demo_start(p_job_id uuid, p_attempt int, p_token uuid) returns jsonb
language plpgsql set search_path=pg_catalog,pg_temp as $$
declare work public.demo_catalogue_starts; finished jsonb;
begin
  work := app.lock_demo_catalogue_start(p_job_id,p_attempt,p_token);
  if work.content_mode is distinct from 'linked' then return null; end if;
  finished := public.advance_demo_catalogue_start(p_job_id,p_attempt,p_token,p_finish=>true);
  if finished is null then return null; end if;
  update public.projects p set demo_content_mode='linked'
    where p.tenant_id=work.tenant_id and p.id=work.project_id and p.demo_task_id=work.task_id and p.task_version=work.task_version;
  if not found then raise exception 'demo_project_provenance_missing'; end if;
  return finished;
end $$;

create function public.linked_demo_source_current(p_version_id uuid, p_demo_source jsonb) returns boolean
language sql stable security invoker set search_path=pg_catalog,pg_temp as $$
  select exists (
    select 1 from public.document_versions v
    join public.documents d on d.tenant_id=v.tenant_id and d.id=v.document_id and d.archived_at is null
    join public.projects p on p.tenant_id=d.tenant_id and p.id=d.project_id and p.org_id=d.org_id
    where v.tenant_id=app.tenant_id_default() and v.id=p_version_id and v.deleted_at is null and v.demo_source=p_demo_source
      and p.archived_at is null and p.project_kind='workspace' and p.demo_content_mode='linked'
      and p.demo_task_id=v.demo_source->>'taskId' and p.task_version=(v.demo_source->>'taskVersion')::integer
  );
$$;

revoke all on function app.immutable_demo_version(),
  public.publish_linked_demo_document(uuid,int,uuid,int,uuid,uuid,jsonb,jsonb),
  public.finish_linked_demo_start(uuid,int,uuid),
  public.linked_demo_source_current(uuid,jsonb) from public,web_anon,authenticated;
grant execute on function app.immutable_demo_version(),
  public.publish_linked_demo_document(uuid,int,uuid,int,uuid,uuid,jsonb,jsonb),
  public.finish_linked_demo_start(uuid,int,uuid),
  public.linked_demo_source_current(uuid,jsonb) to tenant_app,service_role;
notify pgrst,'reload schema';

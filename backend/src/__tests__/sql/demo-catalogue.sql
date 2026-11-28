-- Run after the numbered migrations on a disposable PostgreSQL database.
begin;
set local role service_role;
insert into public.tenants (tenant_id, status) values ('catalogue-test-a', 'active'), ('catalogue-test-b', 'active');
set local role tenant_app;
select set_config('request.jwt.claims', '{"role":"tenant_app","tenant_id":"catalogue-test-a"}', true);

do $$
declare
  admin_id constant uuid := gen_random_uuid();
  member_id constant uuid := gen_random_uuid();
  org_id constant uuid := gen_random_uuid();
  first_project constant uuid := gen_random_uuid();
  second_project constant uuid := gen_random_uuid();
  other_project constant uuid := gen_random_uuid();
  queued_project constant uuid := gen_random_uuid();
  failed_project constant uuid := gen_random_uuid();
  known_document constant uuid := gen_random_uuid();
  known_version constant uuid := gen_random_uuid();
  normal_document constant uuid := gen_random_uuid();
  normal_version constant uuid := gen_random_uuid();
  claim constant uuid := gen_random_uuid();
  import_job uuid;
  cleanup_job uuid;
  task_id constant text := 'fixture/practice/demo-task';
  latest uuid;
begin
  insert into public.user_profiles (user_id) values (admin_id), (member_id);
  insert into public.organizations (id, name, created_by) values (org_id, 'Catalogue fixture', admin_id);
  insert into public.org_members (org_id, user_id, role) values (org_id, admin_id, 'owner'), (org_id, member_id, 'member');
  insert into public.projects (id, org_id, user_id, name, visibility, project_kind, created_at)
    values (first_project, org_id, member_id::text, 'First demo', 'private', 'workspace', '2026-01-01'),
           (second_project, org_id, member_id::text, 'Second demo', 'private', 'workspace', '2026-01-02'),
           (other_project, org_id, admin_id::text, 'Another member''s demo', 'private', 'workspace', '2026-01-03');

  assert not public.attach_demo_project_provenance(first_project, org_id, member_id::text, task_id, 1),
    'A disabled connector cannot attach demo provenance';
  assert not public.save_demo_catalogue_settings(org_id, member_id::text, true, null),
    'An ordinary organisation member cannot enable the connector';
  assert public.save_demo_catalogue_settings(org_id, admin_id::text, true, null),
    'The organisation owner can enable the connector';
  assert not public.save_demo_catalogue_settings(org_id, admin_id::text, null, '{"baseUrl":"https://catalogue.example/"}'),
    'Organisation ownership alone does not grant installation access';
  perform set_config('request.jwt.claims', jsonb_build_object('role','tenant_app','tenant_id','catalogue-test-a',
    'sub',member_id,'app_roles',jsonb_build_array('TenantAdmin'))::text, true);
  assert not public.save_demo_catalogue_settings(org_id, admin_id::text, null, '{"baseUrl":"https://catalogue.example/"}'),
    'The signed role must belong to the actor passed into the RPC';
  perform set_config('request.jwt.claims', jsonb_build_object('role','tenant_app','tenant_id','catalogue-test-a',
    'sub',admin_id,'app_roles',jsonb_build_array('TenantAdmin'))::text, true);
  assert public.save_demo_catalogue_settings(org_id, admin_id::text, null,
    '{"baseUrl":"https://catalogue.example/","encryptedKey":"fixture-ciphertext","iv":"fixture-iv","tag":"fixture-tag"}'),
    'The verified tenant admin and organisation owner can set the installation URL';

  begin
    perform public.save_demo_catalogue_settings(org_id, admin_id::text, null, '{"baseUrl":"https://other.example/"}');
    raise exception 'An existing read key was reused for a new island URL';
  exception when invalid_parameter_value then null;
  end;

  assert not public.attach_demo_project_provenance(other_project, org_id, member_id::text, task_id, 1),
    'A member cannot attach provenance to another member’s demo project';
  assert public.attach_demo_project_provenance(first_project, org_id, member_id::text, task_id, 1),
    'An enabled organisation permits a member to attach the selected version';
  assert not public.attach_demo_project_provenance(first_project, org_id, member_id::text, task_id, 2),
    'The provenance of a started demo is fixed';
  assert public.attach_demo_project_provenance(second_project, org_id, member_id::text, task_id, 2),
    'Starting the same task again can record a newer version in a separate project';
  assert public.attach_demo_project_provenance(other_project, org_id, admin_id::text, task_id, 2);

  select p.project_id into latest from public.latest_demo_projects(org_id, member_id::text, array[task_id]) p;
  assert latest is not distinct from second_project, 'The Started link points to the member’s latest project';
  assert (select p.task_version from public.projects p where p.id = first_project) = 1;

  import_job := public.enqueue_demo_catalogue_start(org_id,member_id::text,null,'fixture/other',1,repeat('a',64),2);
  assert import_job is not null;
  assert public.demo_catalogue_start_status(import_job,org_id,member_id::text)->>'status'='queued';
  assert public.demo_catalogue_start_status(import_job,org_id,admin_id::text) is null;
  update public.db_jobs set status='running',attempts=1,claim_token=claim,lease_expires_at=clock_timestamp()+interval '5 minutes'
    where id=import_job;
  insert into public.projects (id, org_id, user_id, name, visibility, project_kind)
    values (queued_project, org_id, member_id::text, 'Queued demo', 'private', 'workspace');
  assert public.advance_demo_catalogue_start(import_job,1,claim,jsonb_build_object('projectId',queued_project)) is not null;
  assert public.reserve_demo_catalogue_document(import_job,1,gen_random_uuid(),0,'fixture/known') is null;
  cleanup_job := public.reserve_demo_catalogue_document(import_job,1,claim,0,'fixture/known');
  assert cleanup_job is not null;
  assert public.publish_demo_catalogue_document(import_job,1,claim,0,cleanup_job,known_document,null,
    jsonb_build_object('id',known_version,'filename','empty.pdf','file_type','pdf','storage_path','fixture/known',
      'version_number',1,'size_bytes',3,'content_sha256',repeat('a',64)),'');
  assert exists(select from public.document_version_texts where version_id=known_version and status='ready' and text_content='');
  assert not exists(select from public.db_jobs where kind='document.extract_text' and payload->>'versionId'=known_version::text);
  assert not exists(select from public.db_jobs where id=cleanup_job);
  assert public.reserve_demo_catalogue_document(import_job,1,claim,0,'fixture/already-published') is null;
  assert public.demo_catalogue_start_status(import_job,org_id,member_id::text)->>'documentsDone'='1';

  cleanup_job := public.reserve_demo_catalogue_document(import_job,1,claim,1,'fixture/normal');
  assert public.publish_demo_catalogue_document(import_job,1,claim,1,cleanup_job,normal_document,null,
    jsonb_build_object('id',normal_version,'filename','normal.pdf','file_type','pdf','storage_path','fixture/normal',
      'version_number',1,'size_bytes',3,'content_sha256',repeat('b',64)));
  assert exists(select from public.db_jobs where kind='document.extract_text' and payload->>'versionId'=normal_version::text);
  assert public.advance_demo_catalogue_start(import_job,1,claim,p_finish=>true) is not null;
  assert public.demo_catalogue_start_status(import_job,org_id,member_id::text)->>'status'='completed';
  assert (select p.demo_task_id from public.projects p where p.id=queued_project)='fixture/other';
  perform public.discard_failed_demo_catalogue_project(import_job);
  assert exists(select from public.projects where id=queued_project);

  import_job := public.enqueue_demo_catalogue_start(org_id,member_id::text,null,'fixture/failed',1,repeat('a',64),2);
  update public.db_jobs set status='running',attempts=1,claim_token=claim,lease_expires_at=clock_timestamp()+interval '5 minutes'
    where id=import_job;
  insert into public.projects (id, org_id, user_id, name, visibility, project_kind)
    values (failed_project, org_id, member_id::text, 'Failed demo', 'private', 'workspace');
  assert public.advance_demo_catalogue_start(import_job,1,claim,jsonb_build_object('projectId',failed_project)) is not null;
  perform public.discard_failed_demo_catalogue_project(import_job);
  assert exists(select from public.projects where id=failed_project);
  update public.db_jobs set status='failed',claim_token=null,lease_expires_at=null where id=import_job;
  perform public.discard_failed_demo_catalogue_project(import_job);
  assert not exists(select from public.projects where id=failed_project);

  import_job := public.enqueue_demo_catalogue_start(org_id,member_id::text,null,'fixture/abandoned',1,repeat('a',64),2);
  delete from public.db_jobs where id=import_job;
  assert public.demo_catalogue_start_status(import_job,org_id,member_id::text)->>'status'='failed';

  perform set_config('request.jwt.claims', '{"role":"tenant_app","tenant_id":"catalogue-test-b"}', true);
  assert not exists(select from public.latest_demo_projects(org_id, member_id::text, array[task_id]));
  assert not exists(select from public.demo_catalogue_installation);
  assert not public.save_demo_catalogue_settings(org_id, admin_id::text, false, null),
    'Tenant isolation protects both settings and project links';
end $$;
rollback;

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
  linked_project constant uuid := gen_random_uuid();
  linked_document constant uuid := gen_random_uuid();
  linked_version constant uuid := gen_random_uuid();
  linked_source constant jsonb := jsonb_build_object('taskId','fixture/linked','taskVersion',3,
    'documentId','doc-a','sha256',repeat('a',64),'textSha256',repeat('b',64),
    'textFormatVersion','mike-extracted-text-v1','textSize',19);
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
  update public.demo_catalogue_starts set content_mode=null where job_id=import_job;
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
  assert (select demo_content_mode is null from public.projects where id=queued_project);

  import_job := public.enqueue_demo_catalogue_start(org_id,member_id::text,null,'fixture/linked',3,repeat('a',64),1);
  update public.db_jobs set status='running',attempts=1,claim_token=claim,lease_expires_at=clock_timestamp()+interval '5 minutes'
    where id=import_job;
  insert into public.projects (id, org_id, user_id, name, visibility, project_kind)
    values (linked_project, org_id, member_id::text, 'Linked demo', 'private', 'workspace');
  assert public.advance_demo_catalogue_start(import_job,1,claim,jsonb_build_object('projectId',linked_project)) is not null;
  assert not public.publish_linked_demo_document(import_job,1,gen_random_uuid(),0,linked_document,null,
    jsonb_build_object('id',linked_version,'filename','linked.docx','file_type','docx','size_bytes',3),linked_source);
  assert not public.publish_linked_demo_document(import_job,1,claim,0,linked_document,null,
    jsonb_build_object('id',linked_version,'filename','linked.docx','file_type','docx','size_bytes',3),
    linked_source || '{"taskVersion":4}');
  assert public.publish_linked_demo_document(import_job,1,claim,0,linked_document,null,
    jsonb_build_object('id',linked_version,'filename','linked.docx','file_type','docx','size_bytes',3),linked_source);
  assert not public.publish_linked_demo_document(import_job,1,claim,0,linked_document,null,
    jsonb_build_object('id',linked_version,'filename','linked.docx','file_type','docx','size_bytes',3),linked_source);
  assert (select current_version_id from public.documents where id=linked_document)=linked_version;
  assert not public.linked_demo_source_current(linked_version,linked_source);
  assert public.finish_linked_demo_start(import_job,1,claim) is not null;
  assert public.linked_demo_source_current(linked_version,linked_source);
  assert (select demo_content_mode='linked' and demo_task_id='fixture/linked' and task_version=3
    from public.projects where id=linked_project);
  assert not coalesce(public.queue_document_text(linked_version,true),true);
  assert not exists(select from public.document_version_texts where version_id=linked_version);
  assert not exists(select from public.db_jobs where payload->>'versionId'=linked_version::text);
  begin
    update public.document_versions set demo_source=null where id=linked_version;
    raise exception 'The linked source could be replaced in place';
  exception when check_violation then null;
  end;
  declare
    replacement_session uuid;
    replacement_file uuid;
    replacement_job uuid;
    save_result jsonb;
    save_payload jsonb;
    local_version uuid;
    editor_child uuid;
  begin
    -- An editor save uses the existing claim-fenced upload replacement RPC.
    -- Repeat the same stale baseline after publication to prove its CAS.
    for attempt in 1..2 loop
      replacement_session := gen_random_uuid();
      replacement_file := gen_random_uuid();
      replacement_job := gen_random_uuid();
      insert into public.upload_sessions(id,user_id,purpose,destination,expected_file_count,expected_total_bytes,status,expires_at)
        values(replacement_session,member_id,'document_version_replace',
          jsonb_build_object('document_id',linked_document,'version_id',linked_version,'expected_content_sha256',repeat('a',64)),
          1,3,'processing',now()+interval '1 hour');
      insert into public.upload_session_files(id,session_id,resource_id,client_id,filename,file_type,content_type,
          expected_size_bytes,staging_storage_path,sealed_storage_path,status)
        values(replacement_file,replacement_session,linked_version,'editor.docx','linked.docx','docx','application/octet-stream',
          3,'fixture/staging/'||replacement_file,'fixture/sealed/'||replacement_file,'processing');
      insert into public.upload_processing_jobs(id,session_id,file_id,user_id,status,attempts,locked_at,locked_by,claim_token)
        values(replacement_job,replacement_session,replacement_file,member_id,'running',1,now(),'editor-worker',claim);
      save_payload := jsonb_build_object('kind','document_version_replace','source_path','fixture/editor/'||replacement_file,
        'size_bytes',3,'sha256',repeat('c',64),'expected_storage_path','demo-catalogue:'||linked_version,
        'expected_content_sha256',repeat('a',64));
      assert public.finish_upload_processing_job(replacement_job,'editor-worker',1,gen_random_uuid(),save_payload) is null;
      save_result := public.finish_upload_processing_job(replacement_job,'editor-worker',1,claim,save_payload);
      if attempt=1 then
        assert save_result->>'status'='completed';
        assert save_result->'result'->>'id'=replacement_file::text;
        editor_child := replacement_file;
        assert (select demo_source is null from public.document_versions where id=editor_child);
      else
        assert save_result->>'error_code'='document_changed';
        assert not exists(select 1 from public.document_versions where id=replacement_file);
      end if;
      assert (select current_version_id from public.documents where id=linked_document)=editor_child;
      assert public.linked_demo_source_current(linked_version,linked_source);
    end loop;
    local_version := (public.create_document_version(linked_document,
      '{"filename":"linked.docx","file_type":"docx","storage_path":"fixture/local-edit","source":"assistant_edit"}',true)->>'id')::uuid;
    assert (select current_version_id from public.documents where id=linked_document)=local_version;
    assert (select demo_source is null from public.document_versions where id=local_version);
    assert exists(select from public.document_version_texts where version_id=local_version);
    assert public.linked_demo_source_current(linked_version,linked_source), 'Historical linked version must remain readable';
    delete from public.document_versions where id=linked_version;
    assert not public.linked_demo_source_current(linked_version,linked_source);
    assert not exists(select from public.db_jobs where payload->>'versionId'=linked_version::text);
  end;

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

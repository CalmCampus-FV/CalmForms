\set ON_ERROR_STOP on
-- Fixtures
insert into auth.users (id) values ('00000000-0000-0000-0000-0000000000aa'), ('00000000-0000-0000-0000-0000000000bb');
insert into public.admins values ('00000000-0000-0000-0000-0000000000aa');

-- Admin creates + publishes a form
set role authenticated; set request.jwt.sub = '00000000-0000-0000-0000-0000000000aa';
insert into public.forms (slug, title, draft, settings) values ('case-study', 'Case study', '{"pages":[{"id":"p1","blocks":[]}]}', '{"max_responses":2,"follow_up":{"enabled":true}}');
select public.publish_form(id) from public.forms where slug = 'case-study';
do $$ begin assert (select current_version from public.forms where slug='case-study') = 1, 'published v1'; end $$;

-- A signed-in non-admin sees and can do nothing
set request.jwt.sub = '00000000-0000-0000-0000-0000000000bb';
do $$ begin
  assert (select count(*) from public.forms) = 0, 'non-admin sees no forms';
  begin perform public.publish_form((select id from public.forms limit 1)); exception when others then null; end;
  begin insert into public.forms (slug, title) values ('evil','x'); assert false, 'non-admin insert must fail';
  exception when insufficient_privilege or others then if sqlerrm like 'non-admin%' then raise; end if; end;
end $$;

-- anon has no table access and cannot call respondent functions
reset role; set role anon;
do $$ begin
  begin perform count(*) from public.responses; assert false, 'anon read must fail'; exception when insufficient_privilege then null; end;
  begin perform public.submit_response('case-study', '{}'); assert false, 'anon rpc must fail'; exception when insufficient_privilege then null; end;
end $$;

-- Ingest path (service_role): submit, limit, tracking
reset role; set role service_role;
do $$ declare r jsonb; begin
  assert public.submit_response('case-study', '{"q1":"a"}'), 'submit 1';
  assert public.submit_response('case-study', '{"q1":"b"}'), 'submit 2';
  assert not public.submit_response('case-study', '{"q1":"c"}'), 'limit of 2 enforced';
  assert not public.submit_response('missing', '{}'), 'unknown slug';
  assert (public.get_public_form('case-study')->>'open')::boolean = false, 'closed at limit';
  perform public.track_page('case-study', 1, 'p1'); perform public.track_page('case-study', 1, 'p1');
  assert public.submit_follow_up('case-study', 'a@b.eu'), 'follow-up';
end $$;

reset role;
do $$ begin assert (select reached from public.page_reach) = 2, 'page counter'; end $$;
-- Anonymity: no response column other than id/form/version/week/answers; week is a Monday;
-- follow_ups shares no id/timestamp finer than week with responses.
reset role;
do $$ begin
  assert (select array_agg(column_name::text order by column_name) from information_schema.columns
           where table_schema='public' and table_name='responses')
       = array['answers','form_id','id','version','week'], 'responses columns';
  assert (select array_agg(column_name::text order by column_name) from information_schema.columns
           where table_schema='public' and table_name='follow_ups')
       = array['contact','form_id','id','week'], 'follow_ups columns';
  assert (select bool_and(extract(isodow from week) = 1) from public.responses), 'week is Monday';
  assert not exists (select 1 from public.responses r join public.follow_ups f on f.id = r.id), 'no shared ids';
end $$;

-- Admin can read responses, delete works
set role authenticated; set request.jwt.sub = '00000000-0000-0000-0000-0000000000aa';
do $$ begin
  assert (select count(*) from public.responses) = 2, 'admin reads responses';
  delete from public.responses; assert (select count(*) from public.responses) = 0, 'admin deletes';
end $$;

-- Identified mode: consent, retention, delete-by-token, purge
reset role; set role authenticated; set request.jwt.sub = '00000000-0000-0000-0000-0000000000aa';
insert into public.forms (slug, title, privacy_mode, settings) values ('pilot-intake','Pilot','identified','{"retention_days":30}');
select public.publish_form(id) from public.forms where slug='pilot-intake';
reset role; set role service_role;
do $$ begin
  assert not public.submit_response('pilot-intake','{}'), 'anonymous endpoint refuses identified form';
  assert public.submit_identified('pilot-intake','{"q":1}','{"email":"x@y.eu"}','hash1'), 'identified submit';
  reset role;
  assert (select retention_until from public.identified_responses) = current_date + 30, 'retention';
  set role service_role;
  assert public.delete_identified('hash1'), 'delete by token';
  assert not public.delete_identified('hash1'), 'second delete is a no-op';
end $$;
-- Insertion order must not survive: after the reshuffle every anonymous row has the same xmin
reset role;
insert into public.forms (slug, title, settings) values ('order-test', 'Order', '{"follow_up":{"enabled":true}}');
select public.publish_form(id) from public.forms where slug = 'order-test';
set role service_role;
select public.submit_response('order-test', '{"a":1}'); select public.submit_response('order-test', '{"a":2}'); select public.submit_response('order-test', '{"a":3}');
select public.submit_follow_up('order-test', 'x@y.eu'); select public.submit_follow_up('order-test', 'z@y.eu');
reset role;
do $$ begin
  assert (select count(distinct xmin::text) from public.responses) > 1, 'precondition: separate transactions have distinct xmin';
end $$;
set role service_role; select public.reshuffle_anonymous(); reset role;
do $$ begin
  assert (select count(distinct xmin::text) from public.responses) = 1, 'responses share one xmin after reshuffle';
  assert (select count(distinct xmin::text) from public.follow_ups) = 1, 'follow_ups share one xmin after reshuffle';
  assert (select count(*) from public.responses where form_id = (select id from public.forms where slug='order-test')) = 3, 'no rows lost';
end $$;
-- follow-ups are refused for forms that did not enable them, and for identified forms
set role service_role;
do $$ begin
  assert not public.submit_follow_up('pilot-intake', 'a@b.eu'), 'identified forms take no follow-ups';
end $$;
-- ── Access review: what anon and a signed-in non-admin can reach (nothing), and who may call what ──
-- Data first, so "reads zero rows" means something.
set role service_role;
select public.submit_identified('pilot-intake', '{"q":2}', '{"email":"keep@y.eu"}', 'hash2');
reset role;
do $$ begin
  assert (select count(*) from public.responses) > 0 and (select count(*) from public.follow_ups) > 0
     and (select count(*) from public.identified_responses) > 0 and (select count(*) from public.page_reach) > 0, 'fixtures present';
end $$;

-- anon: no table can be read or written directly
set role anon;
do $$ declare t text; begin
  foreach t in array array['admins', 'forms', 'form_versions', 'responses', 'page_reach', 'follow_ups', 'identified_responses'] loop
    begin execute format('select count(*) from public.%I', t); raise exception 'anon read % must fail', t;
    exception when insufficient_privilege then null; end;
    begin execute format('insert into public.%I default values', t); raise exception 'anon insert into % must fail', t;
    exception when insufficient_privilege then null; end;
    begin execute format('delete from public.%I', t); raise exception 'anon delete from % must fail', t;
    exception when insufficient_privilege then null; end;
  end loop;
end $$;
-- anon: none of the admin or maintenance functions run
do $$ begin
  begin perform public.publish_form('00000000-0000-0000-0000-000000000000'); raise exception 'anon publish_form must fail'; exception when insufficient_privilege then null; end;
  begin perform public.purge_expired(); raise exception 'anon purge_expired must fail'; exception when insufficient_privilege then null; end;
  begin perform public.reshuffle_anonymous(); raise exception 'anon reshuffle_anonymous must fail'; exception when insufficient_privilege then null; end;
  begin perform public.get_public_form('case-study'); raise exception 'anon get_public_form must fail'; exception when insufficient_privilege then null; end;
  begin perform public.delete_identified('hash2'); raise exception 'anon delete_identified must fail'; exception when insufficient_privilege then null; end;
end $$;
reset role;

-- A signed-in user who is not an admin reads zero rows everywhere and cannot write
set role authenticated; set request.jwt.sub = '00000000-0000-0000-0000-0000000000bb';
do $$ begin
  assert (select count(*) from public.responses) = 0, 'non-admin reads no responses';
  assert (select count(*) from public.follow_ups) = 0, 'non-admin reads no follow-ups';
  assert (select count(*) from public.identified_responses) = 0, 'non-admin reads no identified responses';
  assert (select count(*) from public.page_reach) = 0, 'non-admin reads no page counters';
  assert (select count(*) from public.form_versions) = 0, 'non-admin reads no versions';
  assert (select count(*) from public.admins) = 0, 'non-admin is not on the admin list';
  delete from public.responses; delete from public.follow_ups; delete from public.identified_responses;
  begin perform public.publish_form((select id from public.forms limit 1)); raise exception 'non-admin publish must fail';
  exception when insufficient_privilege then null; end;
  begin perform public.purge_expired(); raise exception 'authenticated purge_expired must fail'; exception when insufficient_privilege then null; end;
  begin perform public.reshuffle_anonymous(); raise exception 'authenticated reshuffle must fail'; exception when insufficient_privilege then null; end;
  begin perform public.submit_response('case-study', '{}'); raise exception 'authenticated submit_response must fail'; exception when insufficient_privilege then null; end;
end $$;
reset role;
do $$ begin
  assert (select count(*) from public.responses) > 0 and (select count(*) from public.follow_ups) > 0
     and (select count(*) from public.identified_responses) > 0, 'non-admin deletes removed nothing';
end $$;

-- Execute rights: the respondent and maintenance functions belong to service_role (the Worker) alone;
-- publish_form to signed-in users (it checks is_admin itself). PUBLIC grants count for every role here.
do $$ declare f text; r text; begin
  foreach f in array array['public.get_public_form(text)', 'public.submit_response(text, jsonb)',
      'public.submit_identified(text, jsonb, jsonb, text)', 'public.delete_identified(text)', 'public.purge_expired()',
      'public.track_page(text, integer, text)', 'public.submit_follow_up(text, text)', 'public.reshuffle_anonymous()'] loop
    foreach r in array array['anon', 'authenticated'] loop
      assert not has_function_privilege(r, f, 'execute'), format('%s must not execute %s', r, f);
    end loop;
    assert has_function_privilege('service_role', f, 'execute'), format('service_role executes %s', f);
  end loop;
  assert not has_function_privilege('anon', 'public.publish_form(uuid)', 'execute'), 'anon must not execute publish_form';
  assert has_function_privilege('authenticated', 'public.publish_form(uuid)', 'execute'), 'authenticated executes publish_form';
  -- every respondent function runs with an empty search_path
  assert not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                      where n.nspname = 'public' and p.prosecdef
                        and not coalesce(p.proconfig @> array['search_path=""'], false)), 'security definer functions pin search_path';
  -- and RLS is on for every table in public
  assert not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                      where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity), 'RLS on every table';
end $$;
\echo ALL SQL TESTS PASSED

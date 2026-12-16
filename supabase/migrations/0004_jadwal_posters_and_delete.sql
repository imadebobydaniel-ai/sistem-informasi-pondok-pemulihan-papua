-- HOTFIX-005-R08 schedule-only schema extension. Prepare and test locally only.

-- The private jadwal-posters bucket is provisioned through the Supabase
-- Storage Dashboard/API. Migrations must not write managed Storage metadata.

ALTER TABLE sipapua_schedule.occurrences ADD COLUMN IF NOT EXISTS poster_path text;
ALTER TABLE sipapua_schedule.member_projection ADD COLUMN IF NOT EXISTS poster_path text;

ALTER TABLE sipapua_schedule.occurrences DROP CONSTRAINT IF EXISTS occurrences_status_check;
ALTER TABLE sipapua_schedule.occurrences ADD CONSTRAINT occurrences_status_check
  CHECK(status IN ('draft','published','cancelled','deleted'));
ALTER TABLE sipapua_schedule.occurrences DROP CONSTRAINT IF EXISTS occurrences_check;
ALTER TABLE sipapua_schedule.occurrences DROP CONSTRAINT IF EXISTS occurrences_check1;
ALTER TABLE sipapua_schedule.occurrences ADD CONSTRAINT occurrences_time_range_check CHECK(start_time<end_time);
ALTER TABLE sipapua_schedule.occurrences ADD CONSTRAINT occurrences_publication_state_check
  CHECK((status='draft' AND published_at IS NULL) OR (status IN ('published','cancelled') AND published_at IS NOT NULL) OR status='deleted');
ALTER TABLE sipapua_schedule.audit DROP CONSTRAINT IF EXISTS audit_action_check;
ALTER TABLE sipapua_schedule.audit ADD CONSTRAINT audit_action_check
  CHECK(action IN ('create_draft','edit_draft','revise_published','publish','cancel','delete'));

ALTER FUNCTION sipapua_schedule.api_save_draft(jsonb) RENAME TO api_save_draft_r07;
REVOKE ALL ON FUNCTION sipapua_schedule.api_save_draft_r07(jsonb) FROM PUBLIC,schedule_runtime;
CREATE FUNCTION sipapua_schedule.api_save_draft(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,sipapua_schedule,sipapua_private AS $$
DECLARE
  v_schedule jsonb:=p->'schedule';
  v_id uuid;
  v_path text;
  v_previous_path text;
  v_result jsonb;
  v_supplied boolean;
BEGIN
  IF jsonb_typeof(v_schedule)<>'object' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='invalid_request'; END IF;
  v_supplied:=v_schedule ? 'posterPath';
  v_path:=v_schedule->>'posterPath';
  IF v_supplied AND v_path IS NOT NULL THEN
    IF coalesce(v_schedule->>'id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      OR v_path !~* ('^'||(v_schedule->>'id')||'/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|png|webp)$') THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='invalid_poster_path';
    END IF;
  END IF;
  v_schedule:=v_schedule-'posterPath';
  v_id:=(v_schedule->>'id')::uuid;
  SELECT poster_path INTO v_previous_path FROM sipapua_schedule.occurrences WHERE id=v_id;
  v_result:=sipapua_schedule.api_save_draft_r07(p||jsonb_build_object('schedule',v_schedule));
  IF coalesce((v_result->>'replayed')::boolean,false) AND v_supplied AND v_path IS DISTINCT FROM v_previous_path THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='operation_id_reused';
  END IF;
  IF v_supplied THEN
    UPDATE sipapua_schedule.occurrences SET poster_path=v_path WHERE id=v_id;
    UPDATE sipapua_schedule.member_projection SET poster_path=v_path WHERE id=v_id;
    v_result:=v_result||jsonb_build_object('posterPath',v_path);
  END IF;
  RETURN v_result;
END $$;
ALTER FUNCTION sipapua_schedule.api_save_draft(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_save_draft(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_save_draft(jsonb) TO schedule_runtime;

ALTER FUNCTION sipapua_schedule.api_publish(jsonb) RENAME TO api_publish_r07;
REVOKE ALL ON FUNCTION sipapua_schedule.api_publish_r07(jsonb) FROM PUBLIC,schedule_runtime;
CREATE FUNCTION sipapua_schedule.api_publish(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,sipapua_schedule,sipapua_private AS $$
DECLARE v_result jsonb; v_id uuid; v_path text;
BEGIN
  v_id:=(p->>'scheduleId')::uuid;
  v_result:=sipapua_schedule.api_publish_r07(p);
  SELECT poster_path INTO v_path FROM sipapua_schedule.occurrences WHERE id=v_id;
  UPDATE sipapua_schedule.member_projection SET poster_path=v_path WHERE id=v_id;
  RETURN v_result;
END $$;
ALTER FUNCTION sipapua_schedule.api_publish(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_publish(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_publish(jsonb) TO schedule_runtime;

CREATE FUNCTION sipapua_schedule.api_delete(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,sipapua_schedule,sipapua_private AS $$
DECLARE v_id uuid; v_op uuid; v_expected integer; v_old sipapua_schedule.occurrences%ROWTYPE;
  v_prior sipapua_schedule.audit%ROWTYPE; v_rev integer; v_now timestamptz; v_digest text; v_result jsonb;
BEGIN
  PERFORM sipapua_private.assert_actor(p,'delete');
  IF p-ARRAY['actorUid','actorRole','operationId','actorMac','action','scheduleId','expectedRevision']<>'{}'::jsonb THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='invalid_request';
  END IF;
  v_id:=(p->>'scheduleId')::uuid;v_op:=(p->>'operationId')::uuid;v_expected:=(p->>'expectedRevision')::integer;
  IF v_expected<1 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='invalid_schedule_id'; END IF;
  SELECT * INTO v_prior FROM sipapua_schedule.audit WHERE operation_id=v_op;
  IF FOUND THEN
    IF v_prior.action='delete' AND v_prior.occurrence_id=v_id AND v_prior.actor_uid=p->>'actorUid' THEN RETURN v_prior.result||jsonb_build_object('replayed',true); END IF;
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='operation_id_reused';
  END IF;
  SELECT * INTO v_old FROM sipapua_schedule.occurrences WHERE id=v_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='schedule_not_found'; END IF;
  IF v_old.status='deleted' OR v_old.revision<>v_expected THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='stale_or_non_editable'; END IF;
  v_rev:=v_old.revision+1;v_now:=clock_timestamp();
  v_digest:=encode(extensions.digest(convert_to('delete:'||v_id::text||':'||v_expected::text,'UTF8'),'sha256'),'hex');
  DELETE FROM sipapua_schedule.reservations WHERE occurrence_id=v_id;
  DELETE FROM sipapua_schedule.member_projection WHERE id=v_id;
  UPDATE sipapua_schedule.occurrences SET status='deleted',revision=v_rev,updated_at=v_now WHERE id=v_id;
  v_result:=jsonb_build_object('id',v_id,'revision',v_rev,'status','deleted','posterPath',v_old.poster_path);
  INSERT INTO sipapua_schedule.audit(operation_id,occurrence_id,revision,actor_uid,actor_role,action,from_status,to_status,intent_digest,result,recorded_at)
  VALUES(v_op,v_id,v_rev,p->>'actorUid',p->>'actorRole','delete',v_old.status,'deleted',v_digest,v_result,v_now);
  RETURN v_result;
END $$;
ALTER FUNCTION sipapua_schedule.api_delete(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_delete(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_delete(jsonb) TO schedule_runtime;

CREATE OR REPLACE FUNCTION sipapua_schedule.api_member_list(p jsonb)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,sipapua_schedule AS $$
SELECT coalesce(jsonb_agg(jsonb_build_object(
  'id',m.id,'area',m.area,'category',CASE m.category WHEN 'sunday-worship' THEN 'Ibadah Minggu' WHEN 'other-ministry' THEN 'Pelayanan lainnya' ELSE m.category END,
  'title',m.title,'date',m.service_date,'startTime',to_char(m.start_time,'HH24:MI'),'endTime',to_char(m.end_time,'HH24:MI'),
  'venue',m.venue_name,'leader',m.leader_name,'officers',m.officers,'theme',m.theme,'scripture',m.scripture,
  'publicNotes',m.public_notes,'status',m.status,'publishedAt',m.published_at,'posterPath',m.poster_path
) ORDER BY m.service_date,m.start_time,m.id),'[]'::jsonb)
FROM sipapua_schedule.member_projection m
WHERE m.status IN ('published','cancelled')
  AND (coalesce(p->>'area','')='' OR m.area=p->>'area')
  AND (coalesce(p->>'category','')='' OR lower(normalize(regexp_replace(btrim(CASE p->>'category' WHEN 'sunday-worship' THEN 'Ibadah Minggu' WHEN 'other-ministry' THEN 'Pelayanan lainnya' ELSE p->>'category' END),'\s+',' ','g'),NFKC))=lower(normalize(regexp_replace(btrim(CASE m.category WHEN 'sunday-worship' THEN 'Ibadah Minggu' WHEN 'other-ministry' THEN 'Pelayanan lainnya' ELSE m.category END),'\s+',' ','g'),NFKC)))
  AND (coalesce(p->>'from','')='' OR m.service_date>=(p->>'from')::date)
  AND (coalesce(p->>'to','')='' OR m.service_date<=(p->>'to')::date)
$$;
ALTER FUNCTION sipapua_schedule.api_member_list(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_member_list(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_member_list(jsonb) TO schedule_runtime;

CREATE OR REPLACE FUNCTION sipapua_schedule.broadcast_member_invalidation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,sipapua_schedule,realtime AS $$
BEGIN
  IF TG_OP='UPDATE' AND (to_jsonb(NEW)-ARRAY['category','poster_path'])=(to_jsonb(OLD)-ARRAY['category','poster_path']) THEN RETURN NEW; END IF;
  PERFORM realtime.send(jsonb_build_object('refresh',true),'schedule_changed','jadwal:member:published',true);
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
ALTER FUNCTION sipapua_schedule.broadcast_member_invalidation() OWNER TO schedule_owner;
REVOKE ALL ON FUNCTION sipapua_schedule.broadcast_member_invalidation() FROM PUBLIC;
DROP TRIGGER IF EXISTS jadwal_member_projection_invalidation ON sipapua_schedule.member_projection;
CREATE TRIGGER jadwal_member_projection_invalidation AFTER INSERT OR UPDATE OR DELETE ON sipapua_schedule.member_projection
FOR EACH ROW EXECUTE FUNCTION sipapua_schedule.broadcast_member_invalidation();


-- Local/approved migration candidate: resolve people inside the authenticated
-- schedule save transaction. No resource is created from an unauthenticated
-- request and display names are never treated as database identities.
CREATE OR REPLACE FUNCTION sipapua_private.resolve_person_resource(p_name text, p_selected uuid DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, sipapua_schedule, sipapua_private AS $$
DECLARE
  v_name text;
  v_normalized text;
  v_match_count integer;
  v_id uuid;
BEGIN
  v_name := regexp_replace(btrim(coalesce(p_name,'')), '\s+', ' ', 'g');
  IF length(v_name) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_resource_name';
  END IF;
  v_normalized := lower(normalize(v_name, NFKC));

  IF p_selected IS NOT NULL THEN
    SELECT r.id INTO v_id
      FROM sipapua_schedule.resources r
     WHERE r.id=p_selected AND r.kind='person' AND r.active
       AND lower(normalize(regexp_replace(btrim(r.display_name), '\s+', ' ', 'g'), NFKC))=v_normalized;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P0005', MESSAGE='resource_selection_mismatch'; END IF;
    RETURN v_id;
  END IF;

  -- Serialize creation for this normalized spelling. The lock prevents two
  -- concurrent drafts from creating duplicate history rows for one new name.
  PERFORM pg_advisory_xact_lock(hashtextextended('schedule-person:' || v_normalized, 0));
  SELECT count(*)::integer INTO v_match_count
    FROM sipapua_schedule.resources r
   WHERE r.kind='person' AND r.active
     AND lower(normalize(regexp_replace(btrim(r.display_name), '\s+', ' ', 'g'), NFKC))=v_normalized;
  IF v_match_count > 1 THEN RAISE EXCEPTION USING ERRCODE='P0003', MESSAGE='ambiguous_resource_name'; END IF;
  IF v_match_count = 1 THEN RAISE EXCEPTION USING ERRCODE='P0002', MESSAGE='resource_selection_required'; END IF;

  INSERT INTO sipapua_schedule.resources(id,kind,display_name,active)
  VALUES(gen_random_uuid(),'person',v_name,true)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
ALTER FUNCTION sipapua_private.resolve_person_resource(text,uuid) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_private.resolve_person_resource(text,uuid) FROM PUBLIC, schedule_runtime;
GRANT EXECUTE ON FUNCTION sipapua_private.resolve_person_resource(text,uuid) TO schedule_writer;

CREATE OR REPLACE FUNCTION sipapua_schedule.api_save_draft(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, sipapua_schedule, sipapua_private AS $$
DECLARE
  v_id uuid; v_op uuid; v_rev integer; v_expected integer; v_action text; v_digest text;
  v_old sipapua_schedule.occurrences%ROWTYPE; v_prior_audit sipapua_schedule.audit%ROWTYPE;
  v_schedule jsonb; v_now timestamptz; v_result jsonb;
  v_people uuid[]; v_officer jsonb; v_person uuid; v_exists boolean;
  v_start timestamptz; v_end timestamptz; v_venue text; v_leader text;
  v_public_officers jsonb; v_status text; v_leader_id uuid; v_leader_name text;
  v_officer_name text; v_officers jsonb := '[]'::jsonb;
BEGIN
  PERFORM sipapua_private.assert_actor(p,'save');
  v_op := (p->>'operationId')::uuid; v_expected := (p->>'expectedRevision')::integer; v_schedule := p->'schedule';
  IF v_expected < 0 OR jsonb_typeof(v_schedule) <> 'object' OR p - ARRAY['actorUid','actorRole','operationId','actorMac','action','expectedRevision','schedule'] <> '{}'::jsonb THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_request';
  END IF;
  IF v_schedule - ARRAY['id','area','category','title','date','startTime','endTime','venueId','leaderId','leaderName','officers','theme','scripture','publicNotes','internalNotes'] <> '{}'::jsonb THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_schedule_fields';
  END IF;
  IF coalesce(v_schedule->>'id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_schedule_id'; END IF;
  IF coalesce(v_schedule->>'area','') NOT IN ('ABE','STN','DYO','ARS1','ARS2') THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_area'; END IF;
  IF coalesce(v_schedule->>'category','') NOT IN ('sunday-worship','other-ministry') THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_category'; END IF;
  IF length(trim(coalesce(v_schedule->>'title',''))) NOT BETWEEN 1 AND 160 THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_title'; END IF;
  IF coalesce(v_schedule->>'date','') !~ '^\d{4}-\d{2}-\d{2}$' THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_date'; END IF;
  IF coalesce(v_schedule->>'startTime','') !~ '^([01]\d|2[0-3]):[0-5]\d$' THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_start_time'; END IF;
  IF coalesce(v_schedule->>'endTime','') !~ '^([01]\d|2[0-3]):[0-5]\d$' THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_end_time'; END IF;
  IF v_schedule->>'startTime' >= v_schedule->>'endTime' THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_time_range'; END IF;
  IF coalesce(v_schedule->>'venueId','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_venue'; END IF;
  IF (v_schedule ? 'leaderId' AND coalesce(v_schedule->>'leaderId','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
    OR (NOT (v_schedule ? 'leaderId') AND length(trim(coalesce(v_schedule->>'leaderName',''))) NOT BETWEEN 1 AND 120)
    OR (v_schedule ? 'leaderName' AND length(trim(coalesce(v_schedule->>'leaderName',''))) NOT BETWEEN 1 AND 120) THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_leader'; END IF;
  IF length(trim(coalesce(v_schedule->>'theme',''))) NOT BETWEEN 1 AND 150 THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_theme'; END IF;
  IF jsonb_typeof(coalesce(v_schedule->'officers','[]'::jsonb)) <> 'array' OR jsonb_array_length(coalesce(v_schedule->'officers','[]'::jsonb)) > 20 THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_officers'; END IF;

  v_id := (v_schedule->>'id')::uuid;
  SELECT * INTO v_old FROM sipapua_schedule.occurrences WHERE id = v_id FOR UPDATE;
  v_exists := FOUND;
  SELECT * INTO v_prior_audit FROM sipapua_schedule.audit WHERE operation_id=v_op;
  IF FOUND THEN
    IF v_prior_audit.action NOT IN ('create_draft','edit_draft','revise_published') THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='operation_id_reused'; END IF;
    v_action := v_prior_audit.action;
    v_digest := encode(extensions.digest(convert_to(v_action || ':' || v_expected::text || ':' || v_schedule::text,'UTF8'),'sha256'),'hex');
    IF v_prior_audit.occurrence_id=v_id AND v_prior_audit.actor_uid=p->>'actorUid' AND v_prior_audit.actor_role=p->>'actorRole' AND v_prior_audit.intent_digest=v_digest THEN
      RETURN v_prior_audit.result || jsonb_build_object('replayed',true);
    END IF;
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='operation_id_reused';
  END IF;
  IF v_expected = 0 THEN
    IF v_exists THEN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='schedule_exists'; END IF;
    v_action := 'create_draft'; v_rev := 1; v_status := 'draft';
  ELSE
    IF NOT v_exists OR v_old.revision <> v_expected OR v_old.status NOT IN ('draft','published') THEN
      RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='stale_or_non_editable';
    END IF;
    v_action := CASE WHEN v_old.status = 'published' THEN 'revise_published' ELSE 'edit_draft' END;
    v_rev := v_old.revision + 1; v_status := v_old.status;
  END IF;
  v_digest := encode(extensions.digest(convert_to(v_action || ':' || v_expected::text || ':' || v_schedule::text,'UTF8'),'sha256'),'hex');

  IF NOT EXISTS(SELECT 1 FROM sipapua_schedule.resources r WHERE r.id=(v_schedule->>'venueId')::uuid AND r.kind='venue' AND r.active) THEN
    RAISE EXCEPTION USING ERRCODE='P0005', MESSAGE='resource_selection_mismatch';
  END IF;
  IF v_schedule ? 'leaderId' THEN
    SELECT display_name INTO v_leader_name FROM sipapua_schedule.resources WHERE id=(v_schedule->>'leaderId')::uuid AND kind='person' AND active;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P0005', MESSAGE='resource_selection_mismatch'; END IF;
    IF v_schedule ? 'leaderName' AND lower(normalize(regexp_replace(btrim(v_schedule->>'leaderName'), '\s+', ' ', 'g'), NFKC)) <> lower(normalize(regexp_replace(btrim(v_leader_name), '\s+', ' ', 'g'), NFKC)) THEN
      RAISE EXCEPTION USING ERRCODE='P0005', MESSAGE='resource_selection_mismatch';
    END IF;
    v_leader_id := sipapua_private.resolve_person_resource(v_leader_name,(v_schedule->>'leaderId')::uuid);
  ELSE
    v_leader_name := regexp_replace(btrim(v_schedule->>'leaderName'), '\s+', ' ', 'g');
    v_leader_id := sipapua_private.resolve_person_resource(v_leader_name,NULL);
  END IF;
  v_schedule := jsonb_set(v_schedule,'{leaderId}',to_jsonb(v_leader_id),true);
  v_schedule := jsonb_set(v_schedule,'{leaderName}',to_jsonb(v_leader_name),true);
  v_people := ARRAY[v_leader_id];

  FOR v_officer IN SELECT value FROM jsonb_array_elements(coalesce(v_schedule->'officers','[]'::jsonb)) LOOP
    IF jsonb_typeof(v_officer) <> 'object' OR v_officer - ARRAY['personId','name','role'] <> '{}'::jsonb
      OR length(trim(coalesce(v_officer->>'role',''))) NOT BETWEEN 1 AND 80
      OR (v_officer ? 'personId' AND coalesce(v_officer->>'personId','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
      OR (NOT (v_officer ? 'personId') AND length(trim(coalesce(v_officer->>'name',''))) NOT BETWEEN 1 AND 120) THEN
      RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_officer';
    END IF;
    IF v_officer ? 'personId' THEN
      SELECT display_name INTO v_officer_name FROM sipapua_schedule.resources WHERE id=(v_officer->>'personId')::uuid AND kind='person' AND active;
      IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P0005', MESSAGE='resource_selection_mismatch'; END IF;
      IF v_officer ? 'name' AND lower(normalize(regexp_replace(btrim(v_officer->>'name'), '\s+', ' ', 'g'), NFKC)) <> lower(normalize(regexp_replace(btrim(v_officer_name), '\s+', ' ', 'g'), NFKC)) THEN
        RAISE EXCEPTION USING ERRCODE='P0005', MESSAGE='resource_selection_mismatch';
      END IF;
      v_person := sipapua_private.resolve_person_resource(v_officer_name,(v_officer->>'personId')::uuid);
    ELSE
      v_officer_name := regexp_replace(btrim(v_officer->>'name'), '\s+', ' ', 'g');
      v_person := sipapua_private.resolve_person_resource(v_officer_name,NULL);
    END IF;
    IF v_person = ANY(v_people) THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='duplicate_officer'; END IF;
    v_people := array_append(v_people,v_person);
    v_officers := v_officers || jsonb_build_array(jsonb_build_object('personId',v_person,'role',trim(v_officer->>'role')));
  END LOOP;
  v_schedule := jsonb_set(v_schedule,'{officers}',v_officers,true);

  v_now := clock_timestamp();
  IF v_status = 'published' THEN
    v_start := ((v_schedule->>'date')::date + (v_schedule->>'startTime')::time) AT TIME ZONE 'Asia/Jayapura';
    v_end := ((v_schedule->>'date')::date + (v_schedule->>'endTime')::time) AT TIME ZONE 'Asia/Jayapura';
    IF v_start >= v_end THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_wit_range'; END IF;
    SELECT display_name INTO v_venue FROM sipapua_schedule.resources WHERE id=(v_schedule->>'venueId')::uuid;
    SELECT display_name INTO v_leader FROM sipapua_schedule.resources WHERE id=(v_schedule->>'leaderId')::uuid;
    SELECT coalesce(jsonb_agg(jsonb_build_object('name',r.display_name,'role',o.value->>'role') ORDER BY o.ord),'[]'::jsonb) INTO v_public_officers
      FROM jsonb_array_elements(v_schedule->'officers') WITH ORDINALITY o(value,ord)
      JOIN sipapua_schedule.resources r ON r.id=(o.value->>'personId')::uuid;
    DELETE FROM sipapua_schedule.reservations WHERE occurrence_id=v_id;
    INSERT INTO sipapua_schedule.reservations(occurrence_id,resource_id,start_at,end_at)
      SELECT v_id,x,v_start,v_end FROM (SELECT (v_schedule->>'venueId')::uuid x UNION SELECT unnest(v_people)) q;
    UPDATE sipapua_schedule.occurrences SET revision=v_rev,area=v_schedule->>'area',category=v_schedule->>'category',title=trim(v_schedule->>'title'),
      service_date=(v_schedule->>'date')::date,start_time=(v_schedule->>'startTime')::time,end_time=(v_schedule->>'endTime')::time,
      venue_id=(v_schedule->>'venueId')::uuid,leader_id=(v_schedule->>'leaderId')::uuid,officers=v_schedule->'officers',
      theme=coalesce(v_schedule->>'theme',''),scripture=coalesce(v_schedule->>'scripture',''),public_notes=coalesce(v_schedule->>'publicNotes',''),
      internal_notes=coalesce(v_schedule->>'internalNotes',''),updated_at=v_now WHERE id=v_id AND status='published' AND revision=v_expected;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='stale_published_schedule'; END IF;
    UPDATE sipapua_schedule.member_projection SET revision=v_rev,area=CASE v_schedule->>'area' WHEN 'ABE' THEN 'abepura' WHEN 'STN' THEN 'sentani' WHEN 'DYO' THEN 'doyo' WHEN 'ARS1' THEN 'arso-1' ELSE 'arso-2' END,
      category=v_schedule->>'category',title=trim(v_schedule->>'title'),service_date=(v_schedule->>'date')::date,start_time=(v_schedule->>'startTime')::time,
      end_time=(v_schedule->>'endTime')::time,venue_name=v_venue,leader_name=v_leader,officers=v_public_officers,theme=coalesce(v_schedule->>'theme',''),
      scripture=coalesce(v_schedule->>'scripture',''),public_notes=coalesce(v_schedule->>'publicNotes',''),updated_at=v_now
      WHERE id=v_id AND published_at=v_old.published_at;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='projection_missing'; END IF;
    v_result := jsonb_build_object('id',v_id,'revision',v_rev,'status','published','publishedAt',v_old.published_at);
  ELSE
    INSERT INTO sipapua_schedule.occurrences(id,revision,status,area,category,title,service_date,start_time,end_time,venue_id,leader_id,officers,theme,scripture,public_notes,internal_notes,updated_at)
    VALUES(v_id,v_rev,'draft',v_schedule->>'area',v_schedule->>'category',trim(v_schedule->>'title'),(v_schedule->>'date')::date,(v_schedule->>'startTime')::time,(v_schedule->>'endTime')::time,
      (v_schedule->>'venueId')::uuid,(v_schedule->>'leaderId')::uuid,v_schedule->'officers',coalesce(v_schedule->>'theme',''),coalesce(v_schedule->>'scripture',''),coalesce(v_schedule->>'publicNotes',''),coalesce(v_schedule->>'internalNotes',''),v_now)
    ON CONFLICT(id) DO UPDATE SET revision=EXCLUDED.revision, area=EXCLUDED.area, category=EXCLUDED.category, title=EXCLUDED.title, service_date=EXCLUDED.service_date,
      start_time=EXCLUDED.start_time, end_time=EXCLUDED.end_time, venue_id=EXCLUDED.venue_id, leader_id=EXCLUDED.leader_id, officers=EXCLUDED.officers,
      theme=EXCLUDED.theme, scripture=EXCLUDED.scripture, public_notes=EXCLUDED.public_notes, internal_notes=EXCLUDED.internal_notes, updated_at=v_now;
    v_result := jsonb_build_object('id',v_id,'revision',v_rev,'status','draft');
  END IF;
  INSERT INTO sipapua_schedule.audit(operation_id,occurrence_id,revision,actor_uid,actor_role,action,from_status,to_status,intent_digest,result,recorded_at)
  VALUES(v_op,v_id,v_rev,p->>'actorUid',p->>'actorRole',v_action,CASE WHEN v_expected=0 THEN NULL ELSE v_old.status END,v_status,v_digest,v_result,v_now);
  RETURN v_result;
END $$;
ALTER FUNCTION sipapua_schedule.api_save_draft(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_save_draft(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_save_draft(jsonb) TO schedule_runtime;

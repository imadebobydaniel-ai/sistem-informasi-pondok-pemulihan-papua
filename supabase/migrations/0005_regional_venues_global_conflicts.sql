-- HOTFIX-005-R09 schedule-only migration. Local candidate only; do not apply to hosted DB.
-- Existing venue rows are retained inactive as legacy identities. Every legacy venue
-- is copied to one identity per region, and occurrences/reservations are remapped.

ALTER TABLE sipapua_schedule.resources ADD COLUMN area text;

CREATE TEMP TABLE r09_venue_identity_map (
  old_id uuid NOT NULL,
  area text NOT NULL,
  new_id uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY(old_id,area), UNIQUE(new_id)
) ON COMMIT DROP;
INSERT INTO r09_venue_identity_map(old_id,area)
SELECT r.id,a.area FROM sipapua_schedule.resources r
CROSS JOIN (VALUES('ABE'),('STN'),('DYO'),('ARS1'),('ARS2')) AS a(area)
WHERE r.kind='venue';

INSERT INTO sipapua_schedule.resources(id,kind,display_name,active,area)
SELECT m.new_id,'venue',old.display_name,old.active,m.area
FROM r09_venue_identity_map m
JOIN sipapua_schedule.resources old ON old.id=m.old_id;

UPDATE sipapua_schedule.reservations reservation
SET resource_id=map.new_id
FROM sipapua_schedule.occurrences occurrence
JOIN r09_venue_identity_map map ON map.old_id=occurrence.venue_id AND map.area=occurrence.area
WHERE reservation.occurrence_id=occurrence.id AND reservation.resource_id=occurrence.venue_id;

UPDATE sipapua_schedule.occurrences occurrence
SET venue_id=map.new_id
FROM r09_venue_identity_map map
WHERE occurrence.venue_id=map.old_id AND occurrence.area=map.area;

UPDATE sipapua_schedule.resources SET active=false WHERE kind='venue' AND area IS NULL;
ALTER TABLE sipapua_schedule.resources ADD CONSTRAINT resources_area_contract_check CHECK (
  (kind='person' AND area IS NULL) OR
  (kind='venue' AND (area IN ('ABE','STN','DYO','ARS1','ARS2') OR (area IS NULL AND active=false)))
);

CREATE OR REPLACE FUNCTION sipapua_schedule.api_resource_list(p jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,sipapua_schedule,sipapua_private AS $$
BEGIN
  PERFORM sipapua_private.assert_actor(p,'resource_read');
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
    'id',r.id,'kind',r.kind,'name',r.display_name,'active',r.active,'area',r.area
  ) ORDER BY r.kind,r.area,r.display_name,r.id) FROM sipapua_schedule.resources r),'[]'::jsonb);
END $$;
ALTER FUNCTION sipapua_schedule.api_resource_list(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_resource_list(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_resource_list(jsonb) TO schedule_runtime;

ALTER FUNCTION sipapua_schedule.api_save_draft(jsonb) RENAME TO api_save_draft_r08;
REVOKE ALL ON FUNCTION sipapua_schedule.api_save_draft_r08(jsonb) FROM PUBLIC,schedule_runtime;
CREATE FUNCTION sipapua_schedule.api_save_draft(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,sipapua_schedule,sipapua_private AS $$
DECLARE v_schedule jsonb:=p->'schedule'; v_area text; v_venue uuid; v_result jsonb;
BEGIN
  IF jsonb_typeof(v_schedule)<>'object' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='invalid_request'; END IF;
  v_area:=v_schedule->>'area';
  IF v_area NOT IN ('ABE','STN','DYO','ARS1','ARS2') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='invalid_area'; END IF;
  IF coalesce(v_schedule->>'venueId','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='invalid_venue';
  END IF;
  v_venue:=(v_schedule->>'venueId')::uuid;
  IF NOT EXISTS(SELECT 1 FROM sipapua_schedule.resources r WHERE r.id=v_venue AND r.kind='venue' AND r.active AND r.area=v_area) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='invalid_venue_region';
  END IF;
  v_result:=sipapua_schedule.api_save_draft_r08(p);
  RETURN v_result;
END $$;
ALTER FUNCTION sipapua_schedule.api_save_draft(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_save_draft(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_save_draft(jsonb) TO schedule_runtime;

ALTER FUNCTION sipapua_schedule.api_publish(jsonb) RENAME TO api_publish_r08;
REVOKE ALL ON FUNCTION sipapua_schedule.api_publish_r08(jsonb) FROM PUBLIC,schedule_runtime;
CREATE FUNCTION sipapua_schedule.api_publish(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,sipapua_schedule,sipapua_private AS $$
DECLARE v_id uuid; v_area text; v_venue_area text; v_result jsonb;
BEGIN
  v_id:=(p->>'scheduleId')::uuid;
  SELECT o.area,r.area INTO v_area,v_venue_area
  FROM sipapua_schedule.occurrences o JOIN sipapua_schedule.resources r ON r.id=o.venue_id
  WHERE o.id=v_id AND r.kind='venue' AND r.active;
  IF NOT FOUND OR v_area IS DISTINCT FROM v_venue_area THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='invalid_venue_region'; END IF;
  v_result:=sipapua_schedule.api_publish_r08(p);
  RETURN v_result;
END $$;
ALTER FUNCTION sipapua_schedule.api_publish(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_publish(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_publish(jsonb) TO schedule_runtime;

CREATE FUNCTION sipapua_schedule.api_conflict_details(p jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,sipapua_schedule,sipapua_private AS $$
DECLARE v_id uuid; v_requested sipapua_schedule.occurrences%ROWTYPE; v_start timestamptz; v_end timestamptz; v_schedule jsonb:=p->'schedule';
BEGIN
  PERFORM sipapua_private.assert_actor(p,'admin_read');
  IF p-ARRAY['actorUid','actorRole','operationId','actorMac','action','scheduleId','schedule']<>'{}'::jsonb THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='invalid_request'; END IF;
  v_id:=(p->>'scheduleId')::uuid;
  SELECT * INTO v_requested FROM sipapua_schedule.occurrences WHERE id=v_id;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='schedule_not_found'; END IF;
  IF v_schedule IS NOT NULL THEN
    IF jsonb_typeof(v_schedule)<>'object' OR v_schedule->>'id'<>v_id::text OR v_schedule->>'area' NOT IN ('ABE','STN','DYO','ARS1','ARS2')
      OR coalesce(v_schedule->>'date','') !~ '^\d{4}-\d{2}-\d{2}$' OR coalesce(v_schedule->>'startTime','') !~ '^([01]\d|2[0-3]):[0-5]\d$'
      OR coalesce(v_schedule->>'endTime','') !~ '^([01]\d|2[0-3]):[0-5]\d$'
      OR coalesce(v_schedule->>'venueId','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      OR (nullif(v_schedule->>'leaderId','') IS NOT NULL AND v_schedule->>'leaderId' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
      OR jsonb_typeof(v_schedule->'officers')<>'array' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='invalid_request'; END IF;
    v_requested.area:=v_schedule->>'area';v_requested.title:=v_schedule->>'title';v_requested.service_date:=(v_schedule->>'date')::date;
    v_requested.start_time:=(v_schedule->>'startTime')::time;v_requested.end_time:=(v_schedule->>'endTime')::time;
    v_requested.venue_id:=(v_schedule->>'venueId')::uuid;v_requested.leader_id:=nullif(v_schedule->>'leaderId','')::uuid;v_requested.officers:=v_schedule->'officers';
  END IF;
  v_start:=(v_requested.service_date+v_requested.start_time) AT TIME ZONE 'Asia/Jayapura';
  v_end:=(v_requested.service_date+v_requested.end_time) AT TIME ZONE 'Asia/Jayapura';
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'type',resource.kind,
      'name',resource.display_name,
      'requestedRole',CASE WHEN resource.kind='venue' THEN 'Lokasi gereja' WHEN v_requested.leader_id=reservation.resource_id THEN 'Pelayan firman' ELSE coalesce((SELECT officer.value->>'role' FROM jsonb_array_elements(v_requested.officers) officer(value) WHERE officer.value->>'personId'=reservation.resource_id::text LIMIT 1),'Petugas pelayanan') END,
      'existingRole',CASE WHEN resource.kind='venue' THEN 'Lokasi gereja' WHEN existing.leader_id=reservation.resource_id THEN 'Pelayan firman' ELSE coalesce((SELECT officer.value->>'role' FROM jsonb_array_elements(existing.officers) officer(value) WHERE officer.value->>'personId'=reservation.resource_id::text LIMIT 1),'Petugas pelayanan') END,
      'requestedTitle',v_requested.title,'requestedArea',CASE v_requested.area WHEN 'ABE' THEN 'Abepura' WHEN 'STN' THEN 'Sentani' WHEN 'DYO' THEN 'Doyo' WHEN 'ARS1' THEN 'Arso 1' ELSE 'Arso 2' END,
      'requestedDate',to_char(v_requested.service_date,'YYYY-MM-DD'),'requestedStart',to_char(v_requested.start_time,'HH24:MI'),'requestedEnd',to_char(v_requested.end_time,'HH24:MI'),
      'existingTitle',existing.title,'existingArea',CASE existing.area WHEN 'ABE' THEN 'Abepura' WHEN 'STN' THEN 'Sentani' WHEN 'DYO' THEN 'Doyo' WHEN 'ARS1' THEN 'Arso 1' ELSE 'Arso 2' END,
      'existingDate',to_char(existing.service_date,'YYYY-MM-DD'),'existingStart',to_char(existing.start_time,'HH24:MI'),'existingEnd',to_char(existing.end_time,'HH24:MI')
    ) ORDER BY existing.service_date,existing.start_time,resource.display_name)
    FROM sipapua_schedule.reservations reservation
    JOIN sipapua_schedule.occurrences existing ON existing.id=reservation.occurrence_id AND existing.status='published'
    JOIN sipapua_schedule.resources resource ON resource.id=reservation.resource_id
    WHERE reservation.occurrence_id<>v_id
      AND reservation.start_at<v_end AND v_start<reservation.end_at
      AND (reservation.resource_id=v_requested.venue_id OR reservation.resource_id=v_requested.leader_id OR EXISTS(SELECT 1 FROM jsonb_array_elements(v_requested.officers) officer(value) WHERE officer.value->>'personId'=reservation.resource_id::text))
  ),'[]'::jsonb);
END $$;
ALTER FUNCTION sipapua_schedule.api_conflict_details(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_conflict_details(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_conflict_details(jsonb) TO schedule_runtime;

-- This is the final migration in the ordered deployment package. The executor
-- has needed owner/writer membership and temporary schema CREATE only through
-- this point. Remove those temporary grants after every owner transfer and
-- CREATE OR REPLACE operation across migrations 0001-0005 has completed.
SET ROLE schedule_owner;
REVOKE CREATE ON SCHEMA sipapua_schedule, sipapua_private FROM schedule_writer;
DO $$
BEGIN
  EXECUTE format('REVOKE CREATE ON SCHEMA sipapua_schedule, sipapua_private FROM %I', session_user);
END $$;
RESET ROLE;
REVOKE schedule_owner, schedule_writer FROM CURRENT_USER;



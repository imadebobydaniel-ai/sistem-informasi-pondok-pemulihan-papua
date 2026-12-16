-- Schedule-only category history and compatibility adapter.
-- Apply locally for HOTFIX-005-R07 verification; do not apply to production here.

CREATE TABLE sipapua_schedule.category_history (
  normalized_name text PRIMARY KEY CHECK (length(normalized_name) BETWEEN 1 AND 160),
  display_name text NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE sipapua_schedule.category_history OWNER TO schedule_owner;
ALTER TABLE sipapua_schedule.category_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE sipapua_schedule.category_history FORCE ROW LEVEL SECURITY;
CREATE POLICY writer_only ON sipapua_schedule.category_history TO schedule_writer USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON sipapua_schedule.category_history TO schedule_writer;

INSERT INTO sipapua_schedule.category_history(normalized_name,display_name) VALUES
  ('ibadah minggu','Ibadah Minggu'),
  ('pelayanan lainnya','Pelayanan lainnya')
ON CONFLICT(normalized_name) DO NOTHING;
INSERT INTO sipapua_schedule.category_history(normalized_name,display_name)
SELECT lower(normalize(regexp_replace(btrim(category), '\s+', ' ', 'g'), NFKC)), min(regexp_replace(btrim(category), '\s+', ' ', 'g'))
FROM sipapua_schedule.occurrences
WHERE category NOT IN ('sunday-worship','other-ministry')
GROUP BY 1
ON CONFLICT(normalized_name) DO NOTHING;

ALTER TABLE sipapua_schedule.occurrences DROP CONSTRAINT IF EXISTS occurrences_category_check;
ALTER TABLE sipapua_schedule.occurrences ADD CONSTRAINT occurrences_category_check
  CHECK (length(trim(category)) BETWEEN 1 AND 80);
ALTER TABLE sipapua_schedule.member_projection DROP CONSTRAINT IF EXISTS member_projection_category_check;
ALTER TABLE sipapua_schedule.member_projection ADD CONSTRAINT member_projection_category_check
  CHECK (length(trim(category)) BETWEEN 1 AND 80);

ALTER FUNCTION sipapua_schedule.api_save_draft(jsonb) RENAME TO api_save_draft_base;
REVOKE ALL ON FUNCTION sipapua_schedule.api_save_draft_base(jsonb) FROM PUBLIC, schedule_runtime;

CREATE FUNCTION sipapua_schedule.api_save_draft(p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, sipapua_schedule, sipapua_private AS $$
DECLARE
  v_schedule jsonb := p->'schedule';
  v_requested text;
  v_key text;
  v_display text;
  v_base_value text;
  v_is_legacy boolean := false;
  v_result jsonb;
  v_id uuid;
BEGIN
  v_requested := regexp_replace(btrim(coalesce(v_schedule->>'category','')), '\s+', ' ', 'g');
  IF length(v_requested) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_category';
  END IF;
  v_key := lower(normalize(v_requested,NFKC));
  IF v_requested = 'sunday-worship' THEN
    v_display := 'Ibadah Minggu'; v_base_value := 'sunday-worship'; v_is_legacy := true;
  ELSIF v_requested = 'other-ministry' THEN
    v_display := 'Pelayanan lainnya'; v_base_value := 'other-ministry'; v_is_legacy := true;
  ELSE
    INSERT INTO sipapua_schedule.category_history(normalized_name,display_name)
    VALUES(v_key,v_requested)
    ON CONFLICT(normalized_name) DO UPDATE SET normalized_name=EXCLUDED.normalized_name
    RETURNING display_name INTO v_display;
    -- The legacy routine remains the single transactional writer for all
    -- existing fields, revisions, reservations, conflicts and audit records.
    v_base_value := 'other-ministry';
  END IF;
  v_schedule := jsonb_set(v_schedule,'{category}',to_jsonb(v_base_value),true);
  v_result := sipapua_schedule.api_save_draft_base(p || jsonb_build_object('schedule',v_schedule));
  v_id := (p->'schedule'->>'id')::uuid;
  UPDATE sipapua_schedule.occurrences SET category=CASE WHEN v_is_legacy THEN v_base_value ELSE v_display END
    WHERE id=v_id;
  UPDATE sipapua_schedule.member_projection SET category=v_display
    WHERE id=v_id;
  RETURN v_result;
END $$;
ALTER FUNCTION sipapua_schedule.api_save_draft(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_save_draft(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_save_draft(jsonb) TO schedule_runtime;

CREATE FUNCTION sipapua_schedule.api_category_list(p jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, sipapua_schedule, sipapua_private AS $$
BEGIN
  PERFORM sipapua_private.assert_actor(p,'resource_read');
  RETURN coalesce((SELECT jsonb_agg(display_name ORDER BY normalized_name)
    FROM sipapua_schedule.category_history),'[]'::jsonb);
END $$;
ALTER FUNCTION sipapua_schedule.api_category_list(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_category_list(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_category_list(jsonb) TO schedule_runtime;

CREATE OR REPLACE FUNCTION sipapua_schedule.broadcast_member_invalidation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, sipapua_schedule, realtime AS $$
BEGIN
  -- Category-only label normalization follows the base writer in the same
  -- transaction. That writer already emitted the necessary projection event.
  IF TG_OP='UPDATE' AND (to_jsonb(NEW)-'category')=(to_jsonb(OLD)-'category') THEN
    RETURN NEW;
  END IF;
  PERFORM realtime.send(jsonb_build_object('refresh',true),'schedule_changed','jadwal:member:published',true);
  RETURN NEW;
END $$;
ALTER FUNCTION sipapua_schedule.broadcast_member_invalidation() OWNER TO schedule_owner;
REVOKE ALL ON FUNCTION sipapua_schedule.broadcast_member_invalidation() FROM PUBLIC;

CREATE OR REPLACE FUNCTION sipapua_schedule.api_member_list(p jsonb)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, sipapua_schedule AS $$
SELECT coalesce(jsonb_agg(jsonb_build_object(
  'id',m.id,'area',m.area,'category',CASE m.category WHEN 'sunday-worship' THEN 'Ibadah Minggu' WHEN 'other-ministry' THEN 'Pelayanan lainnya' ELSE m.category END,
  'title',m.title,'date',m.service_date,'startTime',to_char(m.start_time,'HH24:MI'),'endTime',to_char(m.end_time,'HH24:MI'),
  'venue',m.venue_name,'leader',m.leader_name,'officers',m.officers,'theme',m.theme,'scripture',m.scripture,
  'publicNotes',m.public_notes,'status',m.status,'publishedAt',m.published_at
) ORDER BY m.service_date,m.start_time,m.id),'[]'::jsonb)
FROM sipapua_schedule.member_projection m
WHERE m.status IN ('published','cancelled')
  AND (coalesce(p->>'area','') = '' OR m.area=p->>'area')
  AND (coalesce(p->>'category','') = '' OR
    lower(normalize(regexp_replace(btrim(CASE p->>'category' WHEN 'sunday-worship' THEN 'Ibadah Minggu' WHEN 'other-ministry' THEN 'Pelayanan lainnya' ELSE p->>'category' END), '\s+', ' ', 'g'),NFKC)) =
    lower(normalize(regexp_replace(btrim(CASE m.category WHEN 'sunday-worship' THEN 'Ibadah Minggu' WHEN 'other-ministry' THEN 'Pelayanan lainnya' ELSE m.category END), '\s+', ' ', 'g'),NFKC)))
  AND (coalesce(p->>'from','') = '' OR m.service_date >= (p->>'from')::date)
  AND (coalesce(p->>'to','') = '' OR m.service_date <= (p->>'to')::date)
$$;
ALTER FUNCTION sipapua_schedule.api_member_list(jsonb) OWNER TO schedule_writer;
REVOKE ALL ON FUNCTION sipapua_schedule.api_member_list(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sipapua_schedule.api_member_list(jsonb) TO schedule_runtime;

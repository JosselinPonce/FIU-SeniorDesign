-- Review and stage manually. Apply only to a verified project after dashboard cutover.
BEGIN;

CREATE SCHEMA IF NOT EXISTS secure_telemetry_private;
REVOKE ALL ON SCHEMA secure_telemetry_private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA secure_telemetry_private TO authenticated;
CREATE TABLE secure_telemetry_private.owners (
  driver uuid PRIMARY KEY,
  account uuid NOT NULL REFERENCES auth.users(id)
);
CREATE TABLE secure_telemetry_private.viewers (
  driver uuid NOT NULL REFERENCES secure_telemetry_private.owners(driver),
  account uuid NOT NULL REFERENCES auth.users(id),
  PRIMARY KEY (driver, account)
);
CREATE TABLE secure_telemetry_private.receipts (
  target text NOT NULL,
  record_id uuid NOT NULL,
  driver uuid NOT NULL REFERENCES secure_telemetry_private.owners(driver),
  revision bigint NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (target, record_id)
);
REVOKE ALL ON ALL TABLES IN SCHEMA secure_telemetry_private FROM PUBLIC, anon, authenticated;

CREATE FUNCTION secure_telemetry_private.owns(driver uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM secure_telemetry_private.owners o
    WHERE o.driver = $1 AND o.account = auth.uid()
      AND auth.jwt() -> 'app_metadata' -> 'telemetry_enrolled' = 'true'::jsonb
      AND NOT coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false));
$$;
REVOKE ALL ON FUNCTION secure_telemetry_private.owns(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION secure_telemetry_private.owns(uuid) TO authenticated;

CREATE FUNCTION secure_telemetry_private.can_read(driver uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT secure_telemetry_private.owns($1) OR EXISTS (
    SELECT 1 FROM secure_telemetry_private.viewers v
    WHERE v.driver = $1 AND v.account = auth.uid()
      AND NOT coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false));
$$;
REVOKE ALL ON FUNCTION secure_telemetry_private.can_read(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION secure_telemetry_private.can_read(uuid) TO authenticated;

DO $$
DECLARE item record; predicate text;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('driver_profiles','id'), ('drive_sessions','profile_id'), ('threshold_history','profile_id'),
    ('telemetry_events','session_id'), ('drive_alerts','session_id'), ('session_archives','session_id')
  ) AS specs(name, link)
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', item.name);
    EXECUTE format('DROP POLICY IF EXISTS prototype_all ON public.%I', item.name);
    IF EXISTS (SELECT FROM pg_policies WHERE schemaname='public' AND tablename=item.name) THEN
      RAISE EXCEPTION 'Review existing telemetry policies on % before cutover', item.name;
    END IF;
    IF item.link = 'session_id' THEN
      predicate := format('EXISTS (SELECT 1 FROM public.drive_sessions d WHERE d.id = %I.session_id AND secure_telemetry_private.can_read(d.profile_id))', item.name);
    ELSE
      predicate := format('secure_telemetry_private.can_read(%I)', item.link);
    END IF;
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', item.name);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', item.name);
    EXECUTE format('CREATE POLICY secure_read_v1 ON public.%I FOR SELECT TO authenticated USING (%s)', item.name, predicate);
  END LOOP;
END $$;

-- These legacy feeds have no verified account/driver linkage. Retain every row.
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['incidents', 'test_readings'] LOOP
    IF to_regclass(format('public.%I', relation)) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', relation);
    EXECUTE format('CREATE POLICY secure_quarantine_v1 ON public.%I AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)', relation);
    IF EXISTS (SELECT FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = relation) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime DROP TABLE public.%I', relation);
    END IF;
  END LOOP;
END $$;

ALTER VIEW public.active_sessions SET (security_invoker = true);
ALTER VIEW public.session_summaries SET (security_invoker = true);
ALTER VIEW public.driver_baselines SET (security_invoker = true);
REVOKE ALL ON public.active_sessions, public.session_summaries, public.driver_baselines FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.active_sessions, public.session_summaries, public.driver_baselines TO authenticated;

-- Retain legacy archive names for owned reads and allow only immutable, hash-named uploads.
DROP POLICY IF EXISTS "archives prototype read" ON storage.objects;
DROP POLICY IF EXISTS "archives prototype insert" ON storage.objects;
DROP POLICY IF EXISTS "archives prototype update" ON storage.objects;
DROP POLICY IF EXISTS "archives prototype delete" ON storage.objects;
UPDATE storage.buckets SET public = false WHERE id = 'session-archives';
CREATE FUNCTION secure_telemetry_private.archive_access(object_name text, write_access boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.drive_sessions d
    WHERE $1 ~ '^[0-9a-f-]{36}(-[0-9a-f]{64})?\.ppga$'
      AND d.id::text = left($1,36)
      AND CASE WHEN $2 THEN secure_telemetry_private.owns(d.profile_id)
               ELSE secure_telemetry_private.can_read(d.profile_id) END);
$$;
REVOKE ALL ON FUNCTION secure_telemetry_private.archive_access(text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION secure_telemetry_private.archive_access(text, boolean) TO authenticated;

-- Restrictive rules also apply if other bucket policies are present.
CREATE POLICY archive_no_anon_v1 ON storage.objects AS RESTRICTIVE FOR ALL TO anon
  USING (bucket_id <> 'session-archives') WITH CHECK (bucket_id <> 'session-archives');
CREATE POLICY archive_read_fence_v1 ON storage.objects AS RESTRICTIVE FOR SELECT TO authenticated
  USING (bucket_id <> 'session-archives' OR secure_telemetry_private.archive_access(name, false));
CREATE POLICY archive_read_v1 ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'session-archives' AND secure_telemetry_private.archive_access(name, false));
CREATE POLICY archive_insert_fence_v1 ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (bucket_id <> 'session-archives' OR
    (name ~ '^[0-9a-f-]{36}-[0-9a-f]{64}\.ppga$' AND secure_telemetry_private.archive_access(name, true)));
CREATE POLICY archive_insert_v1 ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'session-archives' AND name ~ '^[0-9a-f-]{36}-[0-9a-f]{64}\.ppga$'
    AND secure_telemetry_private.archive_access(name, true));
CREATE POLICY archive_no_update_v1 ON storage.objects AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (bucket_id <> 'session-archives') WITH CHECK (bucket_id <> 'session-archives');
CREATE POLICY archive_no_delete_v1 ON storage.objects AS RESTRICTIVE FOR DELETE TO authenticated
  USING (bucket_id <> 'session-archives');

CREATE FUNCTION public.verify_secure_telemetry_v1(driver uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT secure_telemetry_private.owns($1);
$$;
REVOKE ALL ON FUNCTION public.verify_secure_telemetry_v1(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_secure_telemetry_v1(uuid) TO authenticated;

CREATE FUNCTION public.write_secure_telemetry_v1(driver uuid, target text, entries jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  item jsonb; payload jsonb; current_row jsonb; normalized jsonb; saved_row jsonb;
  receipt secure_telemetry_private.receipts%ROWTYPE;
  pk text; link text; row_id uuid; existing_driver uuid; revision bigint;
  cols text; assignments text; result jsonb := '[]'::jsonb;
BEGIN
  IF NOT secure_telemetry_private.owns(driver) THEN
    RAISE EXCEPTION 'Telemetry authorization required' USING ERRCODE = '42501';
  END IF;
  IF target IS NULL OR target NOT IN ('driver_profiles','drive_sessions','telemetry_events','drive_alerts','threshold_history','session_archives')
     OR entries IS NULL OR jsonb_typeof(entries) <> 'array' OR jsonb_array_length(entries) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Unsupported telemetry batch' USING ERRCODE = '22023';
  END IF;
  pk := CASE WHEN target = 'session_archives' THEN 'session_id' ELSE 'id' END;
  link := CASE WHEN target = 'driver_profiles' THEN 'id'
    WHEN target IN ('drive_sessions','threshold_history') THEN 'profile_id' ELSE 'session_id' END;

  -- Serialize a driver's writes, including first inserts. This also orders retries.
  PERFORM pg_advisory_xact_lock(hashtextextended(driver::text, 0));
  FOR item IN SELECT value FROM jsonb_array_elements(entries) LOOP
    payload := item->'row';
    row_id := (payload->>pk)::uuid;
    IF row_id IS NULL OR payload->>link IS NULL THEN RAISE EXCEPTION 'Missing record identity'; END IF;
    IF link = 'session_id' THEN
      SELECT profile_id INTO existing_driver FROM public.drive_sessions WHERE id=(payload->>link)::uuid;
    ELSE existing_driver := (payload->>link)::uuid;
    END IF;
    IF existing_driver IS DISTINCT FROM driver THEN RAISE EXCEPTION 'Telemetry authorization required' USING ERRCODE='42501'; END IF;
    IF target='session_archives' AND (
      (payload->>'sha256') !~ '^[0-9a-f]{64}$' OR
      (payload->>'storage_path') IS DISTINCT FROM row_id::text || '-' || (payload->>'sha256') || '.ppga' OR
      NOT EXISTS (SELECT FROM storage.objects WHERE bucket_id='session-archives' AND name=payload->>'storage_path')
    ) THEN RAISE EXCEPTION 'Waveform object has not been accepted'; END IF;

    IF EXISTS (SELECT FROM jsonb_object_keys(payload) k WHERE NOT EXISTS (
      SELECT FROM pg_attribute WHERE attrelid=to_regclass('public.'||target) AND attnum>0
      AND NOT attisdropped AND attgenerated='' AND attidentity='' AND attname=k
    )) THEN RAISE EXCEPTION 'Unexpected telemetry field'; END IF;
    EXECUTE format('SELECT to_jsonb(t) FROM jsonb_populate_record(NULL::public.%I, $1) t',target)
      INTO normalized USING payload;
    EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE %I=$1 FOR UPDATE',target,pk) INTO current_row USING row_id;
    IF current_row IS NOT NULL AND (current_row->>link) IS DISTINCT FROM (payload->>link) THEN
      RAISE EXCEPTION 'Conflicting record identity' USING ERRCODE='40001';
    END IF;
    SELECT * INTO receipt FROM secure_telemetry_private.receipts r
      WHERE r.target=write_secure_telemetry_v1.target AND r.record_id=row_id;
    IF receipt.record_id IS NOT NULL AND (receipt.driver<>driver OR receipt.snapshot IS DISTINCT FROM current_row) THEN
      RAISE EXCEPTION 'Conflicting remote revision' USING ERRCODE='40001';
    END IF;

    IF current_row IS NOT NULL AND NOT EXISTS (
      SELECT FROM jsonb_object_keys(payload) k WHERE normalized->k IS DISTINCT FROM current_row->k
    ) THEN
      revision := coalesce(receipt.revision,1);
      saved_row := current_row;
    ELSE
      IF current_row IS NOT NULL AND (receipt.revision IS NULL OR item->>'revision' IS DISTINCT FROM receipt.revision::text) THEN
        RAISE EXCEPTION 'Conflicting remote revision' USING ERRCODE='40001';
      END IF;
      SELECT string_agg(format('%I',k),',' ORDER BY k), string_agg(format('%I=r.%I',k,k),',' ORDER BY k)
        INTO cols,assignments FROM jsonb_object_keys(payload) k;
      IF current_row IS NULL THEN
        EXECUTE format('INSERT INTO public.%1$I AS t (%2$s) SELECT %2$s FROM jsonb_populate_record(NULL::public.%1$I,$1) RETURNING to_jsonb(t)',target,cols)
          INTO saved_row USING payload;
      ELSE
        EXECUTE format('UPDATE public.%1$I t SET %2$s FROM jsonb_populate_record(NULL::public.%1$I,$1) r WHERE t.%3$I=$2 RETURNING to_jsonb(t)',target,assignments,pk)
          INTO saved_row USING payload,row_id;
      END IF;
      revision := coalesce(receipt.revision,0)+1;
    END IF;
    INSERT INTO secure_telemetry_private.receipts VALUES (target,row_id,driver,revision,saved_row)
      ON CONFLICT ON CONSTRAINT receipts_pkey DO UPDATE SET revision=excluded.revision, snapshot=excluded.snapshot;
    result := result || jsonb_build_array(revision::text);
  END LOOP;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.write_secure_telemetry_v1(uuid,text,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.write_secure_telemetry_v1(uuid,text,jsonb) TO authenticated;
COMMIT;

const RPC = new Set(["api_save_draft", "api_publish", "api_cancel", "api_delete", "api_admin_list", "api_audit_list", "api_member_list", "api_resource_list", "api_category_list", "api_conflict_details"]);
export async function createScheduleRepository({ databaseUrl, runtimeRole, projectRef, hmacSecret, hostedTls, postgresFactory }: {
  databaseUrl: string;
  runtimeRole: string;
  projectRef: string;
  hmacSecret: string;
  hostedTls?: { approvedHostname: string; caPem?: string };
  postgresFactory: (options: Record<string, unknown>) => any;
}) {
  const url = new URL(databaseUrl);
  const username = decodeURIComponent(url.username);
  const allowedUsername = username === runtimeRole || username === `${runtimeRole}.${projectRef}`;
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.username || !url.password || runtimeRole !== "schedule_runtime" || !/^[a-z0-9]{8,30}$/.test(projectRef) || !allowedUsername || username.toLowerCase().startsWith("postgres") || !/^[0-9a-f]{64}$/i.test(hmacSecret)) throw new Error("database_configuration_denied");
  const host = url.hostname.toLowerCase();
  if (url.hash || !/^\/[A-Za-z0-9_-]+$/.test(url.pathname)) throw new Error("database_configuration_denied");
  const sslModes = url.searchParams.getAll("sslmode");
  if ([...url.searchParams.keys()].some(key => key !== "sslmode") || sslModes.length > 1) {
    throw new Error("database_configuration_denied");
  }
  let ssl: false | { rejectUnauthorized: true; servername: string; ca?: string } = false;
  if (hostedTls) {
    const approved = hostedTls.approvedHostname.toLowerCase();
    if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(approved) || approved !== host) {
      throw new Error("database_hostname_denied");
    }
    if (sslModes[0] !== "verify-full") throw new Error("database_tls_required");
    ssl = { rejectUnauthorized: true, servername: approved };
    if (hostedTls.caPem !== undefined) {
      if (!hostedTls.caPem.trim()) throw new Error("database_ca_configuration_denied");
      ssl.ca = hostedTls.caPem;
    }
  } else if ((host !== "127.0.0.1" && host !== "localhost") || (sslModes.length && sslModes[0] !== "disable")) {
    throw new Error("database_tls_required");
  }
  // Pin plaintext mode to the loopback IP and keep URL options outside the driver.
  const sql = postgresFactory({
    host: hostedTls ? host : "127.0.0.1", port: Number(url.port || "5432"), database: url.pathname.slice(1),
    username, password: decodeURIComponent(url.password),
    max: 1, prepare: false, idle_timeout: 10, connect_timeout: 5, ssl,
  });
  async function execute(name: string, payload: Record<string, unknown>) {
    if (!RPC.has(name)) throw new Error("rpc_denied");
    // Fixed function identifiers only; user input is JSON data, never SQL syntax.
    try {
      // Bind the serialized payload as text so the driver does not encode it as a JSON string.
      const result = await sql`select sipapua_schedule.${sql(name)}(${JSON.stringify(payload)}::text::jsonb) as result`;
      return result[0]?.result;
    } catch (error) {
      const state = (error as any)?.code;
      const mapped: Record<string, [number, string]> = { "23P01": [409, "schedule_conflict"], "23505": [409, "schedule_conflict"], "P0001": [409, "revision_or_state_conflict"], "P0002": [409, "resource_selection_required"], "P0003": [409, "ambiguous_resource_name"], "P0005": [400, "resource_selection_mismatch"], "22023": [400, "unmapped_schedule_validation"], "22P02": [400, "unmapped_schedule_validation"], "42501": [403, "writer_denied"] };
      const details: Record<string, [number, string]> = {
        invalid_request: [400, "invalid_request"], invalid_schedule_fields: [400, "invalid_schedule_fields"], invalid_schedule_id: [400, "invalid_schedule_id"],
        invalid_area: [400, "invalid_area"], invalid_category: [400, "invalid_category"], invalid_title: [400, "invalid_title"], invalid_theme: [400, "invalid_theme"],
        invalid_date: [400, "invalid_date"], invalid_start_time: [400, "invalid_start_time"], invalid_end_time: [400, "invalid_end_time"], invalid_time_range: [400, "invalid_time_range"],
        invalid_venue: [400, "invalid_venue"], invalid_venue_region: [400, "invalid_venue"], invalid_leader: [400, "invalid_leader"], invalid_officers: [400, "invalid_officers"], invalid_officer: [400, "invalid_officers"],
        duplicate_officer: [409, "duplicate_personnel"], invalid_wit_range: [400, "invalid_time_range"], sermon_theme_required: [400, "invalid_theme"],
        stale_or_non_draft: [409, "revision_or_state_conflict"], stale_or_non_editable: [409, "revision_or_state_conflict"], stale_published_schedule: [409, "revision_or_state_conflict"],
      };
      const constraint = typeof (error as any)?.constraint_name === "string" ? (error as any).constraint_name : (error as any)?.constraint;
      const checkConstraintCode = state === "23514" && typeof constraint === "string" && /category/.test(constraint) ? [400, "invalid_category"] as [number,string] : undefined;
      const [status, code] = details[(error as any)?.message] || checkConstraintCode || mapped[state] || [503, "schedule_store_unavailable"];
      throw Object.assign(new Error(code), { status, code, sqlState: typeof state === "string" ? state : undefined, constraint: typeof constraint === "string" ? constraint : undefined });
    }
  }
  return {
    execute,
    async writerRequest(name: string, payload: Record<string, unknown>, actor: { uid: string; role: string }, action: string) {
      const op = String(payload.operationId || "");
      const mac = await crypto.subtle.importKey("raw", Uint8Array.from(hmacSecret.match(/../g) || [], (x) => parseInt(x, 16)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
        .then((key) => crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${actor.uid}\n${actor.role}\n${op.toLowerCase()}\n${action}`)))
        .then((buf) => btoa(String.fromCharCode(...new Uint8Array(buf))));
      return execute(name, { ...payload, actorUid: actor.uid, actorRole: actor.role, actorMac: mac, action });
    },
    close: () => sql.end({ timeout: 3 }),
  };
}

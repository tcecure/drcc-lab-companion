import { NextResponse, type NextRequest } from "next/server";

import { readServerEnv } from "@/lib/env";
import {
  buildPodEligibilityReport,
  defaultMaxAgeMinutes,
  defaultQuietMinutes,
  requiredConnectors,
} from "@/lib/pod-eligibility";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

function authorized(request: NextRequest) {
  const env = readServerEnv();
  const secret = env.LAB_INTEGRATION_SECRET;
  const provided = request.headers
    .get("authorization")
    ?.replace(/^Bearer\s+/i, "");

  return Boolean(secret) && provided === secret;
}

function readMinutes(value: string | null, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

/**
 * Live pod eligibility for AWX. The CyDeploy preflight reads this before every
 * action and refuses to touch a pod this route does not positively report as
 * free, so an error here stops the automation rather than letting it proceed.
 * The secret is only accepted in the Authorization header.
 */
export async function GET(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const quietMinutes = readMinutes(
    request.nextUrl.searchParams.get("quiet_minutes"),
    defaultQuietMinutes,
  );
  const maxAgeMinutes = readMinutes(
    request.nextUrl.searchParams.get("max_age_minutes"),
    defaultMaxAgeMinutes,
  );
  const podFilter = Number(request.nextUrl.searchParams.get("pod"));

  try {
    const supabase = createAdminClient();
    const sessionsSince = new Date(
      Date.now() - Math.max(quietMinutes, 24 * 60) * 60000,
    ).toISOString();

    // Connector health is read first, and the sessions after it. Read the other
    // way round, a collector run landing between the two would pair fresh
    // health with a session snapshot taken before it and let a pod that is now
    // occupied read as clear.
    const connectors = await supabase
      .from("integration_connector_health")
      .select("connector, status, last_success_at")
      .in("connector", [...requiredConnectors]);

    // Open sessions are read on their own. Folded into the window query, a day
    // of finished sessions could push them past the row cap and an occupied pod
    // would read as clear; on their own they are a handful of rows.
    const openSessions = await supabase
      .from("guacamole_sessions")
      .select("guac_username, connection_name, started_at, ended_at")
      .is("ended_at", null);

    // ...and the finished ones after them. A session the collector closes
    // between the two reads is open in neither query if they run the other way
    // round, and the pod would read as clear the moment its quiet period began.
    const [assignments, recentSessions] = await Promise.all([
      supabase
        .from("student_cohort_assignments")
        .select(
          "cohort_number, seat_number, pod_name, lab_username, status, access_starts_at, access_ends_at",
        )
        .neq("status", "cancelled"),
      supabase
        .from("guacamole_sessions")
        .select("guac_username, connection_name, started_at, ended_at")
        .not("ended_at", "is", null)
        // A session that began before the window but ended inside it still
        // counts against the quiet period, so it is matched on its end too.
        .or(`started_at.gte.${sessionsSince},ended_at.gte.${sessionsSince}`)
        .order("ended_at", { ascending: false })
        .limit(5000),
    ]);

    const failure =
      assignments.error ??
      openSessions.error ??
      recentSessions.error ??
      connectors.error;

    if (failure) {
      throw new Error(failure.message);
    }

    const report = buildPodEligibilityReport({
      assignments: (assignments.data ?? []).map((row) => ({
        accessEndsAt: row.access_ends_at,
        accessStartsAt: row.access_starts_at,
        cohortNumber: row.cohort_number,
        labUsername: row.lab_username,
        podName: row.pod_name,
        seatNumber: row.seat_number,
        status: row.status,
      })),
      connectors: (connectors.data ?? []).map((row) => ({
        connector: row.connector,
        lastSuccessAt: row.last_success_at,
        status: row.status,
      })),
      maxAgeMinutes,
      quietMinutes,
      sessions: [
        ...(openSessions.data ?? []),
        ...(recentSessions.data ?? []),
      ].map((row) => ({
        connectionName: row.connection_name,
        endedAt: row.ended_at,
        guacUsername: row.guac_username,
        startedAt: row.started_at,
      })),
    });

    const pods =
      Number.isInteger(podFilter) && podFilter > 0
        ? report.pods.filter((pod) => pod.podId === podFilter)
        : report.pods;

    return NextResponse.json({ ...report, pods });
  } catch (error) {
    // Fail closed: no activitySource means the preflight refuses every pod.
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Pod eligibility lookup failed.",
      },
      { status: 503 },
    );
  }
}

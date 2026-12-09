/**
 * Live "is this pod free?" answer for the lab-side automation.
 *
 * AWX asks this before it is allowed to snapshot, install on or reset a pod
 * member server. Every rule here can only ever veto: a pod is eligible when the
 * portal can positively show that nobody holds the seat, no Guacamole session
 * is open against it, and nothing has run in it for the quiet period. Missing
 * or stale data makes every pod ineligible rather than free.
 */

export const podCount = 20;

/** Default quiet period, in minutes, matched by vars/cydeploy-pods.yml. */
export const defaultQuietMinutes = 120;

/** How old the activity feed may be before no pod is approved. */
export const defaultMaxAgeMinutes = 30;

/** Assignment statuses that still hold a seat, even before the learner logs in. */
const holdingStatuses = new Set(["queued", "notified", "active"]);

export type EligibilityAssignmentRow = {
  accessEndsAt: string | null;
  accessStartsAt: string | null;
  cohortNumber: number | null;
  labUsername: string | null;
  podName: string | null;
  seatNumber: number | null;
  status: string;
};

export type EligibilitySessionRow = {
  connectionName: string;
  endedAt: string | null;
  guacUsername: string;
  startedAt: string;
};

export type EligibilityConnectorRow = {
  connector: string;
  lastSuccessAt: string | null;
  status: string;
};

export type PodEligibility = {
  assignment: {
    cohortNumber: number | null;
    labUsername: string | null;
    status: string;
  } | null;
  eligible: boolean;
  lastActivityAt: string | null;
  openSessions: number;
  podId: number;
  podName: string;
  quietMinutes: number | null;
  reasons: string[];
};

export type ActivitySource = {
  ageMinutes: number | null;
  connectors: { connector: string; lastSuccessAt: string | null; status: string }[];
  fresh: boolean;
  maxAgeMinutes: number;
  status: "ok" | "stale" | "failed" | "unknown";
};

export type PodEligibilityReport = {
  activitySource: ActivitySource;
  generatedAt: string;
  pods: PodEligibility[];
  quietMinutesRequired: number;
};

/** Connectors whose freshness decides whether any pod may be touched. */
export const requiredConnectors = ["guacamole_sessions"] as const;

function minutesSince(instant: string | null, now: Date) {
  if (!instant) {
    return null;
  }

  const parsed = new Date(instant);

  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return (now.getTime() - parsed.getTime()) / 60000;
}

function podIdFromName(name: string | null) {
  const match = /^pod\s*0*(\d{1,2})$/i.exec((name ?? "").trim());
  return match ? Number(match[1]) : null;
}

/** POD07-SRV, Pod07, pod07-gw and student07 all name pod 7. */
export function podIdFromConnectionName(name: string) {
  const match = /pod[-_\s]*0*(\d{1,2})\b/i.exec(name) ?? /student0*(\d{1,2})\b/i.exec(name);

  if (!match) {
    return null;
  }

  const podId = Number(match[1]);
  return podId >= 1 && podId <= podCount ? podId : null;
}

function podIdForAssignment(row: EligibilityAssignmentRow) {
  return podIdFromName(row.podName) ?? row.seatNumber ?? null;
}

function describeFreshness(
  connectors: EligibilityConnectorRow[],
  now: Date,
  maxAgeMinutes: number,
): ActivitySource {
  const relevant = requiredConnectors.map((connector) => {
    const row = connectors.find((candidate) => candidate.connector === connector);

    return {
      connector,
      lastSuccessAt: row?.lastSuccessAt ?? null,
      status: row?.status ?? "unknown",
    };
  });

  const ages = relevant.map((row) => minutesSince(row.lastSuccessAt, now));
  const oldest = ages.includes(null)
    ? null
    : Math.max(...ages.map((age) => age as number));

  const failed = relevant.some((row) => row.status === "failed");
  const missing = oldest === null;
  const stale = oldest !== null && oldest > maxAgeMinutes;

  return {
    ageMinutes: oldest === null ? null : Math.round(oldest * 10) / 10,
    connectors: relevant,
    fresh: !failed && !missing && !stale,
    maxAgeMinutes,
    status: failed ? "failed" : missing ? "unknown" : stale ? "stale" : "ok",
  };
}

export function buildPodEligibilityReport(input: {
  assignments: EligibilityAssignmentRow[];
  connectors: EligibilityConnectorRow[];
  maxAgeMinutes?: number;
  now?: Date;
  quietMinutes?: number;
  sessions: EligibilitySessionRow[];
}): PodEligibilityReport {
  const now = input.now ?? new Date();
  const quietMinutes = input.quietMinutes ?? defaultQuietMinutes;
  const maxAgeMinutes = input.maxAgeMinutes ?? defaultMaxAgeMinutes;
  const activitySource = describeFreshness(input.connectors, now, maxAgeMinutes);

  const usernameToPod = new Map<string, number>();

  for (const assignment of input.assignments) {
    const podId = podIdForAssignment(assignment);

    if (podId && assignment.labUsername) {
      usernameToPod.set(assignment.labUsername.toLowerCase(), podId);
    }
  }

  const pods: PodEligibility[] = [];

  for (let podId = 1; podId <= podCount; podId += 1) {
    const podName = `Pod${String(podId).padStart(2, "0")}`;
    const reasons: string[] = [];

    // A pod frees up when its holder is marked completed, not when the access
    // window on the calendar passes - a cohort that runs long keeps its pods.
    // This is the same rule seat allocation uses in lib/cohorts.ts.
    const holder =
      input.assignments.find(
        (assignment) =>
          podIdForAssignment(assignment) === podId &&
          holdingStatuses.has(assignment.status),
      ) ?? null;

    if (holder) {
      reasons.push(
        `seat held by cohort ${holder.cohortNumber ?? "unknown"} assignment (${holder.status})`,
      );
    }

    const podSessions = input.sessions.filter((session) => {
      const byConnection = podIdFromConnectionName(session.connectionName);
      const byUser = usernameToPod.get(session.guacUsername.toLowerCase()) ?? null;
      return (byConnection ?? byUser) === podId;
    });

    const openSessions = podSessions.filter((session) => session.endedAt === null).length;

    if (openSessions > 0) {
      reasons.push(`${openSessions} open Guacamole session(s)`);
    }

    const lastActivity = podSessions
      .map((session) => session.endedAt ?? session.startedAt)
      .sort()
      .at(-1) ?? null;

    const idleMinutes = minutesSince(lastActivity, now);

    if (idleMinutes !== null && idleMinutes < quietMinutes) {
      reasons.push(
        `used ${Math.round(idleMinutes)} minute(s) ago, quiet period is ${quietMinutes}`,
      );
    }

    if (!activitySource.fresh) {
      reasons.push(`activity feed is ${activitySource.status}`);
    }

    pods.push({
      assignment: holder
        ? {
            cohortNumber: holder.cohortNumber,
            labUsername: holder.labUsername,
            status: holder.status,
          }
        : null,
      eligible: reasons.length === 0,
      lastActivityAt: lastActivity,
      openSessions,
      podId,
      podName,
      quietMinutes: idleMinutes === null ? null : Math.round(idleMinutes),
      reasons,
    });
  }

  return {
    activitySource,
    generatedAt: now.toISOString(),
    pods,
    quietMinutesRequired: quietMinutes,
  };
}

import { describe, expect, it } from "vitest";

import {
  buildPodEligibilityReport,
  podIdFromConnectionName,
  type EligibilityAssignmentRow,
  type EligibilityConnectorRow,
  type EligibilitySessionRow,
} from "@/lib/pod-eligibility";

const now = new Date("2026-12-10T18:00:00.000Z");

function minutesAgo(minutes: number) {
  return new Date(now.getTime() - minutes * 60_000).toISOString();
}

function freshConnectors(): EligibilityConnectorRow[] {
  return [
    {
      connector: "guacamole_sessions",
      lastSuccessAt: minutesAgo(3),
      status: "ok",
    },
  ];
}

function assignment(
  overrides: Partial<EligibilityAssignmentRow> = {},
): EligibilityAssignmentRow {
  return {
    accessEndsAt: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
    accessStartsAt: minutesAgo(1440),
    cohortNumber: 6,
    labUsername: "student04",
    podName: "Pod04",
    seatNumber: 4,
    status: "active",
    ...overrides,
  };
}

function session(
  overrides: Partial<EligibilitySessionRow> = {},
): EligibilitySessionRow {
  return {
    connectionName: "POD04-SRV",
    endedAt: null,
    guacUsername: "student04",
    startedAt: minutesAgo(10),
    ...overrides,
  };
}

function report(input: {
  assignments?: EligibilityAssignmentRow[];
  connectors?: EligibilityConnectorRow[];
  maxAgeMinutes?: number;
  quietMinutes?: number;
  sessions?: EligibilitySessionRow[];
}) {
  return buildPodEligibilityReport({
    assignments: input.assignments ?? [],
    connectors: input.connectors ?? freshConnectors(),
    maxAgeMinutes: input.maxAgeMinutes,
    now,
    quietMinutes: input.quietMinutes ?? 120,
    sessions: input.sessions ?? [],
  });
}

function pod(result: ReturnType<typeof report>, podId: number) {
  const found = result.pods.find((candidate) => candidate.podId === podId);

  if (!found) {
    throw new Error(`Pod ${podId} missing from the report`);
  }

  return found;
}

describe("pod eligibility", () => {
  it("reports every pod and marks an untouched one eligible", () => {
    const result = report({});

    expect(result.pods).toHaveLength(20);
    expect(result.quietMinutesRequired).toBe(120);
    expect(pod(result, 19).eligible).toBe(true);
    expect(pod(result, 19).podName).toBe("Pod19");
    expect(pod(result, 19).reasons).toEqual([]);
  });

  it("vetoes a pod whose seat is held, including before the learner logs in", () => {
    const result = report({
      assignments: [
        assignment(),
        assignment({
          cohortNumber: 7,
          labUsername: "student05",
          podName: "Pod05",
          seatNumber: 5,
          status: "queued",
        }),
      ],
    });

    expect(pod(result, 4).eligible).toBe(false);
    expect(pod(result, 4).assignment).toMatchObject({ status: "active" });
    expect(pod(result, 5).eligible).toBe(false);
    expect(pod(result, 5).reasons[0]).toContain("seat held");
  });

  it("ignores finished seats but keeps a pod held when the cohort runs long", () => {
    const result = report({
      assignments: [
        assignment({ status: "completed" }),
        assignment({
          accessEndsAt: minutesAgo(60),
          podName: "Pod06",
          seatNumber: 6,
        }),
      ],
    });

    expect(pod(result, 4).eligible).toBe(true);
    expect(pod(result, 6).eligible).toBe(false);
    expect(pod(result, 6).reasons[0]).toContain("seat held");
  });

  it("vetoes a pod with an open session and one used inside the quiet period", () => {
    const result = report({
      sessions: [
        session(),
        session({
          connectionName: "POD11-SRV",
          endedAt: minutesAgo(30),
          guacUsername: "student11",
          startedAt: minutesAgo(90),
        }),
      ],
    });

    expect(pod(result, 4).openSessions).toBe(1);
    expect(pod(result, 4).eligible).toBe(false);
    expect(pod(result, 11).openSessions).toBe(0);
    expect(pod(result, 11).eligible).toBe(false);
    expect(pod(result, 11).reasons[0]).toContain("quiet period");
  });

  it("clears a pod once the quiet period has passed", () => {
    const result = report({
      sessions: [
        session({
          connectionName: "POD11-SRV",
          endedAt: minutesAgo(200),
          guacUsername: "student11",
          startedAt: minutesAgo(260),
        }),
      ],
    });

    expect(pod(result, 11).eligible).toBe(true);
    expect(pod(result, 11).quietMinutes).toBe(200);
  });

  it("attributes a session to the pod of the account when the connection name does not name one", () => {
    const result = report({
      assignments: [assignment({ status: "completed" })],
      sessions: [session({ connectionName: "Lab desktop" })],
    });

    expect(pod(result, 4).openSessions).toBe(1);
    expect(pod(result, 4).eligible).toBe(false);
  });

  it("makes every pod ineligible when the activity feed is stale, missing or failed", () => {
    const stale = report({
      connectors: [
        {
          connector: "guacamole_sessions",
          lastSuccessAt: minutesAgo(120),
          status: "ok",
        },
      ],
      maxAgeMinutes: 30,
    });

    expect(stale.activitySource.fresh).toBe(false);
    expect(stale.activitySource.status).toBe("stale");
    expect(stale.pods.every((candidate) => !candidate.eligible)).toBe(true);

    const missing = report({ connectors: [] });

    expect(missing.activitySource.status).toBe("unknown");
    expect(missing.pods.every((candidate) => !candidate.eligible)).toBe(true);

    const failed = report({
      connectors: [
        {
          connector: "guacamole_sessions",
          lastSuccessAt: minutesAgo(2),
          status: "failed",
        },
      ],
    });

    expect(failed.activitySource.status).toBe("failed");
    expect(failed.pods.every((candidate) => !candidate.eligible)).toBe(true);
  });
});

describe("podIdFromConnectionName", () => {
  it("reads the pod out of the names Guacamole actually uses", () => {
    expect(podIdFromConnectionName("POD07-SRV")).toBe(7);
    expect(podIdFromConnectionName("Pod 7 Windows Server")).toBe(7);
    expect(podIdFromConnectionName("pod07-gw")).toBe(7);
    expect(podIdFromConnectionName("student07 desktop")).toBe(7);
    expect(podIdFromConnectionName("POD21-SRV")).toBeNull();
    expect(podIdFromConnectionName("Shared DC01")).toBeNull();
  });
});

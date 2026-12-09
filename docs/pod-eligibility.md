# Pod eligibility feed

Automation that writes to a pod member server (CyDeploy installation, seeding,
resets, snapshots) has to know whether a learner is sitting in that pod right
now. A list of free pods kept in the automation repository goes stale within a
day of enrollment changing, so AWX asks the portal instead, on every run.

```
GET /api/integrations/awx/pod-eligibility?pod=19&quiet_minutes=120&max_age_minutes=30
Authorization: Bearer $LAB_INTEGRATION_SECRET
```

`pod` is optional and only filters the response; every rule is evaluated for all
20 pods either way. The secret is only read from the header, never from a query
string, so it cannot land in an access log.

## What it answers

```jsonc
{
  "generatedAt": "2026-12-10T18:00:00.000Z",
  "quietMinutesRequired": 120,
  "activitySource": {
    "status": "ok",          // ok | stale | failed | unknown
    "ageMinutes": 3.2,
    "maxAgeMinutes": 30,
    "fresh": true,
    "connectors": [{ "connector": "guacamole_sessions", "status": "ok", "lastSuccessAt": "..." }]
  },
  "pods": [
    {
      "podId": 19,
      "podName": "Pod19",
      "eligible": true,
      "assignment": null,
      "openSessions": 0,
      "quietMinutes": null,      // minutes since the pod was last used
      "lastActivityAt": null,
      "reasons": []
    }
  ]
}
```

## Every rule is a veto

A pod is eligible only when nothing below applies. There is no path that grants
permission from absent data.

| Veto | Source |
|------|--------|
| The seat is held — `queued`, `notified` or `active`; a pod frees up when its holder is marked completed, not when the access window passes | `student_cohort_assignments` |
| A Guacamole session against the pod is still open | `guacamole_sessions` |
| The pod was used inside the quiet period | `guacamole_sessions` |
| The Guacamole collector is stale, failed or has never succeeded | `integration_connector_health` |

A session is attributed to a pod by its connection name (`POD07-SRV`,
`pod07-gw`, `student07 …`) and, failing that, by the pod the Guacamole account
is assigned to.

If the feed is not fresh, every pod is returned ineligible, and a database
error returns `503` with no pod list at all. The AWX preflight treats both as
"no pod is approved" and stops.

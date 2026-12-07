# Benson Reminder Recovery — Original Implementation Plan

This is the durable English rendering of the original Reminder recovery plan
presented in this engineering session on 2026-09-13 at 10:42:20 UTC. The
source response has SHA-256
`f61d0ad0f24f029dca44ca49d9903773a1c5e9999c76938011e133cec80f2cab`.
Its ten-section structure, thirteen-stage order, objectives, decisions, and
acceptance intent are preserved below. Statements of current state and proposed
mechanisms are historical as of that date. Subsequent operator decisions and
verified implementation may supersede a proposal here. This document is a
roadmap and history, not a runtime contract or a command to repeat completed
work. Current architecture, behavior, policy, schemas, and state belong to
`architecture/BENSON_SUBAGENT_ARCHITECTURE.md`, the applicable `AGENTS.md`
files, canonical code/configuration/tests, and focused live inspection.

**Post-plan execution status (2026-09-20; not part of the original proposal):**

- **Original planned work:** The original thirteen-stage sequence is summarized in §8.
- **Completed work:** Stage 12 **PASS** and Stage 13 **PASS**. No Reminder
  implementation work is currently open. The Reminder model remains Sol
  (`openai/gpt-5.6-sol`). The operator-verified accepted baseline is
  `/home/oa/projects/benson/output/context/benson-context-20260920-100523.md`.
- **Deferred/future work:** Per-user Calendar authorization/routing and a
  possible Sol-to-Terra evaluation are separate future decisions, not open
  work in the completed recovery stages. Neither is implemented here.

## 1. Objective

At the end of recovery, `reminder-service` must:

- Run from the canonical workspace `/home/oa/projects/benson/agents/reminder-service`.
- Receive requests only through Main and return the common structured result envelope.
- Expose only `benson_reminder_service` and the minimum required native capability to the Reminder LLM, as originally proposed.
- Perform mutation, authorization, Automations, Calendar work, rollback, and verification deterministically.
- Preserve supported create/list/find/update/delete/pause/resume, recurrence, recipients, groups, notifications, and Calendar linkage.
- Return all valid Reminders to canonical discovery without creating duplicate jobs.
- Use only OpenClaw Automations as the scheduler.
- Run with `skills: []`, without Skill Workshop, `exec`/`process`, or an unapproved model fallback, as originally proposed.
- Claim success only after deterministic verification.

No files or Reminder state-changing operations were changed in the original planning phase.

## 2. Verified current state

### Engineering environment

- Root `AGENTS.md` governed the repository, and `PLANS.md` governed the work.
- `architecture/BENSON_SUBAGENT_ARCHITECTURE.md` existed and was readable.
- The required canonical paths existed: contract, recipient configuration, wrapper, core, discovery, tests, state, and OpenClaw plugin.
- `/home/oa/projects/benson` was not a Git repository; Git checkpoints and rollback were unavailable.
- The active OpenClaw version was `2026.9.4 (3a9d69d)`.

### Agent and configuration

The inspected `~/.openclaw/openclaw.json` showed:

- `reminder-service.workspace` pointed to the canonical path.
- The model was the bare string `openai/gpt-5.6-sol`.
- `skills: []` and `profile: "minimal"`.
- `alsoAllow` contained `benson_reminder_service`, `calendar_event_create`, `calendar_event_get`, and `calendar_event_delete`.
- `message` and `exec` were denied.
- An `exec` configuration block still specified `host`, `mode`, and `safeBins`, although `exec` was denied.
- `process` was not configured, with no reason to add it.
- Global subagent policy denied the three Calendar tools.

A read-only attempt to inspect `tools.effective` was blocked by sandbox `EPERM`.
Whether Calendar tools were hidden from the isolated Reminder child but available
to deterministic Calendar execution was therefore **UNKNOWN**. The Calendar
entries could not be removed on assumption alone.

### Reminder tool

- The `benson-reminder-tool` plugin was registered, enabled, and loaded.
- A Gateway call to `benson_reminder_service` with `list-reminders` returned `internal_error`.
- The canonical `agents/reminder-service/tools/reminder-service` executable succeeded on the same list operation and returned three verified Reminders.
- The failure came from `integrations/openclaw/plugins/benson-reminder-tool/dist/runner.js`, whose default lookup used `~/.openclaw/workspaces/reminder-service/...`.
- That retired path did not exist, and `agents/reminder-service/AGENTS.md` still documented it.

### Automations and background work

The live inventory contained:

- Three active one-shot jobs with `benson.reminder-service.v4` metadata, owned by `reminder-service`, with command payloads and WhatsApp delivery.
- An active recurring job named `daily-vitamin-reminder-17-00` with a zero-LLM command payload and successful latest delivery, but without `v4` metadata or `agentId`. It was absent from canonical Reminder listing.
- An enabled Skill Workshop job with declaration key `skill-collection-review:reminder-service`, running `agentTurn` with `write`, `edit`, `apply_patch`, `exec`, and `process` permissions.
- A disabled legacy one-shot job owned by Main, using `agentTurn` and Luna, without `accountId`, and with historical timeouts.
- No OpenClaw tasks in `running` state and no active Reminder heartbeat.
- No active sender-policy warnings in current job records. An earlier run of the recurring vitamin job failed delivery without an explicit agent owner; its latest run succeeded, making this a migration risk rather than proof of a current failure.

### Calendar

- The core implemented Calendar create/get/delete, verification, link persistence, replacement update, rollback, and duplicate prevention.
- `tangleclaw-google-oauth` version `0.3.5` was installed but disabled; the plugin registry reported `provenance-invalid`.
- `state/links` was empty, and none of the three current canonical Reminders was Calendar-linked.
- Consequently, Calendar-linked Reminder lifecycle was not available in practice at that time.

### Durable implementation

- `agents/reminder-service/libexec/reminder-service-core` used OpenClaw Automations as the state source and `benson.reminder-service.v4` as managed metadata.
- There was no parallel registry; local state was only for Automation-to-Calendar links.
- Recipient aliases, routes, people, and groups were defined in `agents/reminder-service/config/recipients.json`.
- That configuration had no explicit authorization matrix.
- The code resolved `requesterId` and recipient identities but did not enforce whether the requester was authorized to view or change the requested Reminder.
- `agents/reminder-service/lib/reminder_discovery.py` returned all relevant `v4` matches but had no requester authorization context.
- Three old `output/dispatch-bundles` were not consumed by the active implementation.
- An old Reminder Skill Workshop proposal referred to paths and behavior predating the then-current core.

## 3. Snapshot-derived state

The latest valid snapshot was
`output/context/benson-context-20260913-103104.md`, created on 2026-09-13 at
10:31:04 IDT. It recorded the same OpenClaw version, the recurring vitamin
job, the three `v4` jobs, the Skill Workshop job, and the old Skill Workshop
proposal. Each operational fact was checked again in live inspection, so no
material Reminder fact remained snapshot-only. The live inventory of ten total
jobs superseded the snapshot's older count.

## 4. Intended architectural state

Under the canonical architecture:

- Main is the sole interactive orchestrator.
- Main identifies the domain, collects trusted runtime context, resolves conversational references, calls `sessions_spawn` with `context: "isolated"`, waits via `sessions_yield`, validates the result envelope, and formulates the response.
- Main does not choose a Reminder ID, calculate a schedule patch, or mutate Calendar or Automations.
- Reminder classifies the operation, interprets schedule semantics, performs matching and clarification, and selects the deterministic operation.
- Deterministic tooling owns authorization, state mutation, Calendar/Automation mechanics, rollback, idempotency, and verification.
- OpenClaw Automations is the only scheduler, durable job store, and delivery substrate.
- Simple scheduled delivery uses a command payload without an LLM at fire time.
- A dedicated domain agent starts with zero runtime skills.
- The Reminder LLM must not have direct Calendar authority.
- Persistent behavior must not depend on hidden session state.
- A mutation may be retried only after durable state is inspected.

The inspected `main/AGENTS.md` contract matched these principles. There was no
reason to move Reminder logic into Main.

## 5. Capability inventory

| Capability | Evidence | Historical status | Decision | Notes / risks |
|---|---|---|---|---|
| One-shot create | Core, tests, live `v4` jobs | Present | **KEEP** | Core worked; runtime plugin path was broken. |
| Recurring create | Core, live vitamin job, partial tests | Present | **KEEP** | Calendar linkage was unsupported for recurring jobs. |
| Relative schedules | Core runtime-owned clock | Present | **KEEP** | User-supplied base time was rejected. |
| Local time, timezone, future resolution | Core and agent contract | Present | **KEEP** | Agent interpreted language; core required a timezone-aware future time. |
| List/find | Discovery and direct live list | Partial | **REPAIR** | Vitamin job was undiscoverable; authorization filtering was absent. |
| Content-only update | Core and tests | Present | **KEEP** | Linked Calendar summary was replaced when necessary. |
| Schedule-only update | Core and tests | Present | **KEEP** | Included one-shot, relative, and recurrence transitions. |
| Recurrence update | Core | Present | **KEEP** | Needed explicit test coverage. |
| Multi-field update | Core/plugin patch | Present | **KEEP** | Content, schedule, and Calendar could change together. |
| Recipient/scope update | No contract or core support | Unsupported | **KEEP fail-closed** | No canonical evidence justified extending it during recovery. |
| Unsupported update-field rejection | Plugin filtered fields | Weak | **REPAIR** | Unknown fields needed explicit rejection, not silent removal. |
| Delete/pause/resume | Core and tests | Present | **KEEP** | Needed authorization enforcement. |
| Clarification and continuation | Reminder/Main `AGENTS.md` | Defined | **KEEP / EXTEND tests** | Explicit `pendingContext`; no hidden-state dependency. |
| Self and authorized-other recipient | Core/configuration | Mechanically present | **REPAIR** | Authorization policy was missing. |
| Aliases and deterministic resolution | Configuration/core/tests | Present | **KEEP** | Unknown or ambiguous aliases failed closed. |
| Multiple recipients | Core | Present | **KEEP** | One job per recipient; authorization needed to be atomic. |
| Family/group/WhatsApp routing | Configuration/core | Present | **KEEP** | Requester identity had to remain separate from route identity. |
| Immediate secondary notification | Core/Main contract | Present | **KEEP** | Reminder state persisted even when notification failed. |
| Complete multi-match result | Discovery | `v4` only | **REPAIR** | Needed to include the vitamin job after migration. |
| Deterministic unique selection | Agent contract | Defined | **KEEP / EXTEND tests** | Arbitrary ID selection was prohibited. |
| Multi-Reminder mutation | No batch transaction contract | Unsupported | **KEEP fail-closed** | “Move both”/“delete those two” needed clarification or an unsupported result, not partial sequential mutation. |
| Calendar-linked create | Core/tests | Implemented; runtime broken | **REPAIR** | Existing Calendar plugin was disabled. |
| Calendar-linked update/delete | Core/tests | Implemented; runtime broken | **REPAIR** | Event replacement, verification, and rollback existed. |
| Calendar pause/resume | Core/tests | Present | **KEEP** | Event remained; only delivery job was paused. |
| Scheduled delivery | Automations command payload | Present | **KEEP / REPAIR ownership** | Zero LLM; vitamin needed canonical ownership/metadata. |
| Idempotency and duplicate prevention | Core/tests | Present | **KEEP** | Inspect state before mutation retry. |
| Legacy recovery/reconciliation | Historical artifacts and live vitamin job | Partial | **REPAIR** | Migrate in place, with no second scheduler or registry. |
| Main → Reminder boundary | Main/Reminder contracts | Conformant | **KEEP** | Needed E2E validation only. |

## 6. Implementation drift

| Historical current behavior/configuration | Intended behavior | Evidence | Why it mattered |
|---|---|---|---|
| Plugin runner used a retired workspace path | Canonical executable in the repository workspace | Live tool failure versus direct executable success | **IMPLEMENTATION DRIFT:** Reminder's sole tool did not work. |
| Reminder `AGENTS.md` documented the old path | Contract pointed at the canonical path | Reminder `AGENTS.md` | Could anchor a wrong future repair. |
| Test sought `payload/main` or `~/.openclaw/workspace/main` | Test read `/home/oa/projects/benson/main/AGENTS.md` | `test-v3-contract.sh` | Canonical checkout could fail or test an old contract. |
| No explicit recipient authorization | Deterministic core enforced least privilege | Configuration/core inspection | **IMPLEMENTATION DRIFT:** A requester could potentially view/change an unauthorized Reminder. |
| Active recurring vitamin job lacked `v4` metadata | Every valid Reminder discoverable and manageable through the canonical tool | Live Automation versus direct list | **IMPLEMENTATION DRIFT:** A valid Reminder sat outside the canonical lifecycle. |
| Calendar plugin disabled with invalid provenance | Verified Calendar capability behind deterministic boundary | Live plugin registry | **IMPLEMENTATION DRIFT:** Linked Calendar operations would fail. |
| Skill Workshop job enabled | Zero runtime skills without an exception | Live Automation and canonical architecture | **IMPLEMENTATION DRIFT:** Background LLM could write and run `exec`/`process`. |
| Calendar entries in `alsoAllow` with global subagent deny | Child saw only the Reminder tool; internal deterministic route saw three Calendar tools | Configuration; `tools.effective` unavailable | **UNKNOWN / suspected drift:** Effective policy needed inspection before a decision. |
| `exec` denied but old configuration block remained | No irrelevant `exec` configuration and no `process` | Live configuration and installed 2026.9.4 documentation | Confused ownership and security review. |
| Bare model string | Explicit primary and empty fallback policy | Live configuration | Effective behavior was strict Sol, but intent was implicit. |
| Disabled legacy `agentTurn` Reminder job | Obsolete job archived and retired | Live Automation/history | LLM at fire time, old owner, timeouts, missing delivery metadata. |
| Old dispatch bundles/proposal in active paths | No parallel handoff or skill implementation | Filesystem and no active references | Historical artifacts could be mistaken for sources of truth. |
| Plugin `updatePatch` silently filtered unknown fields | Explicit rejection of unsupported changes | `dist/runner.js` | Recipient/scope change could have unclear behavior. |

There was no workspace drift in the active agent configuration: the active
workspace path was already canonical.

## 7. Capability / tooling / skill decision

The Capability and Skill Decision Gate was completed. The existing Codex/Sol
setup, repository contracts, read-only shell inspection, and OpenClaw CLI were
sufficient for planning and future implementation. No additional Codex skill,
OpenClaw runtime skill, MCP, plugin collection, scheduler, or engineering
framework was justified.

Specifically, `skill_workshop` was not missing; the job promoting it was drift.
`process` was unnecessary because Reminder could not use `exec`. The existing
`tangleclaw-google-oauth` dependency needed provenance/policy repair in the
original proposal; this was not a recommendation to add a new plugin. The
`tools.effective` block arose from local sandbox permissions, not a capability
gap that a skill would solve.

## 8. Ordered implementation stages

Stages 1–4 covered recovery protection, the executable path, native tool validation and deterministic recipient authority. Stages 5–9 covered Calendar ownership, runtime policy and reconciliation of existing automations. Stages 10–13 covered regression tests, removal of replaced files, operator acceptance and the verified snapshot.

Stage 12 and Stage 13 passed. The accepted snapshot is `output/context/benson-context-20260920-100523.md`. The original stage-by-stage procedures, exact restore conditions and stop criteria are available at `061ed158a42c4018e1bab3bd0741662fbd03122e:agents/reminder-service/IMPLEMENTATION_PLAN.md`. The following acceptance matrix preserves the transaction and recovery boundaries.

## 9. End-to-end acceptance plan

Every test used a unique token. After a timeout or transport failure,
Automation/Calendar state had to be inspected before a retry.

| Flow | Proof required |
|---|---|
| Main → Reminder | Main spawned a fresh isolated `reminder-service` child; did not choose an ID or call Calendar. |
| Own one-shot create | Verified Automation with future RFC3339 time, correct timezone, and requester route. |
| Relative/local create | Runtime-owned relative base; local time resolved to the correct future time. |
| Authorized other recipient | Job created for an authorized target; immediate secondary notification received. |
| Unauthorized recipient | Deterministic failure before job creation or notification. |
| Multiple recipients | One job per recipient, without duplicates, with atomic authorization. |
| Group recipient | Canonical WhatsApp group route and authorized individual requester. |
| List/find | All matches returned, including migrated vitamin Reminder. |
| Content update | Text changed without changing schedule. |
| Schedule update | Schedule changed without changing content. |
| Recurrence update | One-shot to/from recurring or cron/timezone change according to the contract. |
| Multi-field update | Content and schedule changed in one verified operation. |
| Unsupported recipient/scope update | Explicit structured rejection; no field silently dropped. |
| Multi-match clarification | No mutation; `clarification_required`, one question, and `pendingContext` returned. |
| Continuation | “Do the same for …” or “move it earlier” used explicit prior context and fresh discovery. |
| Multiple-target mutation | “Move both”/“delete those two” neither chose IDs nor performed partial sequential mutation. |
| Pause/resume | Enabled state changed and was read back; linked Calendar remained according to contract. |
| Delete | Automation removed and verified; notification semantics preserved. |
| Calendar-linked create | Event created and read back; link persisted; no duplicate. |
| Calendar-linked update | Replacement event verified; old event removed; content/time synchronized. |
| Calendar-linked delete | Job, event, and link removed with verification. |
| Calendar rollback | Injected verification failure left no orphan job/event/link. |
| Deterministic delivery | Command payload fired without a model run; delivery receipt matched route/account. |
| Notification failure | Reminder state stayed successful; result reported notification failure only. |
| Idempotent retry | State inspected first; retry created no extra Automation or Calendar event. |
| Result envelope | Main received `status/domain/operation/verified/data/warnings/error/pendingContext` and formulated the reply. |

At the end of the suite, all test jobs, Calendar events, and links had to be
removed. Original production jobs had to remain unchanged except for approved
migrations.

## 10. Snapshot requirement

`bensonsnap` was required only after:

1. All code/configuration/runtime migrations were complete.
2. All contract tests passed.
3. All E2E acceptance flows passed.
4. Test Reminders and Calendar events were verifiably cleaned up.
5. Final live inspection proved no duplicate jobs, Skill Workshop job, or stale workspace references.

The new snapshot would be the post-recovery baseline. It could not substitute
for acceptance or be run while Calendar/tool policy remained **UNKNOWN**.

At the time the original plan was presented, it had not been executed. No file,
configuration, Automation, Reminder, or Calendar state had been changed, and
the plan awaited explicit operator approval.

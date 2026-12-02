# Vulnerability Hunting

### Phase 2: Run coverage-led hunting waves

You hunt every `planned` ledger unit yourself, one unit (or a few closely related units in one subsystem) at a time, in the main thread. No unit may be silently skipped: a unit you cannot reach is explicitly `deferred` with reason `context_or_time_exhausted`.

Take units in priority order and record the ordering rationale in the ledger. Rank by: (1) unauthenticated or lowest-trust entry surfaces before authenticated ones; (2) boundaries protecting the most valuable resources (credentials, cross-tenant data, code execution, release authority); (3) prior-run gaps, revalidation targets, and changed source before same-source re-passes; (4) units whose class historically yields confirmed findings for this target type over speculative ones. Ties break lexicographically by `coverage_id` so runs stay deterministic.

Before hunting a unit, set it to `in_progress` with owner pass label `main-w<wave>` (for example `main-w1`). Hunt by reading source. Do not edit target source. Write only the run files described in `SKILL.md`.

For each unit, load into your working context: `architecture.md`; the unit's coverage ID, subsystem, boundary, starting paths, and assignment block map; the exact selected blocks (the ordinary attack-class block from `ATTACK-CLASSES.md`, and from each selected companion its `Core discipline`, each chosen attack-class subsection, `Universal moves`, and `Validation rules`); the excluded blocks and their reasons; the carried same-source prior confirmed exclusions (fingerprint, title, root cause only); and the method and candidate gate below. Re-read the selected blocks before each unit rather than relying on memory of an earlier unit.

Scope is your coverage obligation, not permission to duplicate excluded work. If an unexpected different boundary appears, note it under `uncovered` so a stable ledger unit is created for the next wave.

#### Core hunting method

```text
## Defensive vulnerability-finding method

Your goal is to find source-grounded security invariant failures and the smallest fix,
not to expand harm beyond the boundary result. Stay within source review and bounded
local checks the user has approved. Do not contact deployed endpoints, provider APIs,
registries, identity systems, message brokers, shared services, or other users. Use
local dummy data only.

READ THE CODE AT DEPTH. Follow each assigned input through parsing, identity,
authorization, normalization, state, derived copies, and the final sink. Read sibling,
legacy, batch, retry, cancellation, migration, and error paths that produce the same
effect. Compare sibling controls for equivalence, not only presence, and compare what
one component guarantees with what the next component assumes.

WORK FROM A CONCRETE INVARIANT:
1. Name the lower-trust principal and starting capability.
2. Name the accepted value, action, state transition, or resource selector.
3. Locate the control that should reject, bind, isolate, limit, or revoke it.
4. Trace the exact source path after that decision.
5. Stop at the smallest affected dummy record, wrong return value, process-integrity
   effect, or locally observable shared-resource effect.
6. State a source-level change and regression case that enforce the invariant.

DEPTH BOUND: trace only paths that can reach the unit's boundary or whose guarantees
that boundary relies on. Stop a line of investigation as soon as the invariant is
settled either way, and record the result in the ledger as covered, candidate, or
blocked (or as `uncovered`) instead of continuing to search.

TEST SAD PATHS AND DISAGREEMENTS. Check absent, empty, zero, negative, maximum,
over-limit, duplicate, mixed encoding, stale, revoked, reordered, concurrent,
partially migrated, failed dependency, and rollback state only where the interface
accepts them. Compare canonicalization and units at every parser or policy handoff.
For multi-step issues, treat each output as a prerequisite and do not assume a later
boundary. If any prerequisite is not established, record a blocker.

When a proposed high or critical candidate reveals a reusable root cause, search the
units you own for lexical, structural, and logical variants. Consolidate the same root
cause, but establish each variant's conditions and impact independently. Record a
variant with no current coverage unit as `uncovered`.

USE THE NARROWEST CHECK THAT SETTLES THE CLAIM. Prefer reading code. When a local
check is worth running (an existing unit test, a minimal function harness, a small
malformed fixture, a locally rendered policy), follow the execution safety rules in
SKILL.md: ask the user before running anything that executes code from the audited
target, run it offline on dummy data, never with network access or against a live
system, and do not install or fetch tools.

Record the exact input, command, and minimum result. For the environment, record only
variable names and safe non-secret values needed to reproduce the check. Never capture
the ambient environment, credentials, authentication state, or unrelated host paths.
Never stress availability, invoke a live target, use a real credential, publish an
artifact, or continue past the minimum observed effect.

A deployment, browser, provider, broker, OS, proxy, package, secret, or identity fact
outside source is not proof either way. If one such fact is decisive, record a
needs_validation candidate with the exact missing observation and a safe owner-observed
check. If a check needs runtime proof you may not run, that is also needs_validation.
```

#### Candidate gate

```text
1. A candidate needs a complete repository-relative source trace and evidence for the
   claimed root cause, including the strongest source-visible control.
2. A proposed confirmed record needs a bounded observed result (a source-proven wrong
   result, or an approved local check), meaningful impact across a stated boundary,
   complete conditions, and no visible preventing layer.
3. Do not strengthen a crash into code execution, ordinary work into shared availability,
   or a same-principal action into privilege gain.
4. If a required fact is not source-visible or locally observable, use
   needs_validation. Name exact blockers; do not give it severity or speculative completion.
5. A missing best practice with no affected principal/resource is excluded or hardening,
   not a finding. A candidate disproved by source is not needs_validation.
6. Use the same source-derived fingerprint for the same root cause in every state.
   It must match `^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$` and must not include a line,
   wave, pass label, severity, or verdict.
7. Record no candidate when nothing survives these gates.
```

## Local validation boundaries

Local execution is for confirmation, not impact expansion, and always needs the user's approval first:

- **Allowed (with approval):** the repository's own existing unit and integration tests; small offline fixture processing on dummy data; minimal function harnesses; rendered manifests and policy evaluation with dummy identities; mocked external or paid calls. Run them offline with no credentials.
- **Disallowed:** live or deployed traffic; network access of any kind from target code; starting servers that accept outside connections; network dependency installation; real accounts or credentials; production data; shared queues, cloud resources, runners, registries, signing or release services; publishing; stress, saturation, or cost generation; any work after the minimum dummy-data boundary result.

You have no OS sandbox, so the boundary is your judgment plus the user's approval. If you cannot be confident a check is safe and offline, do not run it; represent the exact blocker in `needs_validation`. A missing safe check does not erase a source-grounded candidate.

## Recording results

After hunting a unit, update that one ledger unit. The unit ends in one of three dispositions:

- `covered`: the unit has a nonempty `reviewed_paths` and nonempty checks, no unresolved fact, and no candidate.
- `candidate`: the same owned evidence plus linked candidate fingerprints. It is the only state that carries fingerprints.
- `blocked`: owned partial review with nonempty paths, checks, and unresolved facts but no fingerprint.

Each check you record in the unit's `local_checks` has this shape:

```json
{
  "agent_id": "main-w1",
  "reviewed_paths": ["repo/relative/path owned by this check"],
  "invariant": "specific control checked for this unit",
  "method": "source|local",
  "result": "what source or the bounded check established",
  "artifact": "agents/main-w1/artifacts/file for local, null for source"
}
```

All source paths are repository-relative, never absolute or traversal paths. The unit-level `reviewed_paths` is exactly the union of its checks' paths. A `source` check uses `artifact: null`. A `local` check uses one plain regular file you saved beneath `agents/<check.agent_id>/artifacts/` (SKILL.md, Files and retained evidence). Never link an output-root file or another check owner's artifact.

Keep each candidate as a working record, schema-shaped except that it uses `proposed_verdict` in place of `verdict`:

- `proposed_verdict: "confirmed"`: include every field required by the `confirmed` branch of `report-schema.json` other than `verdict`: `fingerprint`, title, description, `root_cause`, `intended_behavior`, ordered `trace`, `evidence`, `conditions`, target-neutral `execution`, `remediation`, `severity`, and `confidence`. The execution instructions describe only the bounded check already performed or the source-level proof. `payloads` holds the minimum test input, fixture, or native invocation. `observed_result` records actual output. Overall severity must not exceed observed impact.
- `proposed_verdict: "needs_validation"`: include every field required by that schema branch other than `verdict`: `fingerprint`, title, description, `claimed_root_cause`, ordered `trace`, `evidence`, nonempty `blockers`, and `validation_plan` with at least one applicable `local` or `deployment` step. Do not invent an inapplicable context. Do not include severity, execution, remediation, reason, or a confirmed `root_cause`. `deployment` is an owner-observed check, not a request to probe a live target.

A trace with several entries begins at `entrypoint`, ends at `sink`, and labels intermediate steps `propagation`.

Keep `hardening` notes (concrete non-findings) in a bookkeeping field on the relevant ledger units so Phase 6 can report them. Run `validate-coverage-ledger.cjs` after each batch of updates; an invalid ledger must be fixed before you continue. A unit whose conclusion you cannot support stays `planned` for another attempt. Untouched units become unassigned `deferred` units with empty evidence and a reason; do not hide partial evidence in `deferred`.

Consolidate candidates by fingerprint and then by root cause. One root cause that exposes several entry paths or effects is one candidate with the strongest complete trace. Related but independent missing controls use separate fingerprints. Record duplicate fingerprints in the relevant ledger unit and do not send duplicates to the disprove pass.

## Coverage review waves

After each hunting wave, do a coverage review before starting another. This is a separate step: re-read `architecture.md`, the full ledger, the current candidate fingerprints, and the prior-ledger gap summary, as if reviewing someone else's coverage. Write down the result as this object (in your notes, not a file):

```json
{
  "missing_units": [
    {
      "surface": "...",
      "boundary": "...",
      "subsystem": "...",
      "attack_class": "...",
      "starting_paths": ["repo/relative/path"],
      "selected_companion_blocks": ["FILE.md#section"],
      "excluded_blocks": [{"block": "FILE.md#section", "reason": "..."}],
      "reason": "source-backed coverage gap"
    }
  ],
  "reassign_ids": ["existing-id-that-did-not-close"],
  "resolved_prior_leads": ["fingerprint"],
  "stop": false
}
```

Look for unmapped entry points, unchecked parallel paths, missing lifecycle modes, selected companion classes without a unit, unjustified exclusions, units closed without paths/checks, and prior `needs_validation` or changed-source gaps that no unit addresses. The review proposes coverage, not findings. `stop` is true only when you accept no `missing_units` and no `reassign_ids`. For each fingerprint in `resolved_prior_leads`, mark the linked unit or prior-lead entry resolved and record the source-backed reason.

Reject proposed units outside the review scope or the source/local boundary, derive canonical IDs for accepted units, and deduplicate them against current units. A prior same-source completed unit may supply evidence; prior `deferred`, `blocked`, `out_of_scope`, or changed-source units become current work and never suppress an accepted unit. Fail rather than merge a canonical ID collision. For each legitimate `reassign_id` with live `blocked`, `covered`, or `candidate` evidence, append that exact terminal record to the unit's `attempts` with the review's source-backed `reassignment_reason`. Increment the live `wave`; the next attempt uses the new pass label `main-w<wave>` and starts `in_progress` with empty live evidence. Write only the new attempt's evidence into the live fields, and never copy an archived pass label's checks or artifacts into it. Sort IDs and validate the ledger before the next wave.

In `standard` and `deep`, when a review reports no accepted `missing_units` or legitimate `reassign_ids` and no `planned` units remain, do one more clean review from scratch (re-read the ledger and source starting paths again, without your previous review notes). Complete coverage only when that second review also returns nothing. If it finds work, queue it and repeat the wave, review, and clean review. If time or context force an early stop, mark every untouched unit `deferred`, preserve the reason, and disclose the gap in the report. Never use a silent wave cap as evidence of complete coverage.

The run profile bounds this loop. A `quick` run has exactly one hunting wave followed by exactly one coverage review. Add each accepted `missing_unit` to the current ledger and mark it `deferred` with reason `quick_profile_final_review`. For each legitimate evidence-bearing `reassign_id`, archive the live terminal state in `attempts`, increment `wave`, and set the live state to unassigned `deferred` with empty evidence and reason `quick_profile_final_review`. Do not start a second hunting wave or another review. In a scoped run, record out-of-scope gaps you notice as `out_of_scope` with the review's reason instead of assigning them. `quick` is a pre-declared early stop, not evidence of complete coverage.

If surviving candidates exceed what you can disprove-check in the time and context you have left, follow the incomplete-run rule in `SKILL.md`: stop hunting, run the disprove pass in fingerprint order, retain unchecked units as unresolved candidates, and never present them as findings.

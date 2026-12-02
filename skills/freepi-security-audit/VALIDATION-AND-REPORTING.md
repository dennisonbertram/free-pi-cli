# Validation, Structured Output, Verification, and Reporting

### Phase 3: Disprove pass on every candidate

After the clean coverage review or an explicitly recorded early stop, consolidate Phase 2 candidates and carried same-source prior confirmations by stable fingerprint and root cause. Then run the disprove pass on every unique proposed `confirmed` and `needs_validation` candidate. A carried prior confirmation follows the same current path even though hunting excluded that unchanged root cause.

You are the only agent, so independence has to come from method. Before starting, stop working from your hunting notes: close them, and for each candidate work only from its written record (fingerprint, trace, evidence, claimed result). Treat the record as a claim made by someone else that you are trying to knock down. Re-read every cited current source location yourself, and decide from what the code says now, not from what you remember. Do the whole pass for one candidate before moving to the next, and decide each candidate separately.

#### Disprove checklist

```text
Try to refute this candidate from repository source and, where approved and safe,
bounded local evidence. Do not contact deployed endpoints or external/shared services.
Follow the execution safety rules in SKILL.md: ask the user before running anything
that executes code from the target, run offline on dummy data only, and if a check
cannot be run safely keep the exact missing capability as a needs_validation blocker.

1. Verify every trace and evidence file, positive line number, scope, and description.
   Confirm the first entry is a real lower-trust entrypoint and the last is the
   claimed sink or boundary effect.
2. Reconstruct the strongest source-visible validation, identity, authorization,
   normalization, lifecycle, framework, and containment controls on the path. Search
   for a layer you missed (middleware, a framework default, a wrapper, a later check).
   Where the architecture summary names a comparable baseline, note whether it shares
   the pattern, as calibration and never as grounds to dismiss.
3. For a proposed confirmed candidate, re-establish the minimum observed result
   independently: by re-tracing the exact input through the code, and by an approved
   local check when one is safe and offline. Verify inputs, interface shape, conditions,
   and the affected dummy principal/resource. Do not infer a stronger result.
4. Check that likelihood, impact, confidence, and the proposed source fix match only
   what the evidence establishes.
5. For a proposed needs_validation candidate, decide whether the blocker is genuinely
   outside source/local observation. If source refutes the trace, reject it. If the
   missing fact remains decisive, keep needs_validation and make the local and
   owner-observed plans exact and non-destructive.
6. Preserve the fingerprint for the same source-derived root cause across every state.

Decide one of: confirmed, needs_validation, rejected. Write the corrected record in the
schema branch matching your decision; a corrected record replaces your hunting wording.
```

A candidate can move from `needs_validation` to `confirmed` only after you independently establish the complete path and bounded observed result in this pass. Demote a proposed confirmation to `needs_validation` when a specific deployment or runtime fact remains unknown. Use `rejected` when source, local behavior, a visible control, missing meaningful impact, or an impossible prerequisite refutes the claim. `needs_validation` is never a parking place for a speculative idea.

Merge corrections, record the decision in every linked coverage unit, and ensure there is one final record per fingerprint. Keep a candidate's fingerprint the same unless you identified a genuinely different root cause (give that one a new fingerprint and run it through this pass too).

When the disprove pass updates a ledger check, add a check with `agent_id: "main-disprove"` and its nonempty repository-relative `reviewed_paths`. Keep the unit-level `reviewed_paths` equal to the union across checks. Use `method: "source"` with `artifact: null` for source-only review. Use `method: "local"` only with a plain regular file you saved below `agents/main-disprove/artifacts/`. The unit retains its original hunting-pass owner, so hunting and disprove checks coexist. For a carried prior record's seeded `planned` unit there is no prior owner: set `agent_id: "main-disprove"` as the unit's owner, and its re-check is the unit's first check, moving the unit to `candidate` with the carried fingerprint.

If you cannot disprove-check every candidate, follow the incomplete-run rule in `SKILL.md`. An unchecked candidate remains only in the ledger. It does not enter `findings.json` under any verdict.

### Phase 4: Write and validate `findings.json`

Write all decided records to `<output-dir>/findings.json`, sorted by fingerprint. Include:

- `confirmed`: source-grounded vulnerabilities with complete local execution evidence, conditions, specific remediation, likelihood/impact/overall severity, and confidence.
- `needs_validation`: source-grounded candidates with an exact unresolved blocker and at least one applicable local or owner-observed deployment plan.
- `rejected`: source-grounded candidates disproved during validation, retained so future runs do not repeat the unsupported claim without changed evidence.

Read `report-schema.json` immediately before writing. It uses `additionalProperties: false`; do not carry working-record fields such as `proposed_verdict` into a record. Keep these verdict contracts distinct:

- A `confirmed` record uses `root_cause`, `intended_behavior`, `conditions`, `execution`, `remediation`, `severity`, and `confidence`. It must not use `claimed_root_cause`, `blockers`, `validation_plan`, or `reason`. `execution` is target-neutral and uses the target's native interface: API/HTTP input, CLI call, library call, message, file fixture, browser action, rendered policy, or local harness as applicable. `observed_result` is nonempty and factual.
- A `needs_validation` record uses `claimed_root_cause`, `trace`, `evidence`, `blockers`, and at least one nonempty `validation_plan.local` or `validation_plan.deployment` field. Include both only when both contexts can resolve distinct facts. It must not use severity, execution, remediation, reason, or confirmed root cause.
- A `rejected` record uses `claimed_root_cause`, `trace`, `evidence`, and `reason`. It must not use severity, execution, remediation, blockers, validation plan, or confirmed root cause.

Every record has a stable fingerprint, title, description, and repository-relative source paths. A multi-step trace begins with `entrypoint`, ends with `sink`, and uses `propagation` only between them. One-entry traces use `entrypoint` or `sink`. Overall severity cannot exceed demonstrated impact.

Run:

```sh
node <skill-dir>/validate-findings.cjs <output-dir>/findings.json
node <skill-dir>/validate-coverage-ledger.cjs <output-dir>/coverage-ledger.json
```

Fix every structural and semantic error before continuing. The findings validator rejects input beyond 5 MiB, 1,000 top-level findings, or 64 nesting levels, and caps reported error output at 100 messages. Validator success proves format and ledger consistency only.

### Phase 5: Re-check the final records

Re-check every final `confirmed` and `needs_validation` record once more, as a separate step after `findings.json` validates. Read only the structured record, not your hunting or disprove notes, and re-read the cited source. Stay inside source and approved local boundaries.

In a `quick` run, Phase 3 and Phase 5 merge: the disprove pass also performs these record checks, so each candidate gets one dedicated refutation attempt. Every other profile keeps the two steps separate. Never skip the disprove pass for a `confirmed` record in any profile.

For `confirmed`, check:

1. Every repository-relative trace/evidence path, line, scope, and described operation.
2. Real entry interface and exact local input shape.
3. Every condition, parser/policy step, source-visible preventing layer, and observed result.
4. Affected principal/resource and demonstrated impact.
5. Severity separation: realistic likelihood, demonstrated impact, overall no greater than impact.
6. Remediation strategy and any `code_changes`, including whether the fix enforces the invariant without merely moving trust.

For `needs_validation`, check:

1. The source path is real and supports only the `claimed_root_cause` stated.
2. Every listed blocker is decisive and not already answerable locally.
3. The candidate names a boundary and a possible concrete result rather than a generic concern.
4. At least one validation-plan field is present and exact. `local` uses a bounded fixture; `deployment` asks an owner to observe a configuration, identity, route, policy, or runtime fact. Do not invent a plan for an inapplicable context, and never send audit traffic to a deployment.
5. The fingerprint matches prior/current records for the same root cause.

The outcome for each record is either "verified" or "replace" with a corrected record matching its `confirmed`, `needs_validation`, or `rejected` schema branch. Apply non-material wording or repository-line corrections directly. For a replacement that promotes a record to a stronger verdict (including any promotion to `confirmed`) or materially changes the root cause, trace, execution input or observed result, demonstrated impact, or severity, do not apply it from this step alone: go back to Phase 3 and run the full disprove checklist on the replacement as a new candidate. Apply it only if it survives. If it does not survive, or you cannot finish that, remove the disputed record from `findings.json`, keep its ledger unit as an unresolved candidate, and set `run_status: "incomplete"` with an exact `incomplete_reason`.

When a re-check adds ledger evidence, record it as a check with `agent_id: "main-final"`.

After every applied replacement, rerun both validators and update linked ledger decisions. If the re-check finds a separate root cause, assign a new fingerprint and send it through the disprove pass before inclusion. Set `run_status: "complete"` only when every ledger candidate has a final disposition and every retained record passes this step.

Do not re-check only `confirmed` records. A misleading `needs_validation` handoff wastes owner time and can preserve a false premise.

### Phase 6: Produce target-neutral reports from final records

Only after the Phase 5 re-check passes for every record retained in `findings.json`, derive prose from the final records, the ledger, and the `hardening` notes retained in ledger bookkeeping. An incomplete run may report independently verified records, but it must identify each unresolved ledger candidate and must not present it as a finding. The prose files never change a verdict, severity, blocker, or demonstrated impact.

#### `REPORT.md`

Write:

1. Run profile, scope, source ref, a single-agent source-and-local-only execution statement (what was and was not run), prior-run use, and explicit deferred and out-of-scope coverage. Name carried same-source confirmations and changed-source revalidations. A `quick`, scoped, limit-stopped, or incomplete run states plainly that it is a partial pass. If you ran out of context or time before the disprove pass finished, state that the run is incomplete and list every unchecked fingerprint and linked unit; do not describe those candidates as findings. If a coverage review did not run, say which and make no clean-coverage claim.
2. One short security posture summary.
3. A confirmed-findings table: severity, title, affected boundary, and one-line observed result.
4. Each confirmed finding: repository source location, lower-trust principal, target-native bounded reproduction, conditions, actual result, impact, priority rationale, and smallest source fix.
5. A separate `NEEDS VALIDATION` table. Give each lead's title, repository trace, exact blocker, bounded local next step, and safe owner-observed deployment check. Do not assign severity or call it a confirmed vulnerability.
6. Separate hardening notes and positive source patterns.
7. Coverage summary from the ledger: covered, candidate, blocked, and deferred counts, plus important exclusions and the final coverage review result.

Do not describe rejected records as findings. Mention their fingerprints only when they explain a prior disagreement or coverage decision.

#### `FINDINGS-DETAIL.md`

For each confirmed `medium`, `high`, or `critical` record, copy the complete source path and target-neutral local reproduction:

- ordered repository-relative trace and evidence;
- dummy attacker/principal and affected dummy resource;
- native input, invocation, or fixture and exact bounded instructions;
- observed output and the security invariant it proves;
- conditions and containment;
- source-level remediation and regression case.

#### `NEEDS-VALIDATION.md`

For every unresolved record, copy the source trace, verified evidence, exact blocker, affected boundary, and each applicable bounded local or owner-observed resolution plan. Keep these as prioritized leads without severity. Do not turn them into live test guidance or assume the missing deployment fact.

HTTP is one possible native interface, not the default. A library finding may use a function call, a parser a fixture, a CLI a command, a desktop app an IPC or file action, and infrastructure a locally rendered policy. Do not require an endpoint, external account, or live environment that the target does not have.

Keep the report proportional to the evidence. A clean run may have zero confirmed records. State that result and the remaining coverage/validation limits without inventing LOW findings.

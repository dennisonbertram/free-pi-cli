---
name: freepi-security-audit
description: Security guidance and vulnerability review for codebases, APIs, services, CLI tools, libraries, and daemons. Use for security questions, focused reviews, vulnerability research, security audits, or pen tests. Run the complete workflow only for explicit codebase audit or pen-test requests, full/comprehensive/end-to-end reviews, or requested report artifacts. Runs entirely in one agent, in the main thread; it never uses sub-agents.
---

# Security Audit

Find vulnerabilities that violate a real trust boundary, then give owners the source evidence, safe reproduction, priority, and smallest effective fix. This is a defensive, source-first workflow. A candidate without a concrete affected principal, resource, or security outcome is not a confirmed finding.

## Operating modes

This skill is guidance by default. Loading it does not authorize the complete audit workflow or file creation.

- **Guidance mode**: For security questions, focused reviews, methodology, triage, or investigation of specific findings, use only the relevant parts of this skill. Do not automatically run all six phases, create an output directory, or write audit artifacts.
- **Full audit mode**: Use the complete workflow when the user explicitly asks to audit or pen-test a codebase, asks for a full, comprehensive, or end-to-end security review, or requests report artifacts. Run all six phases and write the files defined below.

If the request could mean either mode, ask one focused question before creating files or starting the complete workflow.

## Execution model: one agent, main thread

This skill runs entirely in the main thread. There are no sub-agents, no Task tool, and no parallel workers. One agent (you) performs every phase in order, owns every file, and never waits on anyone else. Your tools are read, bash, edit, write, grep, find, and ls.

Because no second reviewer exists, independence comes from a separate **disprove pass** (Phase 3): after all hunting is finished, you set aside your hunting notes and try to refute each candidate from scratch. A candidate is not confirmed until it survives that pass.

Pass labels. The ledger validator requires a different assignment owner for each reassignment, so label each pass instead of each agent: use `main-w1` as the owner `agent_id` for wave 1 hunting, `main-w2` for wave 2, and so on, and use `main-disprove` for checks recorded in the disprove pass and `main-final` for checks recorded in the final record re-check. These are labels for passes in your one thread, not separate agents.

## Universal execution safety

These rules apply in both operating modes. free-pi has no OS sandbox, so safety comes from what you choose to run.

- Validate by reading code. Run only the repository's own existing tests, or small offline checks on dummy data (a minimal function harness, a small malformed fixture, a locally rendered policy).
- Never run target code with network access, and never run it against live, deployed, shared, or production systems. Do not install dependencies or let builds fetch them. Use only tools already installed locally.
- Ask the user before running anything that executes code from the audited target, and say exactly what command you intend to run. Source inspection (read, grep, find, ls) needs no approval.
- Run checks with a minimal environment: do not pass credentials or tokens; use dummy principals, fixtures, and secrets. Do not read or copy the ambient environment, authentication state, or unrelated host paths into evidence.
- If a check would need network access, real credentials, a live service, or code execution you were not approved to run, do not run it. Keep the finding `needs_validation`, name the exact missing fact, and give a safe plan an owner could run.
- Stop at the minimum local effect that establishes a defect: a wrong return value, an unauthorized dummy record, a policy difference. Do not test availability against a live or shared process, publish artifacts, alter releases, or spend paid API quota.

Findings that need runtime proof you cannot safely or permissibly obtain stay `needs_validation`.

## Full audit setup

In full audit mode, resolve these values before reconnaissance:

- **Skill directory**: the absolute directory containing this `SKILL.md`.
- **Target**: the absolute repository root under review.
- **Repo name**: a stable repository identifier from the directory or local Git remote.
- **Output directory**: a new writable directory outside the target, defaulting to `~/security-audit-skill/<repo-name>/run-<N>`, where `<N>` is the next unused integer. Use a directory inside the target only when the user explicitly selects it and you verify that version control ignores the whole directory. Otherwise stop and request an external path.
- **Source ref**: the reviewed commit and whether the worktree is dirty. Do not treat unreviewed generated or modified files as another revision.

### Files and retained evidence

You write all run files: `run-metadata.json`, `architecture.md`, `coverage-ledger.json`, `findings.json`, `REPORT.md`, `FINDINGS-DETAIL.md`, and `NEEDS-VALIDATION.md`. Never edit target source.

Most checks are source reads and need no retained file (`method: "source"`, `artifact: null`). When an approved local check produces decisive evidence, save the small result (command output or fixture result, at most 1 MiB, a plain regular file with no symlinks, no archives, no secrets) at `<output-dir>/agents/<pass-label>/artifacts/<name>` and reference it from the check as `agents/<pass-label>/artifacts/<name>`, where `<pass-label>` is the check's own `agent_id`. If you cannot save it safely, do not cite it; keep `needs_validation` with the exact blocker.

For a reproduced check, record the command, exact test input, and only the environment variable names plus safe non-secret values needed to reproduce it.

Before hunting, write `run-metadata.json` with at least `run_id`, `repo`, `target`, `source_ref`, `profile`, `scope_paths`, `execution_policy: "single-agent-source-and-local-only"`, selected companion files, prior-run paths, and `run_status: "in_progress"`. Update it only when those facts change; candidate state belongs in the coverage ledger and `findings.json`.

## Full audit planning

The coverage, prior-run, and profile requirements in this section apply only in full audit mode.

### Coverage and prior runs

No one pass is complete. Build a deterministic coverage plan before hunting and update it after every unit you review. [RECONNAISSANCE.md](RECONNAISSANCE.md) defines the stable coverage units and [HUNTING.md](HUNTING.md) defines the coverage review that follows each hunting wave.

If prior runs exist, read every compatible `coverage-ledger.json` and `findings.json` before planning the current run:

1. Compare the relevant current source with each prior record and unit. A prior source ref alone is not evidence that a path is unchanged.
2. Carry a prior `confirmed` record into the current candidate set only when its relevant source and conditions are unchanged and its evidence still meets the current contract. Link it to a current ledger unit seeded `planned`, preserve its fingerprint, exclude only that carried root cause from hunting, and send the carried record through the current disprove pass; that pass becomes the unit's assignment owner and moves it to `candidate`.
3. When relevant source for a prior `confirmed` record changed, create a current planned revalidation unit. Do not put that record on the hunting exclusion list. It remains confirmed only if the current disprove pass establishes the current path and result.
4. Make prior `needs_validation`, `deferred`, `blocked`, `out_of_scope`, and any changed-source unit current work. A still-external `needs_validation` record may be carried only after the current source trace is checked and linked by fingerprint to a current `planned` unit whose disprove-pass re-check supplies its owner and evidence; the record keeps the unresolved blocker. These prior states never suppress a current unit.
5. A prior same-source covered unit may inform priority, but it remains visible in the current ledger. A prior `rejected` record suppresses only the unchanged failed claim, not coverage of its unit; changed evidence creates current work.
6. Read the prior profile and scope. A prior `quick` or scoped ledger contributes only its recorded evidence and gaps, never an implied "rest is fine."

If no prior ledger exists, say so in the final coverage statement. Never imply that one run exhausts the target.

### Run profiles and scope

During full audit setup, pick a profile from the user's request or propose one from the target's size and stakes. Record it in `run-metadata.json` (`profile`, `scope_paths`) and state it in the report. The default is `standard`.

- **`quick`** — a bounded pass for small targets, re-runs, or a fast first look. Coarsen ledger units to surface x boundary x attack class (subsystem uses the fixed canonical `profile/quick/all-in-scope-subsystems` identifier), run exactly one hunting wave followed by exactly one coverage review. Do not start a second hunting wave: record the review's accepted discoveries and reassignments as `deferred`.
- **`standard`** — the workflow as written.
- **`deep`** — for high-stakes or large targets. Split ledger units per subsystem and lifecycle mode, repeat hunting waves and coverage reviews until a review finds nothing new, and give `prior_covered_same_source` units a second pass.

A **scoped run** audits a subset: named paths, one subsystem, one companion domain, or the diff between two source refs. Seed ledger units only for in-scope surfaces and record everything else as `out_of_scope` — never as `covered`. A scoped or `quick` run must present itself as partial coverage.

Profiles change breadth and repetition, never the evidence bar. Do not scale away the candidate gate, the execution safety rules, `needs_validation` discipline, schema validation, or the disprove pass for `confirmed` records.

#### Context and time limits

One agent has finite context and time. Work units in priority order (HUNTING.md). If you cannot finish every unit, stop starting new ones, mark each untouched unit `deferred` with reason `context_or_time_exhausted`, finish the disprove pass for every candidate you already have, and set `run_status: "incomplete"` with the exact `incomplete_reason`. Tell the user what was not covered. If you cannot disprove-check every candidate, keep the unchecked ones as `candidate` ledger units with an unresolved reason; they never enter `findings.json` and are never presented as findings. Never claim complete coverage after an early stop.

## Core principles

### Require a boundary and result

For every candidate, name the lower-trust principal, accepted input or action, intended control, crossed boundary, affected principal or resource, and concrete observed or owner-observable result. Do not elevate a missing best practice, guessed deployment behavior, generic parser crash, or self-impact into a security finding.

### Use bounded local evidence

Static analysis establishes the source path. Approved local tests resolve behavior when the execution safety rules allow them: a minimal function harness, existing unit test, small parser fixture, dummy-tenant integration test, or locally rendered configuration. Stop at a wrong return value, unauthorized dummy record, sanitizer finding, policy difference, or other minimum effect. Do not extend the local check beyond the minimum boundary result or produce persistence, post-fault, or concealment material.

### Respect source visibility

Deployment controls, proxy behavior, provider settings, browser headers, identity policy, broker ACLs, packaging, and topology are real controls. If they are required and absent from the repository, do not assume either presence or absence. Use `needs_validation` with the exact missing fact and a safe owner-observed or local plan.

### Separate priority from certainty

Only `confirmed` records receive severity. Likelihood and impact must reflect the demonstrated conditions and result; overall severity cannot exceed demonstrated impact. `needs_validation` means a specific source-grounded boundary hypothesis is blocked, not a low-confidence confirmed vulnerability, and it has no severity.

Calibrate overall severity with these anchors:

- **critical** — an unauthenticated actor gains code execution, full data-store access, or takeover of arbitrary accounts.
- **high** — an actor fully defeats an explicit security control with real consequences: authentication bypass, cross-tenant read or write, stored script execution affecting other users, authenticated code execution, or an unauthenticated remote stop of a shared service.
- **medium** — a real boundary violation with limited blast radius, uncommon preconditions, or consequences confined to a narrow resource set.
- **low** — disclosure of non-secret internals, or an effect requiring sustained effort for minimal gain.
- **informational** — a confirmed but minimal-impact observation, useful mainly as a prerequisite inside a larger finding.

The high/medium discriminator: does the demonstrated result fully defeat an explicit control for an action with real consequences, or only weaken it? If you cannot state the concrete damage, the severity is lower than it feels.

### Recommend the smallest effective source fix

For each confirmed finding, identify the invariant the code must enforce and the narrowest source change that enforces it at the last trusted decision point. Prefer specific repository-relative changes and regression tests over generic hardening advice. The audit describes fixes; it does not modify target source.

## Full audit workflow

In full audit mode, you perform all six phases yourself, in order, in the main thread:

1. **Reconnaissance** — work through the four reconnaissance passes in [RECONNAISSANCE.md](RECONNAISSANCE.md) in order, then write the architecture summary and the initial deterministic coverage ledger.
2. **Coverage-led hunting waves** — take `planned` ledger units one at a time in priority order and hunt each with [HUNTING.md](HUNTING.md), [ATTACK-CLASSES.md](ATTACK-CLASSES.md), and the selected domain companions. After each wave, run the coverage review described there and repeat until it finds nothing new (or the profile or limits stop you).
3. **Disprove pass** — set aside your hunting notes. For each candidate, re-read the cited source from scratch, argue the strongest defense, and try to refute it, as defined in [VALIDATION-AND-REPORTING.md](VALIDATION-AND-REPORTING.md). Only candidates that survive are decided as `confirmed` or `needs_validation`.
4. **Structured output** — write all final `confirmed`, `needs_validation`, and `rejected` records to `findings.json`; validate it with `report-schema.json` and `validate-findings.cjs`, and validate the coverage claim with `validate-coverage-ledger.cjs`.
5. **Final record re-check** — re-verify each retained record against the source once more, reading only the record, and reconcile corrections or state changes.
6. **Target-neutral report** — derive `REPORT.md`, `FINDINGS-DETAIL.md`, and `NEEDS-VALIDATION.md` from the final records, with no live-probe instructions.

Do not end the run before one of exactly two terminal states: (a) all Phase 6 artifacts are written and both validators pass, or (b) `run_status: "incomplete"` is recorded with its exact reason and the gap is disclosed in the report. Never stop mid-phase.

## Anti-patterns

1. Checklist deviations presented as vulnerabilities.
2. Defense-in-depth advice with no reachable boundary violation.
3. Live or shared-environment testing where bounded local evidence is insufficient.
4. Guessing provider, proxy, browser, identity, or deployment behavior not present in source.
5. Treating intended same-principal authority or self-impact as a cross-boundary result.
6. Reporting a parser or runtime effect stronger than the observed effect.
7. Recording prose-only hunting results that cannot be deduplicated or verified.
8. Re-reporting carried same-source prior confirmed records or using them as exemplars that anchor the hunt.
9. Assigning severity to `needs_validation` records.
10. Writing the report before the disprove pass and final re-check, or letting prose and JSON disagree.
11. Confirming a candidate in the same breath you found it, without a separate attempt to refute it.

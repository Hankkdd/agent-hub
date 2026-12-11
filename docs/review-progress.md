# Review progress and automatic stops

The ordinary review workflow stops its automatic author/reviewer loop when a subsequent author round
has the same observable source tree and review context, and supplies no new completed tool or test
evidence. This applies after requested changes and after post-approval tests fail. The stop leaves the
task idle for the user; it grants neither approval nor successful validation. Reply with instructions
to run another bounded turn. Existing queued user instructions remain explicit continuation input.

## Source and context

Optional version 1 `progress` metadata extends the existing `review_checkpoint` event. It records the
complete Git tree identity, a bounded review-context identity, and the author/evidence event sequence
bounds. The context includes the requirements, reviewer instructions and applied rules, base revision,
reviewer session/model/effort and test command. A commit identity change alone is not progress: an empty
commit still has the same tree. Edits beyond the prompt's truncated diff and binary edits change the
tree and retain review.

Equality requires a clean committed index and worktree, including non-ignored untracked files and
submodule status. Index flags that can hide tracked changes make source equality unknown. Ignored
build/runtime output is not part of the Git source identity; new observations of such state belong to
tool/test evidence. Source reads have time/output limits and check identity/status again after capture.
Unavailable, oversized, cancelled or otherwise unverifiable reads retain normal review. This is a
bounded observation of a quiescent task worktree, not filesystem locking against external writers.

## Evidence

Comparison uses existing durable events, not a new ledger. Completed tool input/output/error-status observations
and test command/result/output are compared with observations in the previous round. New evidence
can retain review without a source edit. Repeated identical observations, event counts, transport
timestamps, round numbers, file-write acknowledgments and an author's narrative do not establish new
evidence. Structured diagnostic collection time and duration are excluded; diagnostic result and
truncation metadata remain significant. Unstructured output differences are treated conservatively as
new evidence, without attempting semantic interpretation of arbitrary tools.

Pending, missing, clipped or oversized current observations, and an incomplete prior observation
needed for comparison, leave the result unknown and keep normal review. With no new observations,
there is no new evidence to compare. Over-budget scans also retain review. Event scans are capped at
4,096 events and individual compared strings at 256,000 UTF-16
code units. Observation fingerprints live only during comparison and never enter events, prompts or
telemetry. The persisted source/context identities support the workflow decision; no new raw tool
output, request text, document paths or credentials are copied into progress events.

Tool completion events retain the provider's existing `isError` flag. Legacy tool events without that
flag cannot establish equal outcomes when a current observation needs comparison.

## Persistence and continuation

`review_no_progress` records the reason (`review_changes` or `tests_failed`), attempted round, prior
checkpoint/review/test event references, source tree and current author sequence bounds. It invalidates
readiness for publishing and is shown with localized continuation guidance in chat and task activity.
Planner reports carry a structured `reviewStop`, without presenting an earlier approval as a new
verdict. Restart reads the same decision and does not launch another model call merely because a
review stopped. Legacy checkpoints without progress metadata cannot establish a no-progress stop.

The checkpoint shape is compatible with reviewer configuration work tracked in issue #16, while
reviewer replacement and pending-review resume remain outside this change. A source, requirement,
policy or reviewer-context change cannot be treated as an unchanged review basis. Integration-only
PR reviews retain their existing bounded behavior and are not covered by this guard.

Fake adapters, real temporary Git repositories, restart fixtures and bilingual render tests verify the
behavior. They never invoke a real model or provider quota. The change makes no claim about a measured
token-savings percentage; controlled evaluation is tracked separately.

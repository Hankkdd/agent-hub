# Subscription usage, repeated reads and review context

The main target is subscription usage. Local token reductions alone do not demonstrate reduced
Claude/Codex allowance consumption. Cloud review and auxiliary explanation invocations are measured
separately below.

Agent Hub gives authors and reviewers provider-neutral guidance to reuse current file/range reads,
batch related reads, and avoid repeating an identical successful check without a relevant change or
new reason. Edit/Write results already confirm their edits. Required repository reads and checks,
changed or incomplete files, and disputed evidence still require verification. This is model guidance,
not a filesystem cache or a tool denial; no adapter suppresses a read or substitutes cached file data.
The author also receives the exact JSON-quoted worktree directory and instructions to resolve relative
paths there. This prevents guessing an absolute checkout path and learning the real directory only
after failed reads, particularly when a local harness has no default environment preamble.

Every review still receives all user requests and the complete current bounded diff against the
starting commit. The current diff explicitly supersedes earlier snapshots. The verdict/findings
contract lives in the fixed reviewer instructions instead of being appended to every review message.
`reviewPrompt` must therefore be paired with `REVIEWER_SYSTEM`, as both review call sites do.

A replacement reviewer receives every distinct historical finding. A later model reply does not prove
that an earlier finding was resolved, so the handoff asks the reviewer to check each against current
source. Identical findings are serialized once. Subsequent calls stop replaying that historical block
only after durable invocation and parsed-review events prove successful delivery to the same native
thread and reviewer session. A failed call, missing parsed verdict or different native thread causes
the history to be sent again. This decision is rebuilt from events after restart; no in-memory delivery
ledger or new database state is introduced. Requirements and the complete current diff are always sent,
including on a resumed or replacement thread. Existing review gates, tests and round limits apply.

The changes apply to Claude, Codex and local Claude through their shared workflow prompts. Gemini
receives ordinary conversation guidance but remains excluded from coding/review workflows.

## Keep local-task explanations off the subscription

For a local author, automatic and regenerated committed-diff explanations use the local adapter and
the author's model, regardless of the cloud explainer preference. Explanations use native structured
output, no filesystem/shell/MCP tools, no reasoning-effort override and no subscription fallback.
Unavailable inference or invalid output remains a visible non-gating explanation error. The selected
cloud reviewer still performs its normal review; cloud-authored tasks keep their existing routing.

An additional subscription-focused run reused the same baseline and the same two-stage fixture,
models, reviewer effort and native-session continuation. Both stages received Codex approval, passed
Hub tests and passed the same 96 independent acceptance assertions. Both local explanations covered
every supplied hunk with no error. Recorded Hub invocations were:

| Cloud work, both stages | Baseline | Subscription candidate |
| --- | ---: | ---: |
| Codex reviewer | 2 | 2 |
| Codex diff explanations | 2 | 0 |
| Total cloud invocations | 4 | 2 |
| Local diff explanations | 0 | 2 |

This eliminates two subscription-consuming explanation invocations, not 50% of measured subscription
allowance. Each Hub invocation can contain multiple native model requests. Account-wide quota windows
were recorded before/after, but this Codex conversation and other work can also consume shared limits;
their delta is not attributed to this fixture. Raw Codex aggregate semantics remain unverified, so no
cloud token totals, additive resumed deltas, dollar savings or quota percentage savings are claimed.
See [OpenAI's usage guidance](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan):
usage depends on model, task complexity, context, reasoning, speed and tools.

One follow-up local explanation initially used English. The schema now requests Taiwan Traditional
Chinese and requires a Han character; this is not a complete language classifier. A separate local-only
regeneration produced complete Chinese explanations with zero registered cloud adapters and zero
cloud invocations. The initial output is retained; cloud review was not repeated for that language fix.
Local serving counters for the matched two-stage run, now including the migrated explanation work,
were 79,587 prompt tokens, 56,592 cached prompt tokens, 22,995 uncached prompt tokens, 7,725 output
tokens and 14 model requests. The separate local-only language check is excluded from those totals.

The subscription-aware version passed typecheck, lint, 1,915 server tests (plus 13 existing TODO),
502 web tests, the web build and documentation navigation checks. Regression coverage includes local
model selection, regeneration, read-only/tool-disabled calls, invalid output, inference failure and no
cloud fallback; existing cloud-authored explanation tests remain in place.

## Evaluation

Live inference is a separate, explicitly authorized manual operation. Normal tests use fake adapters.
Compare isolated Hub databases against the same initialized fixture and the same initial/follow-up
requests, model IDs, native CLI versions, image, context/output limits and reviewer effort. Use actual
Hub workflows, retain both providers' native thread IDs across the follow-up, require review approval
and the same regression tests, and record auxiliary explanation calls separately. Do not deploy an
unmerged candidate to production for this comparison.

For a dedicated local inference server, capture prompt, cached prompt, output and successful-request
counter differences around each sequential phase. Exclude overlapping local tasks and note the cache
state and trial order. Record read/tool counts as well as input totals: model guidance changes behavior
probabilistically. A small fixture is evidence about that run, not a general savings guarantee.
Never add ambiguous cumulative CLI observations, subtract unverified resumed cloud readings, equate
cached tokens with fresh computation, or infer dollar savings from local counts. Preserve failed runs.

## Read/context-only comparison: 2026-12-13

An operator-authorized live run compared the merged baseline tree at `c675f44` with the read/context
candidate at `c345192`, before local explanation routing was added.
Both used isolated authenticated Hub applications and SQLite databases, real local Claude Code/Qwen
and cloud Codex adapters, and the same two user requests against the same initialized three-file
port-parser fixture. The follow-up added validated custom fallback behavior. No unmerged code was
installed in production. The comparison verified that no production local invocation overlapped it.

Model/runtime settings stayed fixed: `nvidia/Qwen3.6-35B-A3B-NVFP4`, vLLM 0.28.0 with 32K context,
4K native output limit and concurrency 1; Claude Code 2.1.296; Codex 0.162.1 with
`gpt-6.1-terra` at low effort; the same cached worker image. Both author and reviewer kept their
native thread IDs for the follow-up. Each phase was approved in its first review round and passed
Hub's tests. All three trial variants also passed 96 identical independent acceptance assertions in a
read-only, network-disabled container; those assertions were not supplied as model answers or edited
by an author. Two cloud diff-explanation calls per variant were recorded separately.

The serving-counter deltas below cover local inference only, including all native tool-loop requests.
These are not cloud accounting totals. Read counts include both successful and failed Read calls.

| Version | Phase | Model requests | Prompt tokens | Cached prompt | Uncached prompt | Output tokens | Reads |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | initial | 8 | 36,669 | 23,056 | 13,613 | 2,906 | 5 |
| Before | followup | 9 | 82,820 | 64,976 | 17,844 | 5,075 | 4 |
| Read/context candidate | initial | 6 | 30,166 | 20,960 | 9,206 | 2,781 | 3 |
| Read/context candidate | followup | 5 | 33,566 | 23,056 | 10,510 | 2,453 | 2 |

Across both phases, prompt tokens fell from **119,489 to 63,732 (46.7%)**, uncached prompt tokens from
**31,457 to 19,716 (37.3%)**, and output tokens from **7,981 to 5,234 (34.4%)**. Model requests fell
from **17 to 11**, Reads from **9 to 5**, failed wrong-directory reads from **2 to 0**, and author Bash
calls from **7 to 3**. The author still read source and tests and performed validation. Savings were not
obtained by dropping requirements, the current diff, historical findings or the review/test gates.

An earlier guidance-only trial is retained: 104,987 prompt tokens, 23,243 uncached prompt tokens,
6,350 output tokens, 16 requests and 9 Reads, including two wrong-directory failures. That result did
not demonstrate fewer Reads. Inspecting its failed calls led to the explicit worktree-directory fix;
its evidence was preserved rather than replaced by the final trial.

For identical full requests and an identical complete diff, a deterministic host-side comparison
measured reviewer messages at **5,410 versus 5,219 UTF-8 bytes**. This is a 191-byte reduction per
message, not a token estimate. Fixed reviewer instructions grew by 917 bytes because they now contain
the reuse guidance and full verdict contract. Codex supplies those instructions at thread creation;
other adapters retain their existing system-prompt behavior. Therefore the first combined context is
larger, and the observed token reduction mainly reflects fewer tool-loop requests and shorter history,
not a claim that moving text between prompt fields removes its initial cost. Replacement-reviewer
history deduplication/delivery behavior was exercised with fake adapters, including restart, failed
calls and changed native thread identity; these live trials used the same reviewer throughout.

Trial order was baseline, guidance-only, then final candidate. The inference service remained warm;
its cache was not reset and decoding was not fixed to a benchmark seed. Task paths, UUIDs, generated
implementations and tool outputs differ. This is one small exploratory comparison, not randomized
sampling or a general 47% savings guarantee. No cloud token or dollar savings are claimed: Codex
thread aggregates remain scope-unknown and are preserved as separate observations without summation
or subtraction of resumed readings.

The read/context-only version passed typecheck, lint, all automated tests (server: 1,911 passed and 13 existing TODO;
web: 502 passed), and the web build. One existing hunk-limit test exceeded its 5-second timeout while
inference and the suite ran together; it passed alone and in the final complete run after inference.
No test assertions, timeouts or suppressions were weakened.

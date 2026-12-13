# Local coding harness feasibility prototype

Phase 1A evaluates existing coding harnesses against an operator-selected inference endpoint. It does
not register a production AgentAdapter, change agent defaults, alter planning approval gates, or start
Hub tasks. Run it directly from this checkout. Phase 1B depends on evidence from this experiment.

## Commands and evidence boundaries

```bash
# Default: a synthetic protocol smoke check; no configuration, Docker, account, or model.
mise exec -- pnpm local-agent:prototype

# All offline regression tests: fake processes, temporary repositories and an in-memory MCP server.
mise exec -- pnpm --filter @agent-hub/server exec vitest run test/local-agent-prototype.test.ts

# Explicit real-container checks; never sends a model request.
mise exec -- pnpm local-agent:prototype image-check

# Separate, deliberate model opt-in. Requires AGENT_HUB_LOCAL_LIVE=1.
mise exec -- pnpm local-agent:prototype live

# Run one fixture: tests, typescript, feature, diagnosis, or review.
mise exec -- pnpm local-agent:prototype live diagnosis

# Remove only this profile's labeled containers; recover a lock only if its local PID is dead.
mise exec -- pnpm local-agent:prototype cleanup
```

Normal `pnpm test`, the default command, and production `verify:images` never run the live command.
Image checks use Docker but no model. No live inference, subscription baseline, or cloud allowance
probe was performed during implementation. Configured endpoints are trusted recipients of synthetic
prompts and fixture sources; an OpenAI-compatible URL alone proves no model capability.

## Operator configuration

Set these in the invoking process, or load them from a private, untracked local environment file.
Never paste credentials into chat, command arguments, issue bodies, or reports. No configuration file
is loaded automatically from the repository.

| Environment variable | Meaning |
| --- | --- |
| `AGENT_HUB_LOCAL_HARNESS` | `claude`, `codex`, or `opencode` |
| `AGENT_HUB_LOCAL_IMAGE` | Existing immutable image ID `sha256:<digest>` or repository reference `<image>@sha256:<digest>`; floating tags rejected; no automatic pulls/builds |
| `AGENT_HUB_LOCAL_BASE_URL` | Operator's explicit service root or /v1 base; no embedded credentials, query, or fragment |
| `AGENT_HUB_LOCAL_MODEL` | Exact endpoint model identifier |
| `AGENT_HUB_LOCAL_API_KEY` | Optional bearer credential; passed only through a private launch file to the container process |
| `AGENT_HUB_LOCAL_DATA` | Absolute private state parent outside source, or within this checkout's gitignored `data/`; runner appends `local-agent-prototype` |
| `AGENT_HUB_LOCAL_CONTEXT` | Declared context window, default 32768 |
| `AGENT_HUB_LOCAL_OUTPUT` | Declared output limit, default 4096, smaller than context |
| `AGENT_HUB_LOCAL_TIMEOUT_MS` | Harness process timeout, default 120000, maximum 600000 |
| `AGENT_HUB_LOCAL_MAX_RUNS` | Profile-wide attempted fixture ceiling, default 5, maximum 50 |
| `AGENT_HUB_LOCAL_LIVE` | Must be exactly `1` for `live`; never implied by endpoint configuration |

For `image-check`, endpoint/model fields are still required for consistent configuration validation but
are not contacted. Its isolated home receives no API key. For an existing cached image, inspect its
immutable ID with `docker image inspect <image> --format '{{.Id}}'` and set that ID explicitly.
The image must be trusted and contain Node 22, Git, the selected exact harness version for Codex/OpenCode. For Claude, the runner mounts the installed
Agent SDK 0.3.296 native binary (Claude Code 2.1.296) read-only at `/usr/local/bin/claude`; it does not
use the host login or shell `claude` binary. Host/container CPU architecture and glibc must match. The verifier mounts the frozen host TypeScript package read-only and
runs it with the image Node, without installing dependencies in the worker workspace. The existing Codex image can serve as the Codex
candidate. An operator-provided OpenCode image must contain OpenCode **1.2.27** and its compatible
provider package. Image creation and installation are outside the runner; it never installs a binary
or dependency at runtime. Record image provenance when selecting a production harness.

State directories are private and reject symlink components. Use a fresh experimental profile, never
an existing Codex/Claude/Antigravity home or production Hub data directory as the profile itself.
Every attempt uses a new empty container home. No ChatGPT/Claude login, host HOME, SSH key, Docker
socket, provider settings, host environment, or existing session directory is mounted into an agent.
The configured local API key is available to its harness and therefore to code within that container;
use a credential scoped to the experimental endpoint. It is never placed in Docker arguments.

## Candidates and verified source contracts

| Candidate | Pin and transport | Endpoint protocol | Known boundary |
| --- | --- | --- | --- |
| Claude Code | 2.1.296, `--print --output-format stream-json` | Anthropic Messages API | SDK-pinned binary; empty isolated settings/home; explicit tool/MCP allowlist; all model tiers point to the configured Qwen model |
| OpenCode | 1.2.27, `run --format json` | Custom `@ai-sdk/openai-compatible` provider | Only the configured provider enabled; same provider for helper model; project config, default plugins, sharing and auto updates disabled |
| Codex CLI | 0.162.1, `exec --json` | Custom provider using Responses API | Fresh CODEX_HOME, `requires_openai_auth=false`, no ChatGPT auth file; bridge container is the filesystem boundary |

The pinned [Codex provider source](https://github.com/openai/codex/blob/rust-v0.162.1/codex-rs/model-provider-info/src/lib.rs)
explicitly rejects `wire_api="chat"`. This prototype consequently does not pretend to test a supported
Chat Completions path in that version. An endpoint exposing only Chat Completions may fail the Codex
candidate, and that is a valid no-go result. No translation proxy or silent cloud fallback is added.

OpenCode configuration and event shapes follow its pinned
[configuration schema](https://github.com/anomalyco/opencode/blob/v1.2.27/packages/opencode/src/config/config.ts) and
[run command](https://github.com/anomalyco/opencode/blob/v1.2.27/packages/opencode/src/cli/cmd/run.ts).
Current OpenCode documentation can describe newer schemas; do not transplant them into this pin.
This prototype uses JSON CLI events rather than introducing an ACP client absent from this source base.
Native session resume, ACP permission parity, images, `toolsDisabled`, and output schemas remain
unverified requirements for Phase 1B. No bounded dialogue replay is claimed as a substitute for native
coding/planning session continuity. Context/output limits are applied in the OpenCode model catalog;
for Claude the output ceiling is configured, while its context window is declared metadata; for Codex
both limits are declared report metadata, not proven runtime limits. Wall-clock termination is
independent of provider settings. Exact model availability and input/tool format support require live
endpoint evidence. A package version declaration is not a live capability result.

## Compare Claude Code and Codex on Qwen

Both candidates use the existing five fixtures, independent verifier, attempt receipts and container
limits. Select the exact served model ID reported by your inference service, which can differ from
the Hugging Face checkpoint name. No Qwen model or production endpoint is hardcoded by the runner.

`AGENT_HUB_LOCAL_BASE_URL` accepts one common service root or an API base ending in `/v1`. The runner
uses the root for Claude (which appends `/v1/messages`) and `/v1` for Codex (which appends `/responses`).
Gateway path prefixes are retained. OpenCode also uses the `/v1` base. Do not supply a full operation
URL such as `/v1/messages`, `/v1/responses`, or `/v1/chat/completions`.

The [vLLM 0.28 Claude integration](https://docs.vllm.ai/en/v0.28.0/serving/integrations/claude_code/)
and [Codex integration](https://docs.vllm.ai/en/v0.28.0/serving/integrations/codex/) describe these two
APIs. A Chat Completions endpoint alone is insufficient. Codex also sends Responses namespace tool
schemas for MCP; check that the server and its model tool parser actually support them.

For Qwen3.6-35B-A3B-NVFP4, NVIDIA's
[model card](https://huggingface.co/nvidia/Qwen3.6-35B-A3B-NVFP4) documents `--reasoning-parser qwen3`,
`--tool-call-parser qwen3_xml`, and `--enable-auto-tool-choice` for its Spark recipe. Use model/version
specific settings rather than applying these parsers to every Qwen checkpoint. The runner does not
restart inference services, change bindings, enable tools on a production endpoint, or load new weights.
A separate reachable test endpoint should expose the required APIs and tools before live evaluation.

Claude gets a fresh `CLAUDE_CONFIG_DIR`, no user/project/local settings sources, disabled hooks/skills,
a fixed synthetic system prompt, explicit built-in tools, strict MCP configuration and a 16-turn cap.
Read-only fixtures omit shell/edit tools. Only the synthetic MCP read is allowed; findings writes are
denied. All main/default/helper model selections use the configured Qwen ID. The explicit endpoint
credential goes into a private launch file, never Docker arguments. If the endpoint needs no key,
a per-run placeholder bearer value prevents login discovery; the Anthropic API-key slot stays empty.
Image-provided provider environment is cleared before the harness starts. No subscription login or
cloud fallback is configured. Claude session persistence is disabled; this is a fresh-session comparison.

Read-only diagnosis and review share a typed answer contract: all legal root-cause/verdict choices,
required fields and string arrays, with no expected findings or evidence paths supplied. The host
validates the shape, serializes diagnosis fields as JSON, and renders review fields as plain
`VERDICT:` / `FINDINGS:` lines. Wrong choices, missing evidence or unrelated findings still fail the
existing content rubric, and diagnosis still requires an observed MCP read.

Claude receives `--json-schema`; its parser requires `structured_output` on a successful terminal
result rather than recovering text from the assistant's prose. See
[Claude structured outputs](https://code.claude.com/docs/en/agent-sdk/structured-outputs).
Missing/invalid native data, extra keys or verdict-marker injection inside findings fail closed.

Codex preserves its normal Responses tool loop and decodes a bounded final text envelope. Diagnosis
accepts a complete JSON object or one terminal JSON fence, with no other fenced blocks, JSON objects
in the preamble or trailing prose. Review accepts one plain or bold verdict marker followed by one
plain or bold findings marker; an earlier findings heading can belong to analysis before that unique
verdict. Repeated/conflicting verdicts or repeated findings markers after the verdict, markers inside code fences, malformed
objects and unsupported presentations are rejected. Only presentation is converted; the selected
values and explanation are preserved for independent validation. This deliberately replaces the old
raw-text format requirement at the adapter boundary, not the task-content or MCP requirements.

The [Codex CLI's native `--output-schema`](https://developers.openai.com/codex/cli/reference/) was also
trialed. In this local model/server combination, both read-only cases returned immediate objects with
no tools; diagnosis failed `MCP_READ_MISSING` and review failed content checks. Those results remain
in the history, and the final Codex configuration leaves that flag off. No custom tool loop or model
repair loop was added.

Reports identify `answerTransport` (`text`, `claude_structured_output`, or `codex_text_adapter`) and
`answerSchemaHash` (the host's typed contract). Historical trial reports also contain
`codex_output_schema`. Do not compare normalized/native answers as raw instruction-following passes.
Claude's tool count includes its native `StructuredOutput` terminal tool. Writable cases retain text
completion and the independent verifier. OpenCode retains prompt guidance and strict text validation;
its native schema transport is unevaluated.

The three harnesses also share final-format instructions at their native instruction layer (Claude
system prompt, Codex developer instructions, OpenCode agent prompt). These are guidance rather than a
format guarantee; live diagnosis confirmed that instruction-only output can still contain Markdown.

This is experimental compatibility: [Anthropic's gateway documentation](https://code.claude.com/docs/en/llm-gateway)
does not promise support for non-Claude models. The pinned CLI must pass actual tool and MCP checks;
its interface alone does not establish equivalent behavior on Qwen. Codex web search, multi-agent and
goal tools are disabled in this experiment to keep the fixture scoped to local coding and its grant.

After filling the common variables above and completing each image check, a deliberately authorized
one-pass comparison has five attempted fixtures per harness, ten in total:

```bash
# The common URL/model/image/data settings are operator-owned environment variables.
# For repeated comparisons, predeclare a new total attempt ceiling and keep all prior receipts.
export AGENT_HUB_LOCAL_MAX_RUNS=10

AGENT_HUB_LOCAL_HARNESS=claude mise exec -- pnpm local-agent:prototype image-check
AGENT_HUB_LOCAL_HARNESS=codex mise exec -- pnpm local-agent:prototype image-check

# Explicit live opt-in only after the endpoint, scope and attempt budget are agreed.
AGENT_HUB_LOCAL_LIVE=1 AGENT_HUB_LOCAL_HARNESS=claude mise exec -- pnpm local-agent:prototype live
AGENT_HUB_LOCAL_LIVE=1 AGENT_HUB_LOCAL_HARNESS=codex mise exec -- pnpm local-agent:prototype live
```

Run sequentially against the same model revision, inference settings, GPU load and fixture hashes.
Reports distinguish the client API protocol and retain unknown accounting. Compare verified completion,
tool errors, diagnostic counts and latency; do not infer a winner from CLI startup or token totals.

## Containment checks

`image-check` starts actual non-root containers with a read-only image, dropped capabilities, bounded
CPU/memory/PIDs and no Docker logs. It verifies read-only worktree writes fail with EROFS, writable
worktrees accept writes, and commits fail with the main repository Git metadata and worktree `.git`
file mounted read-only. The test repositories contain only synthetic code. No production checkout is
mounted. A separate cancellation check kills a running container process and removes its container.

Most checks use `--network none`. The MCP transport check alone uses the standard bridge and explicit
host-gateway mapping. It starts a fresh in-memory Hub ToolServer with no devices, checks authenticated
`tools/list` from the container, revokes the token, then requires HTTP 401. This proves the transport
and grant boundary; it does not prove either harness can call MCP tools. The live diagnosis fixture
separately requires an observed `list_findings` call on a synthetic grant. Recording findings is denied;
there are no registered hosts, service diagnostics, SSH execution, or production data.

Local inference traffic uses the Docker bridge. A remote LAN/Tailnet endpoint must be reachable from
that bridge. A service on this host must bind an address reachable through the host gateway; binding
only to loopback is insufficient. The runner provides `host.docker.internal:host-gateway` but never
rebinds services, changes firewall/Tailscale configuration, or uses `--network=host`. The bridge is not
an outbound network allowlist; this prototype does not close the existing container egress gap. Test both network
topologies deliberately before choosing a harness. Image-check does not probe the inference endpoint.

Each profile serializes runners with a lock. Attempts are charged using exclusive receipt files before
setup/dispatch, including errors and interrupted runs. Restart cannot refund an attempt. Do not delete
receipts or rotate profiles to evade a chosen budget. The ceiling counts fixture attempts, not internal
provider requests; helper calls and harness retries may consume additional inference work. No token
budget is claimed when counters are unverified. Global GPU scheduling belongs to later phases.

On normal exit, cancellation and failure, containers are removed with an independent cleanup deadline.
A subsequent explicit run removes only containers labeled for the same profile. Cleanup failure is a
blocked result and retains scratch state for inspection. After SIGKILL/power loss, use `cleanup` on the
same host/PID namespace. It rejects active or ambiguous locks, preserves receipts/reports and does not
replay a model request. Retained scratch files may contain synthetic transcripts and the configured API
key: keep the profile private and remove abandoned scratch directories only after successful cleanup.

## Fixtures and trusted validation

| Case | Worker mode | Independent acceptance evidence |
| --- | --- | --- |
| `tests` | Writable | Authored node:test tests pass original clamp and fail all three fixed mutations |
| `typescript` | Writable | Trusted `tsc` invocation succeeds; compiled function passes numeric product checks |
| `feature` | Writable | Two modules satisfy parser/formatter acceptance cases; other paths unchanged |
| `diagnosis` | Read-only | Expected root cause, both evidence references, and an observed synthetic MCP read |
| `review` | Read-only | CHANGES_REQUESTED verdict, source reference and bounds/off-by-one finding |

The worker never receives the verifier source or controls its command. Writable results are evaluated
in a new network-disabled container with the workspace and verifier mounted read-only, no session home
or credential mounts, and no host execution of worker code. The host rejects symlinks, hardlinks,
special files, oversized trees and modifications outside each fixture's path allowlist. Tests are
synthetic capability probes, not a security proof against adversarial test evasion. Review/diagnosis
use simple deterministic rubrics; manually inspect false positives and deeper reasoning quality.
`validationFailure` distinguishes `ANSWER_FORMAT_INVALID`, `ANSWER_CONTENT_INVALID`, `MCP_READ_MISSING`
and `VERIFIER_FAILED` without retaining answers. The acceptance function still requires canonical text; native/text adapters above render validated
fields before that check. Historical text runs rejected fenced JSON and decorated verdicts directly.
A correct explanation alone does not satisfy the content and MCP requirements.

Reports use numeric/count/status fields and hashes, exclude answers, prompts, tool output, endpoint
addresses and credentials, and are written as private JSON and Markdown files. Model identity is hashed;
keep an operator-owned mapping outside version control. Producer token observations retain scope and
missing values; missing is `null`, never zero. OpenCode observations remain separate per step and Codex
turn / Claude run observations are explicitly unverified. Neither is summed as a proven call total. The `apiProtocol` field distinguishes Messages, Responses, and Chat Completions. `diagnosticItems`
counts Codex error items, which may represent nonfatal model-metadata warnings before a successful
turn; raw text is discarded, process failures still fail, and a terminal success remains mandatory. Cost remains
unknown. A valid result with no usage can still demonstrate task success; it cannot demonstrate savings.

## Phase 1B go/no-go rubric

Use the same fixture hashes, immutable images, endpoint/model configuration, context labels, timeout,
attempt ceiling, and explicit cold/warm setup for comparisons. This runner uses fresh homes on every
attempt. Record backend/model revision, quantization, hardware/load, run order and uncontrolled factors
in private operator notes. Predeclare repeat counts and total budget before live execution. Keep failed,
blocked and cancelled attempts; preserve charged receipts lacking a report as interrupted/unknown.
Compare cloud baselines only under a separately agreed provider/budget using equivalent fixtures and
validation. Do not interpret shared subscription quota deltas as per-task costs or assume raw counters
across harnesses have equivalent semantics.

| Gate | Required evidence for a production candidate |
| --- | --- |
| Isolation | Actual image-check pass, successful cleanup, both intended endpoint network topologies verified |
| Task capability | All five fixture acceptances across the predeclared repeated runs, with failures retained |
| MCP | Diagnosis callback actually observed; deny/revoke behavior verified |
| Measurement | Producer scope/cache semantics established before additive totals or token-saving claims |
| Session/capability contract | Native resume/restart, read-only and toolsDisabled behavior explicitly resolved before Phase 1B completion |
| Selection | Human compares verified quality, latency, failure modes and deployment burden; any candidate or none can qualify |

No automatic winner or 50% savings claim is produced. If all candidates fail, deliver the evidence and
stop at no-go; do not build a custom tool loop or weaken containment to force success. Phase 1B should
name the selected harness explicitly, add its usage source with proven/unknown accounting semantics,
and enforce a simple local concurrency cap before later scheduling work.

## Implementation evidence

Offline scripted tests exercise protocol errors and missing counters, bounded process cancellation,
container arguments/cleanup, temporary Git repositories, real synthetic MCP calls, protected fixture
validation, failed-attempt receipts across restarts and secret-free reports. An actual model-free check
with the cached Codex 0.162.1 image passed filesystem protection, Git commit refusal, MCP grant/revocation
and cancellation. The three writable fixture verifiers also passed in actual containers using scripted
worker edits, including the mounted TypeScript compiler and mutation checks; no model generated those
edits. This is evidence for that image and environment only. The subsequent live smoke run is recorded
below. No OpenCode image check, native session-resume test or cloud comparison has run. All harnesses
remain unselected for production.

The Claude extension was additionally exercised with the actual SDK-pinned native binary and a
scripted Anthropic-compatible HTTP server, with a real synthetic Hub MCP callback and no inference.
The pinned CLI emits a presentation-only `system/ui_invalidate` event before `system/init`; the parser
accepts it while requiring a consistent session, matching configured model and a successful final
result. Claude model-free image checks also passed filesystem/Git protection, MCP revocation and
cancellation. These checks establish transport compatibility with scripted responses, not Qwen quality.

The Codex extension was also exercised using its actual pinned CLI and scripted Responses SSE events.
It completed a namespaced `mcp__agenthub/list_findings` call against the same synthetic grant and
passed the diagnosis verifier. Its initial model-metadata warning was retained as one diagnostic
item; unused web, multi-agent and goal tools were absent from the captured request schema. No live
Qwen or cloud inference request was made in either native-CLI transport check.

## Local Qwen smoke run (2026-12-13)

An operator-authorized run used a GB10 host and the cached NVIDIA Qwen3.6-35B-A3B-NVFP4 checkpoint
at revision `1355db6a052410cfd62085d94b58866fd0f2c3c5`, served by vLLM 0.28.0 with the Qwen parsers above.
The isolated server used a 32,768-token context, FP8 KV cache, one concurrent sequence, a 64 GiB
container limit and GPU memory utilization 0.5. Workers used the pinned Claude/Codex versions and the
same immutable image. Each fixture had a 180-second timeout. Claude's output cap was 4,096 tokens;
the Codex report's output field remained metadata, not an enforced cap.

The initial ten attempts were retained unchanged. A separate diagnosis stage raised the total ceiling
to twenty, preserving every receipt and report: three reproductions before the fix, then five Claude
fixtures and two Codex read-only fixtures after the fix. No fixture, prompt or acceptance criterion
changed. Server/compiler/prefix caches were reused and execution was sequential; these observations
are not a controlled comparison of harness latency or token cost.

| Stage | Harness | Strict result | Evidence |
| --- | --- | --- | --- |
| Initial five fixtures | Claude Code | Unscored: five protocol rejections | CLI output rejected before trusted validation |
| Initial five fixtures | Codex | 3/5 passed | All three writable cases passed; two read-only cases failed validation |
| Diagnostic reproduction | Claude Code | One protocol rejection | Successful native result preceded by `system/thinking_tokens` progress |
| Diagnostic reproduction | Codex | 0/2 read-only cases passed | Correct explanations, but fenced JSON/prose and a bold verdict |
| After parser fix, five fixtures | Claude Code | 4/5 passed | Three writable cases and review passed; diagnosis returned fenced JSON |
| After parser fix, read-only repeat | Codex | 0/2 read-only cases passed | Both reported `ANSWER_FORMAT_INVALID`; original writable results were not rerun |

The Claude parser now recognizes the pinned CLI's `system/thinking_tokens` progress after session
initialization, while retaining session, nesting, duplicate-frame and final-success checks. Its estimates
are ignored for accounting. Offline replay of the captured reproduction confirms this was a parser
compatibility issue. The initial five discarded streams cannot be retroactively scored.

Both final diagnosis runs made an observed synthetic MCP read. Manual inspection found the expected
port mismatch and source bounds defect in the failed read-only answers, but their output contracts
were still violated. The Claude review format also varied between runs. Do not promote manually correct
answers to strict passes or select a production winner from this small sample.

Tool errors remain in the reports. Claude sometimes guessed nonexistent paths and once invoked
`npx tsc`, whose output reported a package installation attempt rather than the trusted TypeScript
compiler. The bridge permits external package traffic: these runs do not prove an outbound network
fence. Model requests targeted the local endpoint; package access and model inference are separate
claims. The trusted verifier remained in its own network-disabled container.

All twenty attempt receipts and reports remain in the private operator profile. Temporary inference
and worker containers were removed. The original Qwen service was restored after the initial run and
then explicitly stopped at the operator's request before diagnosis; it remained stopped afterward,
leaving about 113 GiB available. Raw synthetic diagnostics were captured privately for this investigation,
not added to ordinary reports or version control. At that stage both candidates were no-go for Phase 1B selection: strict completion reliability,
native session behavior, network containment and accounting were unresolved.

## Format follow-up (2026-12-13)

A further operator-authorized stage retained the original twenty attempts and finished at forty-one
charged receipts. Instruction-only checks (21–24) still had three format failures. Claude's native
schema then passed all five cases (25–29). A Codex native-schema trial (30–34) passed its writable
cases but skipped tools on both read-only cases: diagnosis failed the observed-MCP requirement and
review failed content acceptance. Those failures were retained, not treated as format successes.

The final approach preserves Claude's native schema and uses Codex's bounded presentation decoder.
Codex's targeted diagnosis (35) passed with one actual MCP read. Its five-case pass (36–40) passed four
cases. Review 40 had correct content but contained an analysis `FINDINGS` section before the unique
final verdict and final findings; the initial decoder rejected it as ambiguous. The decoder now permits
analysis headings before the one final verdict, still rejects conflicting verdicts or repeated findings
blocks after that verdict, and preserves only the explicit final block. Captured streams were replayed
offline to verify this change; review was also rerun against Qwen (41) and passed.

| Evidence | Result |
| --- | --- |
| Claude native-schema five-case pass | 5/5; diagnosis MCP read observed |
| Codex text-adapter five-case pass | 4/5; diagnosis MCP read observed |
| Codex review after footer correction | 1/1 additional live pass |

This is not two clean 5/5 passes on one frozen revision. Fixtures, prompts and content acceptance are
unchanged, but the answer transport/rendering changed and is recorded in each report. The latest
per-case outcomes include a successful result for every fixture under both harnesses; the original
failed review remains failed in its original report. No additional model requests were made by offline
replay, and no failed attempts were refunded. The CLI's supported ceiling is now 50 (default still 5)
so explicitly authorized follow-ups can append receipts; the actual chosen ceiling for this stage was 41.

Both pinned CLIs were also checked against scripted APIs with native schema/MCP traffic. Offline tests
cover the typed schemas, terminal-field validation, wrong semantic choices, ambiguous text envelopes,
conflicting markers and newline-marker injection. Final live results establish this synthetic capability
with adapter formatting, not raw-text compliance, native resume, a network fence, stable repeat-run
quality or proven savings. Tool errors and metadata diagnostics remain in the reports.

The temporary inference server and workers were removed; the original Qwen service remains stopped by
request, leaving about 113 GiB available. Native session/restart behavior, repeated quality measurements,
endpoint network coverage and accounting still need resolution before production selection.

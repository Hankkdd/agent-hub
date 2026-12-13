# Local Claude Code inference

The experimental `local` provider runs the SDK-pinned Claude Code CLI against an operator-managed
Anthropic Messages endpoint, including the Qwen service evaluated by the isolated prototype. It is
available for text chat, planning, implementation, authorship and review. Local Codex is deferred.
The inference service supplies the model; Claude Code supplies the coding harness.

## Enablement

Requirements: the existing Linux/Docker toolchain, a non-root server user, and a container-reachable
inference service that supports `/v1/messages`, tool calls and Claude Code's native structured-output
workflow. A Chat Completions-only endpoint is insufficient. Configure the model-specific reasoning/tool
parsers on the inference server before enabling this provider. Claude Code's support for non-Claude
models is experimental; verify the exact model and server combination rather than assuming API shape
alone establishes compatibility.

Put these values in the server's private environment configuration, for example a mode-0600 file under
`data/` loaded by the service manager. Replace placeholders before use. Creating a file alone does not
load it into the server environment.

```dotenv
AGENT_HUB_LOCAL_ENABLED=1
AGENT_HUB_LOCAL_BASE_URL=http://host.docker.internal:<inference-port>/v1
AGENT_HUB_LOCAL_MODEL=<served-model-id>
AGENT_HUB_LOCAL_CONCURRENCY=1
AGENT_HUB_LOCAL_CONTEXT=32768
AGENT_HUB_LOCAL_OUTPUT=4096
AGENT_HUB_LOCAL_TIMEOUT_MS=600000
```

Set `AGENT_HUB_LOCAL_API_KEY` in the same private server environment when the local service requires a
bearer credential. The provider never imports a subscription login. A fixed non-subscription placeholder credential
is used for unauthenticated local endpoints to prevent login discovery; it is not a secret or an account.
No cloud model fallback is configured.

`AGENT_HUB_LOCAL_BASE_URL` accepts the service root or a base ending in `/v1`, including a gateway prefix;
the runner normalizes it to the root Claude Code expects. Do not give a full `/v1/messages` operation
URL. Loopback inside a container refers to the container itself. For a host service, use the provided
`host.docker.internal` mapping and a server binding reachable through the Docker bridge. Tailnet/LAN
endpoints also need to be reachable from that bridge. Hub does not start an inference server, load
weights, change firewall rules, or rebind an existing service.

`AGENT_HUB_LOCAL_MODEL` names the default served ID. Optional `AGENT_HUB_LOCAL_MODELS` is a comma-separated
allowlist of up to 32 IDs; the default must belong to it. If only the allowlist is supplied, its first ID
is the default. The UI uses this explicit catalogue without a model-inference or login probe. Requested
IDs outside the catalogue fail before a native query. Model effort and images are unsupported in this
first version; the UI disables their controls and the server rejects local image requests.

Restart the server with that environment, then select **Local · Claude Code** in the task or reviewer
picker. With enablement absent, no local model/quota entry is advertised. Existing default agents stay
unchanged. A repository can explicitly choose `local` for its author or reviewer in `data/repos.json`;
local model IDs may include repository-style slashes. Planner `start_task` and `configure_reviewer`
overrides also accept the configured local provider. Rooms, video and cross-provider handoff are
outside this version; same-provider native session resume is supported.

## Sessions, permissions and cancellation

Local state is stored under `data/local-claude/<endpoint-hash>/home`; private per-turn launch files use
the adjacent `turns` directory. Paths are validated against their expected root, including symlink
rejection and private ownership/permissions. A symlinked operator data directory is canonicalized once
before deriving those roots. Cloud Claude/Codex homes and credentials are never copied into local
storage. Keep the data directory across server restarts to preserve native conversations. Changing the
endpoint gives a different home; old task IDs are not silently replayed against a new service.

Hub persists each session's native thread ID in its existing task/session events. A subsequent turn
uses that exact ID, and each query checks the selected model and returned session identity. Startup
removes only containers labeled for this data directory, then Hub performs its normal interrupted-task
recovery. Restart marks unfinished tasks interrupted; it never automatically replays their actions.
Abandoned launch files are removed from the current endpoint's turns directory, without deleting
conversation history. Old endpoint profiles remain private operator data.

Each native execution runs as the server user's UID in a fresh container with a read-only image,
dropped capabilities, no privilege escalation, bounded CPU/RAM/PIDs and a private tmpfs. The selected
workspace is writable for authors and read-only for planners/reviewers. Git metadata is read-only in
both modes, so the Hub remains the committer. Configured reference directories are mounted read-only.
If a mounted repository/reference contains Hub's data directory, that subtree is masked with an empty
read-only tmpfs; the local session home and launch file remain separately scoped mounts. The data
directory itself cannot be selected as a workspace/reference.

Read-only turns expose Read/Glob/Grep rather than Bash/Edit/Write. Operator-defined diagnostics remain
available through the current turn's MCP grant. `toolsDisabled` removes all filesystem/shell/MCP tools,
inherited settings and references; its workspace mount is read-only. Native `StructuredOutput` is an
internal output mechanism, not an external action. Plugins/hooks, web tools and native subagent tools
are disabled; Hub planning tools remain governed by their existing user-approval gates.

The process-local execution cap defaults to one, accepts 1–4, and applies across all local tasks and
auxiliary calls. Hub's global task limit still applies. Queued turns can be cancelled. Once a local slot
is acquired, the execution timeout applies, including image preparation. Image builds use the existing
shared image mechanism and can finish before an abort is observed. Native queries and their containers
are terminated on cancellation/timeout; completion waits for independent container cleanup. A cleanup
failure quarantines this adapter until server restart, preventing another local model execution from
overlapping an uncertain leftover. Check Docker before restarting after a cleanup failure.

## Output and accounting

Local reviewers use a native schema containing summary, legal verdicts and severity/location/message
findings. The host validates the typed object and emits the existing `VERDICT: approve|changes` and
`FINDINGS:` protocol, rejecting missing output, marker injection and a changes verdict without findings.
No fixture-specific correct answer is injected. Ordinary chat is streamed; an explicit chat
`outputSchema` uses the same interface as cloud Claude/Codex. Internal output-tool events are hidden,
while real tool calls remain paired and visible.

`AGENT_HUB_LOCAL_CONTEXT` sets the context window assumed by the native CLI; configure the inference
server to enforce the same limit. This is not host-side token counting. `AGENT_HUB_LOCAL_OUTPUT` sets
the native output-token cap and must be smaller than context. The default 32K/4K values match the
prototype's serving profile. Timeouts and concurrency limits bound executions, not a proven token bill.

Local quota is `unavailable` with no windows; it is omitted from subscription quota bars and does not
use failure backoff retries. Numeric producer observations are retained under
`local.claude.result.modelUsage`, with unknown scope/cache/reasoning semantics and unknown cost.
The invocation pipeline therefore leaves additive totals and savings unknown instead of treating local
inference as zero-cost cloud usage. Usage details still expose the recorded source observations.

For local-authored implementation/review tasks, automatic and regenerated diff explanations also use
the local adapter and the author's selected model. They use native structured output with filesystem,
shell and MCP tools disabled. This takes precedence over the cloud `AGENT_HUB_EXPLAIN_AGENT` setting:
an explanation failure remains a visible auxiliary error and never falls back to Claude/Codex/Gemini.
The explicitly selected cloud reviewer still runs normally. Cloud-authored tasks retain their existing
explanation routing and quota fallback. This removes subscription-consuming explanation invocations;
it does not establish a numeric percentage of subscription quota saved.

Only the local endpoint configuration and current MCP grant enter private launch files. Docker argv
contains neither key nor MCP token. Literal/JSON-escaped credentials are redacted from errors, tool
text and streaming text, including credentials split across stream chunks. The Docker bridge remains
an outbound network gap shared with existing agent runtimes; this feature does not establish an
outbound allowlist. Use a trusted private inference endpoint and the existing host/network guidance.

## Validation evidence

Normal automated tests use fake adapters, scripted SDK streams/subprocesses, temporary Git repositories
and SQLite; they make no real-model or Docker-daemon requests. They cover opt-in availability, session
resume, streamed events, native reviewer output, quota/usage semantics, cancellation, queue handoff,
timeout, scoped cleanup, local author/cloud reviewer iteration, model validation and UI selection.

A manual check on the SDK-pinned Claude Code 2.1.296 binary and the cached agent image additionally
used actual Docker containers and a scripted Messages API, without inference. Seven synthetic API
requests verified: an observed synthetic Hub MCP read, native conversation persistence across adapter
recreation with earlier context present in the next request, a tool-disabled resumed turn, actual
read-only file reading followed by native structured review, writable/readonly workspace behavior,
Git commit refusal, Hub data masking and cancellation with no owned container left behind. This proves
that runtime/transport combination, not general Qwen quality or a new live-model benchmark. The earlier
Qwen fixture experiment remains separate evidence; real multi-round Qwen/Hub quality still needs an
operator-authorized run before broad use. No service is deployed or inference container started by this
change.

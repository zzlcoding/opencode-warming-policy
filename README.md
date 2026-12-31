English | [简体中文](README.zh-CN.md)

# warming-policy

A custom warming strategy plugin for [OpenCode](https://opencode.ai) v2: it keeps prompt caches warm for long-idle sessions and uses idle cycles to generate pre-compaction summaries when context is large, reducing the cost of returning to a cold-cache session.

The plugin is not tied to any specific provider or model. It can be used with any model that supports prompt caching and the OpenCode v2 plugin API; use the `models` option to specify the `provider/model` entries to manage.

## Why this plugin exists

OpenCode's built-in warming solves the basic problem of cache expiry during idle time, but long-running, large-context sessions still have some gaps:

1. **Retry delay after failure is too long**
   - Built-in warming waits a full `interval` before retrying a failed request.
   - If the first warming fails, the next request may be two `interval`s later, by which time the cache has likely expired.
   - This plugin retries after `interval * retryRatio` (half an interval by default) and stops warming for the current idle period after consecutive failures reach the threshold.

2. **Cache-miss detection does not fit every cache accounting scheme**
   - Built-in warming uses `cache.read < cache.write` to detect a miss.
   - Some automatic prefix-caching providers only report `cache.read` and leave `cache.write` near zero, so this check is unreliable.
   - This plugin computes the hit ratio from session token deltas before and after a warming request: `cache.read / (input + cache.read + cache.write)`. It stops after consecutive misses reach the threshold and skips miss detection when the provider does not report usage.

3. **Built-in warming does not prepare a pre-compaction summary**
   - For a large-context session, sending a tiny keep-alive request preserves the cache but does not prepare for the next formal compaction.
   - Starting at a configured cycle (cycle 2 by default) and when context reaches a configured threshold (100k tokens by default), this plugin uses one real `session.generate` request to create a structured pre-compaction summary and persist it. No regular warming is sent in that cycle; regular warming resumes in the next cycle.
   - The summary request itself also reuses and refreshes the session's prompt cache.

4. **Returning after a long idle period pays for the full cold context again**
   - After the warming window (`duration`, e.g. 2 hours), regular warming stops and the cache is usually gone.
   - If a valid pre-compaction summary exists, the plugin requests a formal compaction before handling the next user message. The `compaction` hook injects the stored summary and skips the summary model call, after which the user message is processed.
   - Returning therefore only pays for the smaller compacted context instead of writing the entire old context into a cold cache.

5. **Explicit stop conditions avoid wasting tokens**
   - Manual or automatic formal compaction stops warming for the current idle period; the next normal message starts a new cycle.
   - Consecutive failures, consecutive cache misses, and window expiry all stop warming for the current idle period.
   - Pre-compaction summaries and timing metadata are persisted through `ctx.storage`, so they remain available after a restart.

6. **Protection against duplicate built-in requests**
   - Even if built-in warming or built-in `compaction.background` is accidentally enabled again in config, the plugin intercepts duplicate built-in requests at runtime to avoid double charges.
   - The plugin prefers a deterministic message-ID comparison against the active context tail to distinguish formal compaction from background precompute, instead of relying only on event timing.

## Purpose

Suitable for:

- Long-running OpenCode v2 sessions with large contexts (hundreds of thousands of tokens)
- Providers that bill for prompt caches (automatic prefix caching or explicit caching)
- Sessions that are frequently idle (waiting for subagents, thinking, stepping away)
- Keeping caches warm while preparing a compaction summary ahead of time to reduce return cost
- Fine-grained control over warming interval, duration, retries, cache-miss handling, and pre-compaction thresholds

Not suitable for:

- OpenCode v1 (different plugin API)
- Short sessions or low token-cost workloads
- Providers that do not cache prompts or do not report cache usage (warming only adds cost with no measurable benefit)
- Users unwilling to pay for any extra model requests (warming and pre-compaction are real billed requests)

## Differences from built-in warming

| Capability | Built-in warming | warming-policy |
| --- | --- | --- |
| Periodic keep-alive | Yes | Yes |
| Reset timer on normal messages | Yes | Yes |
| Short retry after failure | Waits a full interval | Retries after `interval * retryRatio`; stops after consecutive failures |
| Cache hit detection | `read < write` | `cache.read / totalPrompt` ratio; stops after consecutive misses |
| Pre-compaction after token threshold | No | Generates and persists a summary starting at a configured cycle |
| Formal compaction before returning after long idle | No | Reuses the pre-compaction summary before handling messages |
| Stop current warming on manual compaction | Depends on built-in compaction implementation | Stops current idle-period warming when formal compaction starts |
| Runtime interception of duplicate built-in requests | No | Intercepts built-in warming / background compaction |
| Granular configuration | Limited | interval/duration/retry/miss/precompact and more |

## Behavior overview

- Sends keep-alive warming at `interval` to recently active top-level sessions whose model matches `models`; normal model requests reset the timer.
- Retries failed warming after `interval * retryRatio`; stops warming for the current idle period after `maxFailures` consecutive failures.
- Aborts warming and pre-compaction requests after `requestTimeout` via the `AbortSignal` supported by `session.generate`, so network recovery does not resume the old request or retry chain. Normal activity, compaction, archive, deletion, and plugin unload also abort in-flight requests without counting them as failures; the next warming is scheduled from request completion time instead of catching up immediately.
- Computes `cache.read / (input + cache.read + cache.write)` from session token deltas; stops warming for the current idle period after `maxMisses` consecutive cache misses.
- When context tokens reach `precompactThresholdTokens` and there is no valid pre-compaction summary, starting at cycle `precompactStartCycle` (default 2), generates a structured summary with `session.generate` and persists it, skips regular warming in that cycle, and resumes warming in the next cycle. Cycle 1 only sends regular warming. Failure retries do not advance the cycle count.
- Stops warming for the current idle period when manual or automatic formal compaction actually starts. Formal compaction can reuse the valid pre-compaction summary through the `compaction` hook and skip the summary model call.
- After `duration`, when a conversation resumes and a valid pre-compaction summary exists, requests formal compaction in the `prompt` hook before handling the user message.
- Persists the summary, `lastNormalAt`, and `windowEndsAt` through `ctx.storage`; timers do not resume after a restart and start again on the next normal request.
- Intercepts built-in warming keep-alive generate requests and built-in background compaction summary requests for matching models, so accidentally re-enabled built-in features do not send duplicate requests.
- Only handles top-level sessions matching `models`. Child/subagent sessions are ignored before any state is created (no timer, persistence, or requests). When `session.archived` is received, current warming stops immediately; unarchiving does not auto-resume, and the next normal message starts a new cycle. Deleted sessions are cleaned up.

## Compatibility

- Targets the OpenCode v2 plugin API
- Tested with OpenCode `v2.7.0`
- The test script requires Node.js with TypeScript stripping support (Node 24 with `--experimental-strip-types`)
- The plugin relies on some OpenCode plugin hook/event/compaction behavior; after major OpenCode upgrades, review logs and run tests again

## Installation

Clone the repository into your OpenCode plugin directory, for example:

```bash
git clone <your-repo-url> ~/.config/opencode/warming-policy
```

Register the plugin in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode/warming-policy",
      "options": {
        "enabled": true,
        "models": ["your-provider/your-model"],
        "interval": "20 minutes",
        "duration": "2 hours",
        "requestTimeout": "2 minutes",
        "prompt": "Do not perform any work. Use no tools. Reply with exactly: OK",
        "retryRatio": 0.5,
        "maxFailures": 2,
        "cacheHitRatio": 0.5,
        "maxMisses": 2,
        "precompactEnabled": true,
        "precompactStartCycle": 2,
        "precompactThresholdTokens": 100000,
        "precompactMaxOutputTokens": 0,
        "reuseSummaryOnManualCompact": true,
        "compactOnReturnAfterDuration": true,
        "persistSummary": true,
        "blockBuiltinWarming": true,
        "blockBuiltinBackgroundCompaction": true,
        "builtinWarmingPrompts": [],
        "logFile": "/path/to/warming-policy.log"
      }
    }
  ]
}
```

Replace `package`, `models`, and `logFile` with actual values. `models` accepts `provider/model` patterns and `*` wildcards; if no models are configured, the plugin does not manage any session.

It is recommended to disable built-in warming and built-in background compaction as well:

```jsonc
{
  "compaction": {
    "auto": true,
    "background": false
  },
  "providers": {
    "your-provider": {
      "models": {
        "your-model": {
          "settings": { "cache": { "warming": false } }
        }
      }
    }
  }
}
```

## Configuration

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Master switch |
| `models` | `[]` | `provider/model` patterns to manage, `*` supported; must be configured or no models are handled |
| `interval` | `"20 minutes"` | Warming interval; supports `ms/s/m/h/d` units and full words |
| `duration` | `"2 hours"` | Warming window; must be greater than `interval` |
| `requestTimeout` | `"2 minutes"` | Timeout for warming and pre-compaction requests; on timeout the request is aborted and counted as a failure |
| `prompt` | Built-in keep-alive prompt | Transient prompt for regular warming |
| `retryRatio` | `0.5` | Retry delay = `interval * retryRatio` |
| `maxFailures` | `2` | Consecutive failure threshold |
| `cacheHitRatio` | `0.5` | Minimum cache-read ratio considered a hit |
| `maxMisses` | `2` | Consecutive miss threshold |
| `precompactEnabled` | `true` | Enable pre-compaction |
| `precompactStartCycle` | `2` | Cycle from which pre-compaction is allowed; cycle 1 only sends regular warming; retries do not advance the cycle count |
| `precompactThresholdTokens` | `100000` | Current-context token threshold for pre-compaction |
| `precompactMaxOutputTokens` | `0` | Max output tokens for the pre-compaction summary; `0` uses OpenCode's calculated output limit, a positive value overrides it |
| `precompactPrompt` | Built-in summary template | Override the pre-compaction prompt |
| `reuseSummaryOnManualCompact` | `true` | Reuse a valid pre-compaction summary on manual compaction |
| `compactOnReturnAfterDuration` | `true` | Request formal compaction before resuming after `duration` |
| `persistSummary` | `true` | Persist pre-compaction summary and timing metadata |
| `blockBuiltinWarming` | `true` | Runtime interception of built-in warming for target models |
| `blockBuiltinBackgroundCompaction` | `true` | Runtime interception of built-in background compaction for target models |
| `builtinWarmingPrompts` | `[]` | Additional keep-alive prompts to intercept |
| `logFile` | none | Plugin log file path |

## Logging

Logs are written to `logFile` and include warming send/success/failure events, cache hit ratios, pre-compaction events, formal compaction summary injection, stop reasons, and intercepted built-in requests. Timestamps use local time with a timezone offset (for example `2026-12-31T13:32:51.000+08:00`).

## Testing

The tests are split into a shared mock harness and grouped case modules:

```text
tests/warming-policy.test.mjs          # runner
tests/helpers/harness.mjs              # mock OpenCode context and assertions
tests/cases/basic-warming.test.mjs
tests/cases/retry-cache.test.mjs
tests/cases/precompact-compaction.test.mjs
tests/cases/session-lifecycle.test.mjs
tests/cases/request-cancellation.test.mjs
```

Run it from the plugin directory with Node.js (requires TypeScript stripping support; Node 24 is used here):

```bash
cd ~/.config/opencode/warming-policy
node --experimental-strip-types tests/warming-policy.test.mjs
```

Or run it by absolute path:

```bash
node --experimental-strip-types ~/.config/opencode/warming-policy/tests/warming-policy.test.mjs
```

The tests use a mock OpenCode plugin context and do not call real models or modify real sessions. They cover:

- Regular warming and reset on normal activity
- Retry after `interval * retryRatio` and stopping after consecutive failures
- Cache hit ratio detection and stopping after consecutive misses
- Cycle 1 regular warming, cycle 2 pre-compaction, and regular warming on later cycles
- Failed pre-compaction retries do not advance the cycle count
- `precompactMaxOutputTokens = 0` leaves the host output limit untouched
- Persistence of the pre-compaction summary
- Manual compaction reuses the summary even when the raw history tail is a running compaction message, and stops current warming
- Resuming after `duration` triggers formal compaction
- Request timeouts abort the signal passed to `session.generate` and stop after consecutive aborted attempts
- Normal activity, compaction start, and archive abort in-flight requests without counting failures
- Slow request completion reschedules from completion time instead of sending an immediate catch-up warming
- A stale timer after an event-loop stall reschedules instead of sending immediately
- Initial instructions baseline does not clear the summary; later updates do
- Interception and deterministic classification of built-in warming / background compaction
- Child sessions ignored without creating state, timers, or persisted records
- Archived event stops current warming; next normal activity resumes

The test log is written to `warming-policy-test.log` in the system temp directory and is removed before each run.

## License

This project is licensed under the **MIT + NO CLAUDE License (MITNC-1.0)**. See [LICENSE](LICENSE) for the full text.

MITNC-1.0 is a source-available license, not an OSI-approved open source license. It provides MIT-style permissions while excluding Anthropic, PBC, its affiliates, related personnel, and automated systems such as Claude.

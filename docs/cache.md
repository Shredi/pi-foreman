# Idle prompt cache

> Covers the per-provider prompt-cache policy (`providers.<p>.cache`): TTL, the keep-alive that stops an idle
> session resuming cold, the activity rule and cost rule that bound it, the presence gate, and the final warm
> compaction.

On providers with a cache TTL (`claude-bridge`: 3600 s for the foreman, 300 s for subagents, derived; keep-alive on by default; any provider outside the built-in table (`claude-bridge`, `github-copilot`) needs `keepalive.enabled: true` too) an idle
session otherwise pays for a cold prompt on resume. Layer rules are below; the idle model downshift is in [ladder](ladder.md#idle-rung-foreman-downshift).

## Config

Built-in values exist for `claude-bridge` (`ttlSeconds` 300; the TTL is derived from `bridge.promptCacheTtl` first, see below) and `github-copilot` (`ttlSeconds` null, plus built-in per-model rows that give Claude and GPT ids their TTL; see [github-copilot](#github-copilot)). A key set in the config wins over the built-in value. `config/foreman.defaults.json` stays `providers: {}`; the built-in table lives in code. Keep-alive is on by default for `claude-bridge` through these built-in provider defaults; the claude-bridge presets set `keepalive.enabled: true` and a foreman idle model ([presets](presets.md#claude-bridge-cache-values)). For `github-copilot` it is on for Claude (`claude-*`) and GPT (`gpt-*`) model ids, which have a built-in TTL row, and off for any other model (no TTL). It is silent for providers without any cache entry. A user on a legacy per-request plan switches the keep-alive off with `keepalive.enabled: false`. On a subscription the cost figures are list-price equivalents that count against the plan's usage.

`keepalive.enabled` is the only switch. It is on by default for the built-in providers (`claude-bridge`, `github-copilot`) when the TTL is known and below 3600 s (or derived on the bridge); any other provider stays off until it has a TTL and you set `keepalive.enabled: true`. A custom provider that used `billing: "token"` to get the keep-alive now needs `keepalive.enabled: true`. pi-foreman sends every idle warm itself, for every TTL above 10 s; Pi's own cache warmer is never used (it is always told `stop`), so Pi's `cacheWarming` setting is not read.

| key | default | meaning |
|---|---|---|
| `bridge.promptCacheTtl.main`, `.subagent` | `1h`, `5m` | Claude Code's prompt-cache TTL on the `claude-bridge` provider for the foreman and session foremen (`main`) and for subagents (`subagent`): `1h`, `5m` or `inherit` (leave `CLAUDE_CODE_PROMPT_CACHE_TTL` alone; the policy assumes 300 s). Invalid values fall back to the default with a warning. User and overlay config only; a project or session value is ignored with a warning. |
| `providers.<p>.cache.ttlSeconds` | derived for `claude-bridge` (3600 foreman, 300 subagent), else null | Prompt-cache time to live in seconds (integer >= 1); null = unknown, the policy stays off. An explicit value wins over the derived bridge TTL. A TTL of 10 s or less is never warmed. |
| `providers.<p>.cache.byModel` | none | Rows `{match, ttlSeconds?, note?}` layered over `ttlSeconds`: the first row whose `match` (glob with `*`/`?`, else a substring of the model id) fits the active model wins, ahead of `ttlSeconds` and the derived bridge TTL. User and overlay config only. |
| `providers.<p>.cache.keepalive.enabled` | built-in provider: true iff the TTL is known and < 3600, or derived from `bridge.promptCacheTtl`; any other provider: false | The only switch of the keep-alive. |
| `providers.<p>.cache.keepalive.budgetShare` | 0.5 | The half tier: the warms of an idle may cost at most this share (0..1) of one cold re-cache of the prompt. The quarter tier is half of it. |
| `providers.<p>.cache.keepalive.compactMinTokens` | 100000 | Smallest context (tokens) at which the final warm compaction runs; 0 = no minimum. |
| `providers.<p>.cache.warmCompact` | true | Compact once on the last warm. |
| `presence.enabled` | true | Probe the idle input time for the presence gate. |
| `presence.awayAfterMinutes` | 11 | Minutes without keyboard or mouse input after which the owner counts as away (1..1440). |
| `presence.command` | unset | A command that prints the seconds since the last input, replacing the platform probe. User or overlay config only. |

**Deprecated keys.** `keepalive.beyondPiCap`, `keepalive.windowMinutes`, `keepalive.selfWarmWindowMinutes`, `keepalive.awayTicks`, `keepalive.whileWaiting` and `keepalive.intervalSeconds` are accepted and ignored: nothing reads them. So are `providers.<p>.cache.billing` and `billing` on a `byModel` row; `keepalive.enabled: false` is the switch (a provider that is not built in and has a TTL sets `keepalive.enabled: true` to turn the keep-alive on). `foreman doctor` warns once per key set; delete them from your `foreman.json`. The warm window has no fixed length any more (the activity and cost rules end the warming), the interval is fixed (see Keep-alive), and `awayTicks` is replaced by the quarter tier.

### TTL by family

The warm tick and the on/off default follow the TTL of the matched row, so a family with a longer TTL warms less often.

| family | TTL | keep-alive |
|---|---|---|
| Anthropic direct | none built in (`no_entry`; 300 s is the provider's own TTL) | off until you set `cache.ttlSeconds` and `cache.keepalive.enabled: true` |
| Claude through `claude-bridge`, foreman and session foremen | derived from `bridge.promptCacheTtl.main`: 3600 s (`1h`, default), 300 s (`5m`, `inherit`, or `FORCE_PROMPT_CACHING_5M`) | pi-foreman's warm, one per 3240 s (3600 s TTL) or 270 s (300 s TTL) |
| Claude through `claude-bridge`, subagents | derived from `bridge.promptCacheTtl.subagent`: 300 s (`5m`, default) | pi-foreman's warm (a child session warms its own cache the same way) |
| `github-copilot`, Claude-type model (`claude-*`) | 300 s (built-in row; owner measurement 2026-11 on Claude Opus, not published by GitHub) | pi-foreman's warm, one per 270 s |
| `github-copilot`, OpenAI-type model (`gpt-*`, `o1*`, `o3*`, `o4*`) | 1800 s (built-in row; owner measurement 2026-11 on GPT-6.1 Sol, not published by GitHub; other ids such as `gpt-6.1-terra` are assumed 1800 s by the `gpt-*` glob) | pi-foreman's warm, one per 1620 s |
| `github-copilot`, any other model (gemini, grok, kimi, mai) | unknown (null), the policy stays off (`ttl_unknown`); add a `byModel` row to set one | off until a TTL is set |

The built-in `github-copilot` rows are an order of precedence of their own: a matching `byModel` row, then an explicit `cache.ttlSeconds`, then the built-in row, then the provider's null.

### Children through the bridge

The bridge calls the Claude Agent SDK and sets no TTL itself; Claude Code reads `CLAUDE_CODE_PROMPT_CACHE_TTL` from the environment of the Pi process (the bridge spawns it with a copy of that environment at query time). pi-foreman sets it on the `claude-bridge` provider, at session start and on a model switch, before the first bridge query:

- `main` (the foreman and session foremen): `1h` by default. The bar, keep-alive, final compaction and the retro cache line use the same 3600 s.
- `subagent` (children, `PI_SUBAGENT_CHILD=1`): `5m` by default, so a child overrides a `1h` it inherited from the parent. Short-lived children gain nothing from the 1-hour cache and its higher write price.
- `inherit`: the variable is left alone, and the policy assumes 300 s. A subagent that inherits the parent's `1h` then runs on 1 h while the policy and bar assume 300 s.

Switching away from `claude-bridge` restores the earlier value (or removes the variable); other providers are never touched. The variable is process-wide, so a `claude` started from a shell tool inherits it too.

A child on `claude-bridge` sends no keep-alive warms by default; see [Keep-alive for children](#keep-alive-for-children).

Claude Code honours the variable from roughly v2.1.242 (the exact minimum is unconfirmed); older versions ignore it harmlessly and keep their own TTL, so the policy then assumes a TTL the cache does not have.

**Cost.** The 1-hour cache costs more per cache write than the 5-minute one. On a subscription within plan usage that is covered; on extra-usage credits or an API key set `bridge.promptCacheTtl.main` to `5m` (or `inherit`). Without the preset a bridge foreman now gets a derived 3600 s and, since the keep-alive defaults to on for a derived bridge TTL, warms; set `providers.claude-bridge.cache.keepalive.enabled: false` to stop that.

`FORCE_PROMPT_CACHING_5M` in the environment makes Claude Code cache 5 minutes whatever the setting; the policy then assumes 300 s. `DISABLE_PROMPT_CACHING*` turns caching off. `foreman doctor` prints the effective TTL per kind and warns on both.

#### Migration from the old preset

Earlier versions of the `claude-bridge` presets wrote `providers.claude-bridge.cache.ttlSeconds: 300` and a `claude-*` `byModel` row of 3600 s. Applying a preset again does not remove them from your user config, and an explicit value wins over the derived TTL. Delete both from your user `foreman.json`; `foreman doctor` warns while they are there. A row or `ttlSeconds` you set on purpose is respected silently. The same goes for `keepalive.awayTicks: 2`, which the old presets wrote and which is now ignored.

#### github-copilot

Since 2026-06-01 GitHub bills Copilot per token (see [models and pricing](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing)). The keep-alive is on by default for Copilot Claude and GPT models because they have a built-in TTL row, children included; the billing does not decide it.

- **Switch the keep-alive off.** `{"providers": {"github-copilot": {"cache": {"keepalive": {"enabled": false}}}}}`; for children only, `keepalive.children: false`.
- **Prices.** The warm budget uses Pi's model registry (`@earendil-works/pi-ai`, github-copilot): `config/prices.json` has no Copilot rows. The registry's Copilot rates match GitHub's models-and-pricing page (cache write 1.25 x input, cache read discounted).
- **TTLs are measurements.** GitHub does not publish the Copilot prompt-cache TTLs; the 300 s (Claude Opus) and 1800 s (GPT-6.1 Sol) rows are owner measurements from 2026-11. A warm that misses ends warming for that idle stretch only; set a `byModel` row if your model's TTL differs.

**Worked example** (100k-token prompt; `WarmBudget.check` in `warmbudget.ts`: a warm goes out while `spent + next <= share x cold`, `cold` = P x max(cacheWrite, input), `next` = P x cacheRead + 1 output token; tick = min(0.9 x TTL, TTL - 10 s)). Registry rates in USD per MTok, input / cacheRead / cacheWrite:

| model | rates | cold re-cache | one warm | tick | half tier (share 0.5) | quarter tier (share 0.25) |
|---|---|---|---|---|---|---|
| `claude-opus-5.5` | 4 / 0.2 / 5 | $0.50 | $0.020 | 270 s | cap $0.25: 12 warms, last at 54 min, cache warm to about 59 min | cap $0.125: 6 warms, last at 27 min, warm to about 32 min |
| `gpt-6.1-sol` | 2 / 0.1 / 2.5 | $0.25 | $0.010 | 1620 s | cap $0.125: 12 warms, last at 5.4 h, warm to about 5.9 h | cap $0.0625: 6 warms, last at 2.7 h, warm to about 3.2 h |

The half tier holds while a subagent, a background task or a wait runs (or the owner is present with a turn, question, dialog or command open); the quarter tier is plain idle. The counts do not depend on the prompt size (cold and warm both scale with it); a measured warm that costs more than the estimate lowers them. `keepalive.budgetShare` (user or overlay config, 0 to 1, default 0.5) raises the limit: at 1 the half tier allows 24 warms (about 108 min on Opus, 10.8 h on Sol) and the quarter tier 12. A project or session may only lower it.

A `byModel` row sets the TTL of the live policy only. It does not apply to the retro cost report: retro passes no model, so only the provider-level cache values (built-in entry and `cache.ttlSeconds`) count there, never a `byModel` row. For `claude-bridge` retro derives the TTL of the foreman kind from `bridge.promptCacheTtl` and the retro process's own environment (`FORCE_PROMPT_CACHING_5M`), not the foreman's.

### Keep-alive for children

A child session (`PI_SUBAGENT_CHILD=1`) warms its own cache by the rules of its provider:

- **Other providers with the keep-alive on** (for example `github-copilot`): children warm by default. `providers.<p>.cache.keepalive.children: false` stops it (`keepalive skipped child_off`, traced once per session).
- **`claude-bridge`**: off by default (`keepalive skipped bridge_child_off`, traced once per session). A bridge warm replays through `streamSimple` and often does not match the real request's cache key, so it pays a cold write and keeps nothing warm. Opt in with `providers.claude-bridge.cache.keepalive.children: true`.
- **Layers.** `true` is accepted from user or overlay config only; a project or session may only set `false`.
- **Miss contingency.** The miss contingency under [Keep-alive](#keep-alive) still applies: warming ends for the idle stretch after the first warm that does not hit, and the next real request starts warming again.

For Copilot see also [github-copilot](#github-copilot).

## Layers

The user and overlay layers may set every cache key. The project and session layers can only tighten: `keepalive.enabled` accepts only `false`; `keepalive.budgetShare` only a lower value (at most 0.5); `keepalive.children` accepts only `false`; `keepalive.compactMinTokens` only a higher value (at least 100000 without an earlier value); `presence.enabled` accepts only `true` (more gating is the tightening direction), `presence.awayAfterMinutes` only a lower value (at most 11). `presence.command` (it runs a program), `ttlSeconds` and `warmCompact` are ignored there. The deprecated keepalive keys keep their old layer rule and do nothing; `billing` (provider level or a `byModel` row) is accepted in any layer and ignored there too. An ignored or loosening value is dropped with a warning, and a `cache` or `keepalive` value that is not an object is dropped with an "expected an object" warning.

## Keep-alive

pi-foreman sends every idle warm itself (`extensions/core-adapter/selfwarm.ts`); Pi's own warmer is told `stop` through its `cache_warming_decision` hook, which answers first and reads nothing. A warm replays the messages of the last real request (the `context_with_system` capture) through `ctx.modelRegistry.streamSimple` as the context a real turn hands the provider: the captured messages converted by Pi's `convertToLlm`, the leading system message with its sections kept in the messages (no separate system prompt, no tools field, so the provider derives the system text itself), with the declarations of the tools the foreman hides (deferred tools) projected out of the system messages the way Pi's projection does. When another extension forced the prompt (a `before_agent_start` handler that returns `systemPrompt`, as a memory extension does), Pi sends one head message with that text after the `context_with_system` handlers have run; the capture carries the same projection (the forced text is read from `ctx.getSystemPrompt()`, which renders it verbatim), so the system text of the warm equals the real turn's and the bridge's prompt-capture lookup accepts it. The call carries the session id, the reasoning level and the cache retention and `maxTokens: 1`. Not made equal to a real turn: the Pi `identity` and `transformHeaders` options, the source of the cache retention (the replay reads `PI_CACHE_RETENTION`), tool declarations hidden by other extensions, Pi's block-images filter (a real turn converts with `convertToLlmWithBlockImages`, the replay with plain `convertToLlm`, so the requests differ when images are blocked and the context holds images) and the `before_provider_request` payload hook (an extension that rewrites the payload there changes the real request but not the warm). Each of these is a known cause of a missed warm.

- **Switch.** `keepalive.enabled` on, a TTL above 10 s and a model that can be replayed. A model that Pi itself would not replay (budget-thinking `anthropic-messages` without adaptive thinking) is skipped with `keepalive skipped not_replayable`.
- **Tick.** A warm goes out `min(0.9 x TTL, TTL - 10 s)` after the last cache touch (a real request end or a completed warm): 10 s at a 20 s TTL, 270 s at 300 s, 3240 s at 3600 s. There is no fixed window: a stretch opens at each real request end and ends by the rules below. An errored or aborted request keeps the last touch, the budget and the captured request, so a still-warm cache keeps warming.
- **Never while** a real request is in flight (the warm in flight is aborted when a request starts) or a message is queued. A queued message holds the warm back only while no tool call of the turn runs: a steer typed during a running tool call cannot be delivered until the call ends, so the warms of a long call (an owner script, a build) go out as usual. A pending claude-bridge config approval ends the stretch (`claude_cfg_pending`) before the replay would start Claude Code on unapproved config. Children warm their own cache the same way, without presence.
- **Miss contingency.** Every completed warm must read the cache: when its `cacheRead` is 0 or its `cacheWrite` is at least its `cacheRead` the warm did not hit, warming stops for the idle stretch it happened in and the stretch ends with `self_warm_miss` (traced once). The next real request opens a new stretch with warming on again: there is no per-session stop and no attempt cap. A missed warm's cost is never the estimate of a later stretch's warm: that warm is priced at the last warm that hit (or the price-table estimate when none did), so a miss does not keep warming off in the next stretch. `/foreman cost` and `foreman doctor` report it (`foreman doctor` until the next real request). The footer shows ` ♨ miss` for the ended stretch (` ♨ err` after a stretch ended by an `error`) until the next real request, unless compaction hides it in the display; whenever the stretch is otherwise not watching (ended or not yet open) it shows the plain countdown to expiry, with no `♨` and no mark (the tier glyph stays). An open question or dialog does not stop warming: a warm still goes out at its due time (reason `question` or `dialog`, tier by presence). Warms and status updates never change an already-sent message, so the prefix stays stable.
- **Single owner.** The adapter can be loaded twice in one process (a bridge child). The instances share one session record keyed by the session file or id: only the instance that claimed it arms timers and sends warms, the others stay passive and take over if the owner shuts down; the stretch ending (miss or error) and the budget are shared, so a miss stops every instance for that stretch and the next real request re-arms them all.
- **Through a bridge.** The bridge calls the Claude Agent SDK, so a warm can be a full Claude Code query, not a one-token request; the budget counts its real output cost. Whether that is cheaper than a cold resume is still unmeasured. The manual probe before relying on it: read `cacheRead` against `cacheWrite` of the first warm's usage entry.
- **Pi prerequisite.** A `promptCache` tier equal to `cache.ttlSeconds` for the retention in use (`long` with `PI_CACHE_RETENTION=long`, else `short`); `foreman doctor` warns on a mismatch. Pi's `cacheWarming` setting is not read.
- **Glyph and bar.** With `footer.style: "pi"` the status line shows a keep-alive glyph while a stretch is open (see [sessions](sessions.md)). The foreman footer's cache-timer bar (`footer.cacheBar`) shows the warm span while warms are coming: the bar runs from the start of the idle stretch to the point where the cache goes cold after the last warm the budget allows, so it is full right after a reply and drains to empty on the same scale, with no refill at a warm (the span moves only when the estimate does). Each coming warm is a thin vertical mark (`│`, `|` in the ascii set) between two cells, the rightmost being the next warm. When not all marks fit (they need at most one per cell, each in its own slot), the bar draws the next warms that fit, at most 3, with a dashed cut (`┆`, `:` in the ascii set) in front meaning more warms come; it shows no count. Then come the time and `♨` with the budget-tier glyph (`½`/`¼`) while a warm is coming, for example `■│■│■│■│■│■│■│■│■│■ 9h ♨ ½`. While a warm is coming the time is the estimated total warm time: the time left until the cache goes cold now plus the warms the budget still allows in this stretch times the warm interval (`mm:ss` below 60 minutes, whole hours rounded down from 60 minutes). It is an estimate: a turn, a miss or a tier change alters it. When no warm is coming the time is the plain countdown to expiry and the bar has no mark (after the last warm the bar keeps the span's scale and drains to empty, for example `■□□□□□□□□□ 57:00 ½`; a miss, an error, a cold cache, keep-alive off or `ttl_long` without an owned keep-alive show the bar of the current cache lifetime): with the budget used up or keep-alive disabled the `♨` is left out and the tier glyph stays; for an idle stretch a miss or an error ended, ` ♨ miss` or ` ♨ err` replaces the `♨` and the tier glyph until the next real request (a model change keeps that diagnostic mark; a compaction hides it in the display only); a running turn shows a full bar with the marks and the total of a fresh idle stretch with `♨` and the tier glyph when such a stretch would allow warms (the plain countdown and only the tier glyph when none would be allowed; the total can change at the turn's end, when idle time allows fewer warms); a cold cache shows no time, only the empty bar and the cold marker (`cold` after the cold glyph, see [sessions](sessions.md)) with the tier glyph. While a running turn waits on you, under an open question or a blocked dialog, the bar shows the real next warm like an idle one. The bar is green while a warm is coming and follows the cache lifetime (yellow below 50%, red below 20%) otherwise. After compaction the bar shows the remaining countdown of the cached system and tools prefix, with no `♨`, warm marks or miss/error marker until the next real request ends. The prefix goes cold at the usual expiry; a model change starts the bar cold. The display costs nothing (no request, only a repaint each second).

### Activity rule

The spend of a stretch is capped by a tier, chosen at each warm by what the session is doing:

- **Half tier** (`budgetShare`, default 0.5 of one cold re-cache): a running subagent (sync or async), a background task (`bg_run`) or a `foreman_wait` (an event wait always; a timer only when its next firing falls inside the half tier's warm span, so a timer days away does not) raise it whatever the presence of the owner (one exception, below: subagents that only wait on a permission question). A running turn, an open `ask_user_question` or `plan_mode_question`, a waiting permission or approval dialog and a command the session itself waits on (`bash`, `powershell`) raise it while the owner is not away.
- **Quarter tier** (half of `budgetShare`): everything else, and an away owner without a subagent, background task or wait.

An owner counts as away `presence.awayAfterMinutes` (11) after the last input, plus a grace of 15 minutes: a turn, question, dialog or command keeps the half tier until 15 minutes after the owner turned away, judged at the due time of the warm (from the presence sample's own idle time). An unknown presence counts as present.

Waiting permission questions do not keep the cache half-warm for ever. While the owner is away, after the 15-minute grace, a session whose only running subagents wait on a permission question (the parent holds the dialog) gets the quarter tier. With another subagent working, or with the owner present, half stays. The guard of the final compaction still counts every run, waiting or not. A child session whose turn is blocked on its parent's ruling gets the quarter tier once that wait has lasted the same grace (a child cannot see presence, so the wait is the signal). A session idle in `foreman_wait` on a ruling file keeps the half tier.

The tier is read at each warm and for the refusal check after it, so activity that ends lowers the cap at once.

## Warm budget (cost rule)

A warm costs tokens, so each stretch (the time since the last real request) has a budget: the warms may cost at most the tier's share of one cold re-cache of the prompt.

- **Formula.** Before each warm: refuse when `spent + next > share x cold`, `share` being `budgetShare` (half tier) or half of it (quarter tier). `cold` = prompt tokens P x the larger of the cache-write and the input rate, with P = input + cacheRead + cacheWrite of the last real request. `spent` = the real cost of the warms so far in this stretch (output tokens as reported, so a bridge's full answers count at their real size). `next` = the measured real cost of the last warm of the session that hit the cache (also one from an earlier stretch, with its prompt tokens scaled by the ratio of the current to that warm's prompt size), else P x the cache-read rate + 1 output token. With the default share and a cache-read rate a tenth of the input rate that is about 4 warms in the quarter tier and 9 in the half tier on a 100k-token prompt at the sample rates below.
- **Rate source order.** `config/prices.json` first when it has the model (the 1-hour write rate when the effective TTL is 3600 s or more, else the 5-minute one), else the registry cost of the model (one cache-write rate for any TTL). `spent` is repriced with the same source as `cold`.
- **Reset points.** A real request starts a new stretch with an empty budget. A compaction or model change discards the replayable touch and resets the budget; no new stretch opens until the next real request ends. The prefix countdown after compaction is display only.
- **`budget_unavailable`.** With no prompt size or no price at all the budget cannot be computed: the trace says `keepalive skipped budget_unavailable` once and no warm is sent.
- **Refusal.** The next warm is judged right after the last allowed warm completed (its cost counted), under the tier that will hold at its due time, not at the next tick. A refusal traces `budget {spent, cold, share, tier}` and `keepalive skipped budget` (`count` = warms sent, `phase` = `settle`, `post_warm` or `pre_warm`), runs the final warm compaction (below) and ends the stretch with reason `budget`. When the budget allows no warm at all it is decided at settle, after a grace of the shorter of 60 s and a quarter of the TTL and a fresh presence probe: an owner who answers within the grace is never compacted.

## Presence gate

Warms for an owner who has left are not stopped, only capped by the quarter tier. The presence gate asks the operating system how long the keyboard and mouse have been idle:

| platform | probe |
|---|---|
| macOS | `ioreg -c IOHIDSystem` (`HIDIdleTime`) |
| Windows, WSL | `powershell(.exe) -NoProfile -NonInteractive` with `GetLastInputInfo` |
| Linux | `xprintidle`, when present |
| any | `presence.command`: any command printing the idle seconds; user or overlay config only because it runs a program |

- **Away rule.** The owner is away when the idle input time is at least `presence.awayAfterMinutes` (default 11); the tier uses it as described in the activity rule, with a 15-minute grace.
- **Never in a hook.** Every probe is a detached process with a 2 s timeout (5 s on Windows and WSL). A background timer refreshes the cached sample about a minute before the next warm is due, and the warm waits for its own probe.
- **Failure is present.** A failed probe, a timeout or no probe at all gives the state `unknown`, which counts as present; the trace says so once per session (`presence {outcome, idleSeconds}`). `presence.enabled: false` skips probing.

## Warm compaction

The last warm read can be spent on one compaction, so the summary call reads a warm cache. It has one trigger, traced as `trigger: "final_warm"`: the next warm is refused (cost rule) after the last cache touch. At most one compaction per stretch runs, and only for a foreman session (a child never requests one).

**When it is decided.** Right after the last cache touch that leaves no further warm: after each completed warm the cost rule is checked for the next one and, when it refuses, the compaction starts then (so it reads a cache that was just refreshed, not one a tick old). Zero allowed warms are decided at settle, after the grace above.

**Gates, in order:** `warmCompact` on, no compaction yet in this stretch, not busy (no running turn, subagent or queued message), not cold (the last touch is younger than 95% of the TTL), context above the final-warm gate (`final_warm` gate = 0.6 x the model's context window; a context window that is not known blocks it: no final compaction; an unknown runtime compaction point does not), then the minimum context. A gate that fails starts no compaction and ends the stretch (the session goes cold uncompacted); it traces `keepalive skipped` with the reason (`warm_compact_off`, `already_compacted`, `busy`, `cold`, `below_floor`). When all pass the adapter traces `compaction {reason: "warm_idle", point, model, trigger}` and takes the normal `session_before_compact` path (ledger digest, retro at compaction); the stretch then ends with reason `compact`. The retained countdown after a successful compaction does not allow more warms or another warm compaction and does not change idle-model routing. A cancelled or failed compaction arms the warm again.

**Minimum context.** The compaction runs only when the context is also at least `keepalive.compactMinTokens` (integer >= 0, default 100000, 0 = no minimum). `compactMinTokens` keeps warm compaction off small contexts: compacting loses detail for little saving, and a cold reload of a small context is cheap. Below it nothing is compacted, the session goes cold (the idle model downshift still applies) and the adapter traces `compaction_skipped {reason: "below_min", tokens, min, trigger}`. A project or session can only raise the key.

The savings of the warm summary call are not yet measured. Through the bridge the summary call takes an isolated path, so its warm savings stay unmeasured there; the compaction still pays off through the smaller cold resume.

## Where compaction fires

Pi's own auto-compaction decides, in every session, foreman and child alike: it compacts when the context passes the model's window minus `reserveTokens`. pi-foreman no longer requests a compaction after a turn (that call aborted a running child loop). `foreman setup` shapes the point per model by writing Pi's `compaction.modelOverrides["provider/id"].reserveTokens` into the same settings file as its other managed keys, with a diff and a backup; a value you set yourself is kept. What setup writes, who owns it and how `--remove` treats it: [install](install.md#what-setup-writes-for-compaction).

The point for a model is the lowest of:

- window minus the reserve Pi already uses for it (nothing to write when that is the lowest);
- the model's lowest price-tier boundary (`cost.tiers[].inputTokensAbove` in Pi's registry, or the `tiers` an overlay declares) minus `TIER_HEADROOM`, a constant of 20000 tokens, so a session stays below the dearer price tier;
- `compaction.maxTokens` (default 200000, minimum 50000, null = no cap). A project can only lower it.

The reserve written is window minus that point, and only when it is larger than the reserve Pi already uses for the model. A point below `keepRecentTokens` plus `TIER_HEADROOM` (40000 by default) is not written; setup warns instead, so a tiny cap cannot make Pi compact every turn. `compaction.priceTiers` and `compaction.threshold` are removed; a config that still has them gets a warning and the keys are ignored.

The footer bar shows the point Pi really uses (window minus the effective reserve), so a full bar means compaction fires. With `compaction.enabled: false` in Pi's settings the bar falls back to the window. The final warm compaction does not use this point: its gate is 0.6 x the context window.

Retro trade-off: Pi's own compaction cannot carry custom instructions, so a summary from a threshold compaction has no `## Retro` section; the retro entry notes that. The Retro section rides only on the final warm compaction. A manual `/compact` never carried it either.

## Summary cleanup before a compaction

Pi hands the previous summary to its summarizer, which writes the next one on top of it. Without a cleanup two things grow it without limit: Pi appends the cumulative `<read-files>` and `<modified-files>` lists to every summary and the model copies the old lists into the new text, so they pile up 2 to 3 times; and the time-ordered sections (finished work, decisions, rules) only ever gain entries. pi-foreman cleans the previous summary in `session_before_compact` after the claude-bridge drift gate did not cancel, for every session (foreman, child, reviewer) and every reason (threshold, overflow, manual, the idle final warm compaction). No config key.

- **File lists.** Every `<read-files>` / `<modified-files>` block and the blank lines around it are removed from the previous summary; Pi appends the fresh cumulative list once. The lists stay when Pi would not carry them itself (the newest compaction entry has no `readFiles`/`modifiedFiles` arrays in `details`, or came from a hook).
- **Size budget.** At or under 40,000 characters the rest of the text is left byte-identical. Above it, `### Done`, `## Key Decisions` and `## Constraints & Preferences` are cut to 12,000, 8,000 and 8,000 characters. A section is cut into blocks (a column-0 line starts one; indented and blank lines, and a run of `|` table lines, belong to it; fenced code is not split); the oldest blocks (top) go first, at least the newest block stays, and one line at the top counts them (`- [x] (pi-foreman) N older entries folded to keep the summary small; the ledger and git history hold the work.`, a shorter form in the other sections; an existing line of that shape is merged). The ledger and git history still hold the folded work, and an old rule can drop out: lasting rules live in the AGENTS files and the foreman rules.
- **Never folded.** `## Goal`, `## Critical Context` (ordered by topic, not time), `### In Progress`, `### Blocked`, `## Next Steps`, unknown headings, text before the first heading, and the split-turn tail (from the `---` line before `**Turn Context (split turn):**` to the end, also when it sits inside Critical Context). These can still keep the result above 40,000 characters.
- **Trace.** Each cleanup traces `compaction_input {reason, before, after, removed, foldedDone, foldedDecisions, foldedConstraints, keepFileLists}` (characters, file-list blocks removed, blocks folded per section) and `overBudget: true` when the result is still above 40,000.
- **Dependency on Pi.** The cleanup edits `preparation.previousSummary` in place; it works only while Pi summarizes the same preparation object it handed to the hook (true for Pi 1.8.0, 1.9.0 and 1.10.0). `compaction-input-pi.test.ts` runs a real Pi session and fails if a later Pi changes this. The fold follows the headings of Pi's summarization prompt; if Pi changes them the fold stops quietly (the file-list cleanup keeps working).

## Summary cap on send

Every request caps the `summary` field of each `compactionSummary` message on the way out (`capSentSummary` in `summaryshrink.ts`). The compaction entry stored in the session file stays full; the next compaction reads it through the previous-summary cleanup above. This applies to every session (including children) and every provider, with no config key.

The cap removes `<read-files>` and `<modified-files>` lists. Time-ordered sections keep their newest blocks; sections such as `### In Progress` keep their first blocks. The split-turn tail keeps its first blocks within 1,800 characters per section and 6,000 overall. At 36,000 characters total, the cap cuts `### Done` first and protects `### In Progress`, `## Next Steps`, `### Blocked`, and the split-turn tail after their section caps. A marker points to the full stored summary.

The cap normalizes CRLF to LF and cuts only whole units, including fenced code even if the opening or closing fence is indented up to three spaces. An unclosed fence consumes the rest of the summary and its unit is omitted with a marker.

The transform runs in `context_with_system` rather than `context`: returning a changed list from `context` makes Pi fold the system messages into one leading message, breaking the cached prefix on providers with mid-conversation system messages. If the checker rejects a cap, the request and its warm capture keep the original message. With tracing enabled, `summary_cap_fallback {reason}` is emitted once per request with the first failed check: `size_limit`, `protected_headings` (including Pi's three standard split-turn headings), `fences_balanced`, or `table_delimiter`. The event contains no summary text.

## Stable prefix

The per-request hooks only append: a message already sent to the model stays byte-identical in every later request until a compaction, because a rewrite of an earlier message breaks the provider's cached prefix from that point on. The `context` notice filters (`ceremony.dedupeNotify`: duplicate tool-open notices, notices of ended runs, hidden long-command notices, delivered completion notices) decide once, the first time a notice reaches the model, and keep that verdict; a run that ends or a notice that is suppressed later affects only notices not yet sent. A compaction clears the verdicts, so the filters apply afresh to the rewritten context.

The system sections are fixed per process too. Pi (since 1.9.1) adds a `model` section ("You are powered by the model ...") after the skills and before `cwd` and every extension section; it is Pi's, not one of ours. It changes on a model switch and Pi patches it in place, and `alignSections` keeps its place in Pi's order (test `align-sections.test.ts`). The `pi-foreman` section holds only the instructions and the orientation packet; every value that changes during a session (the tier line, the "before you finish" line, the compaction digest with its open ledger items and recent hints) goes in a hidden `foreman_state` message instead, never in the system text. A changed section is costly: Pi turns it into a mid-conversation system message, and claude-bridge treats a changed system prompt as a new prompt and imports the whole history again into a new Claude Code session, about 100 to 180 thousand tokens of cache write each time; other providers fold the patch into the head with the same effect. The state message is sent at the first prompt of a process (start, reload or resume), at the next prompt after the tier or finish line changed (`foreman_triage` also returns them in its result; `/ceremony`, a ledger `Tier:` refresh and an automatic escalation reach the model at the next prompt), and after every compaction together with the new digest. After a compaction it is sent with `triggerTurn: false`, so it starts no model turn: between prompts it is appended at once, inside a run it lands at the next `turn_end` (that one request goes without it), at the end of a run it is appended when the run settles. A child session gets none. One accepted gap: a reload or resume reads the orientation packet again, so if the project files changed meanwhile the section changes once at that point. The tests `foreman-state.test.ts` (a scripted session that asserts byte-identical system text) and `system-sections-allowlist.test.ts` (every write site of a system section is listed with its reason) guard this.

## Deferred tools

The hidden set of `tools.deferred` and the skill filter (`skills.*`) are fixed at session start and never change on their
own, so they do not move the cached prefix. A `tool_search` hit does not change the declarations while codemode is
active (the tool is called through codemode), so the cache survives every search. Without codemode a hit un-hides the
found tool: its declaration enters the next request, and because Pi projects the whole transcript again when the
declarations change, that request is one cold prefix, not only a longer system prompt. The un-hidden tool then stays
declared for the session and across resume (the `deferred-loaded` session entry), so the cost is paid once per tool.
The keep-alive replay captures the request as sent (read-only) and replays it with the hidden declarations projected out. See [tools](tools.md#deferred-tools-and-searchable-skills).

## Prove the warm live (`/foreman doctor warm`)

`/foreman doctor warm` checks on your provider that the idle warm really reads the cache. It never runs unasked: plain `/foreman doctor` only mentions it, and the command states what it will send and what it costs, then asks for confirmation (without a UI, on a decline or a dismissed dialog nothing is sent). It runs once per call, with no retry.

What it sends, on the current model: one small fresh request, a prefix of about 5000 tokens (an assumption: above the 1024 to 4096 token minimum most providers cache) that starts with a unique marker so it cannot hit an existing cache entry, and, once that completes, one warm of the same messages through the same replay code the idle warm uses (`maxTokens` 1, the session id, the thinking level, the cache retention), with the session's own model object (api, base URL, headers and all). The cost is one cache write plus one cache read of that prefix, estimated from the price table in the confirmation ("cost unknown for this model" without a price). The probe adds no message to the conversation and leaves the session's captured warm request, warm budget, footer and sent messages alone.

Reading the result: **HIT** means the warm's `cacheRead` covers what the fresh request wrote, so the idle warm works on this provider. **MISS** names the reason as the trace does (`self_warm_miss`: the warm did not read the cache) with both requests' `cacheRead`, `cacheWrite` and cost; check the TTL and `promptCache` (see Config). A fresh request that wrote nothing means the prefix is below the model's minimum cacheable size or the provider does not cache. A failed request prints the provider's error. No request is sent, with the reason, when the keep-alive is off for the model (the skip reason `no_entry`, `ttl_unknown`, `ttl_long`, `disabled` or `ttl_too_short`, and the config key to set), when no model is selected, when the idle warm could not replay the model at this thinking level (`not_replayable`), when a claude-bridge config approval is pending (`claude_cfg_pending`), or while a turn is in flight or messages are queued (run it when the session is idle). Any other argument after `/foreman doctor` runs the plain doctor. The probe is traced as `doctor_warm`, apart from the idle warms' `keepalive` events and counters.

## Cost and privacy

The list-price table is `config/prices.json` (also read by the bench): the status line, presence `runs[].cost` and `/foreman cost` price a usage record with it when the provider logged `cost.total: 0`, as the claude-bridge does.

Keep-alive spends tokens: every warm reads the whole prefix from the cache.

- Cost per warm = `cacheRead` tokens x the provider's cache-read rate + 1 output token.
- Sample (computed, not measured): a 100k-token prefix at $1 per million cache-read tokens (the Anthropic rate in Pi's bundled model registry at the time of writing; check your own model) is about $0.10 per warm.
- Per stretch: at most the tier's share of one cold re-cache, so with the default `budgetShare` 0.5 a stretch costs at most half (subagent, background task, wait or an owner who is present) or a quarter of one cold prompt, then it ends with one compaction. Compare it with the cold prompt a resume pays once the cache has expired.
- Where it shows: the footer excludes keep-alive from the per-turn cost; `/foreman cost` has its own `keep-alive: N call(s), $x (pi N, foreman M)` line, split by who sent the warm; `foreman retro` prints `cache: keepalives N ($x), warm compactions M, cold resumes K` and, when the idle downshift ran, `, downshifted turns D` (cold resumes are approximate, see [retro](retro.md)).
- **Switch it off:** `providers.claude-bridge.cache.keepalive.enabled: false` in the user or overlay config. A project or session may only tighten (`false`, or lower values, see Layers). It is on by default for `claude-bridge` through the built-in provider defaults and on in the claude-bridge presets.
- **Real cost.** The sample above is computed, not measured; the keep-alive usage line and the retro `cache:` line record the real per-session cost.
- **Privacy.** The hidden request sends the same context to the same provider as the last real request. Nothing new leaves the machine.

## Providers

| provider | TTL | keep-alive |
|---|---|---|
| `claude-bridge` | derived: 3600 s foreman, 300 s subagent | on by default (built-in defaults; the preset carries the same values) |
| `github-copilot` | per model: `claude-*` 300 s, `gpt-*`/`o1*`/`o3*`/`o4*` 1800 s, else unknown | on for models with a TTL row (children included; `keepalive.children: false` stops them); off for other models |
| others | no entry | none; silent (no trace) |

A provider with no entry and no `cache` config is not traced at all. Add `providers.<p>.cache` with `ttlSeconds` and `keepalive.enabled: true` to give another provider the same treatment (a provider outside the built-in table keeps the keep-alive off without `keepalive.enabled: true`).

## Trace events

`keepalive` (outcome, reason):

| outcome | reason | meaning |
|---|---|---|
| `fired` | `reason` = the activity reason (`subagent`, `bg_task`, `wait`, `question`, `dialog`, `command`, `turn`, `idle`), plus `source` (`foreman`), `tier`, `presence`, `cacheRead`, `cacheWrite`, `cost` | One warm request. |
| `skipped` | `budget`, `budget_unavailable` | No further warm is allowed by the cost rule (`budget`: extra fields `count`, `phase`, `tier`), or the budget cannot be computed (once). |
| `skipped` | `not_replayable`, `late`, `claude_cfg_pending`, `bridge_child_off`, `child_off` | The model cannot be replayed (once), the timer fired more than half the margin late, a claude-bridge config approval is pending, a claude-bridge child without `keepalive.children: true` does not warm (`bridge_child_off`, once), or a child on a non-bridge provider with `keepalive.children: false` does not warm (`child_off`, once). |
| `skipped` | `queued`, `in_flight`, `compacting`, `stale`, `state_<state>` | A timer fired and sent no warm: a message is queued with no tool call running, a real request is in flight, a compaction runs, or the window state changed. One event per stretch of the same reason. |
| `skipped` | `ttl_too_short` | The TTL is 10 s or less (once). |
| `skipped` | `warm_compact_off`, `already_compacted`, `busy`, `cold`, `below_floor` | The final-warm compaction check declined. |
| `window_end` | `budget`, `compact`, `shutdown`, `model_change`, `not_owned`, `late`, `not_replayable`, `claude_cfg_pending`, `error`, `self_warm_miss` | The stretch ended for that reason (`self_warm_miss` ends only that idle stretch; the next real request opens a new one). `error` (a failed warm replay) carries `message`: the provider's error text, control characters stripped, at most 200 characters, never prompt content. |

`compaction {reason: "warm_idle", point, model, trigger}`: a warm compaction was started; `trigger` is `final_warm`. `compaction_point {model, point}`: the point Pi uses for the model (null when unknown or compaction is off), once at session start and on a model change.

`compaction_skipped {reason: "below_min", tokens, min, trigger}`: the context is below `keepalive.compactMinTokens`, so no warm compaction ran (see Minimum context above).

Other events:

| event | fields | meaning |
|---|---|---|
| `budget` | `spent, cold, share, tier` | A warm was refused by the cost rule (dollars, then the share of the tier). |
| `doctor_warm` | `outcome` (`hit`, `miss`, `error`, `refused`, `declined`), `reason`, `model`, `cacheRead`, `cacheWrite` (of the warm), `cost` (both requests), `message` (an error's text) | One `/foreman doctor warm` probe; not an idle warm and not counted as one. |
| `presence` | `outcome` (`present`, `away`, `unknown`), `idleSeconds` | A presence sample. |
| `foreman_model` | `from, to, reason, cause` or `outcome` | The idle-model downshift and its restore ([ladder](ladder.md#idle-rung-foreman-downshift)). |

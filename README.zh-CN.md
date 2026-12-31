[English](README.md) | 简体中文

# warming-policy

一个面向 [OpenCode](https://opencode.ai) v2 的自定义 warming 策略插件：为长时间空闲的会话保活 prompt cache，并在上下文较大时利用空闲周期生成预压缩摘要，降低下次恢复对话时的冷缓存成本。

插件不绑定具体 provider 或模型，可用于任意支持 prompt caching 并使用 OpenCode v2 插件 API 的模型；通过 `models` 配置指定要处理的 `provider/model`。

## 为什么开发这个插件

OpenCode 内置的 warming 能解决“空闲时缓存过期”的基本问题，但在长时间、长上下文的实际使用中还有几个不足：

1. **失败后的重试间隔太长**
   - 内置 warming 失败后要等到下一个完整 `interval` 才重试。
   - 如果第一次 warming 失败，下一次发送可能已经是两个 `interval` 之后，缓存很可能已经过期。
   - 本插件会在失败后按 `interval * retryRatio`（默认一半间隔）快速重试，连续失败达到阈值就停止当前空闲阶段的 warming。

2. **缓存未命中判断不适合所有缓存统计方式**
   - 内置 warming 使用 `cache.read < cache.write` 判断是否缓存未命中。
   - 一些自动前缀缓存 provider 只上报 `cache.read`，`cache.write` 接近 0，这个判断不可靠。
   - 本插件通过 warming 前后的 session token 差值计算 `cache.read / (input + cache.read + cache.write)` 命中比例，连续未命中达到阈值才停止；provider 不上报 usage 时会跳过未命中判断。

3. **内置 warming 不知道“帮忙做预压缩”**
   - 长上下文会话在空闲时，只发一个很小的 keep-alive 请求虽然保住了缓存，但没有为下一次正式压缩做准备。
   - 本插件可以在指定周期（默认第 2 个周期）且当前上下文达到阈值（默认 100k token）时，利用一次真实的 `session.generate` 请求生成结构化预压缩摘要并持久化；这一轮不发普通 warming，下一周期再恢复 warming。
   - 摘要生成请求本身也会复用并刷新当前会话的 prompt cache。

4. **长时间空闲后恢复对话时，冷缓存会重新付出完整上下文成本**
   - 超过 warming duration（例如 2 小时）后，普通 warming 已停止，缓存通常已经过期。
   - 如果此时已有有效的预压缩摘要，插件会在下一次用户消息处理前先请求一次正式压缩，通过 `compaction` hook 直接复用摘要、跳过摘要模型调用，然后再处理用户消息。
   - 这样恢复对话时只需要为压缩后的较小上下文付费，而不是重新写入完整旧上下文。

5. **需要明确的停止条件，避免白白烧 token**
   - 手动或自动正式压缩真正发生后停止当前空闲阶段的 warming，下次正常消息再恢复。
   - 连续失败、连续缓存未命中、窗口到期都会停止当前空闲阶段的 warming。
   - 预压缩摘要和时间元数据持久化到 `ctx.storage`，重启后仍可用于后续恢复。

6. **需要防御内置功能的重复请求**
   - 即使配置中不小心重新打开了内置 warming 或内置 `compaction.background`，插件也会在运行时拦截重复的内置请求，避免双重费用。
   - 插件会优先使用消息 ID 与当前上下文末尾做确定性比对来区分正式压缩和后台预计算，不单纯依赖事件到达时序。

## 用途

适合以下场景：

- 使用 OpenCode v2 进行长时间对话、上下文较大的编码或分析任务
- 使用按 prompt cache 计费的 provider（自动前缀缓存或显式缓存均可）
- 会话经常处于空闲状态（例如等待子任务、长时间思考、临时离开）
- 希望在空闲阶段保活缓存，同时提前准备压缩摘要，降低下次恢复对话的成本
- 希望对 warming 的间隔、时长、失败重试、缓存未命中、预压缩阈值等进行细粒度控制

不适合以下场景：

- OpenCode v1（插件 API 不同）
- 短会话、低 token 成本场景
- provider 不缓存 prompt，或完全不上报 cache usage（此时 warming 只会增加费用，无法判断收益）
- 不希望产生任何额外模型请求的场景（warming 和预压缩都是真实计费请求）

## 与内置 warming 的主要区别

| 能力 | 内置 warming | warming-policy |
| --- | --- | --- |
| 定时 keep-alive | 支持 | 支持 |
| 正常消息重置计时 | 支持 | 支持 |
| 失败后短间隔重试 | 失败后等下一个完整 interval | 按 `interval * retryRatio` 重试，连续失败停止 |
| 缓存命中判断 | `read < write` | `cache.read / totalPrompt` 命中比例，连续未命中停止 |
| 上下文达到阈值后预压缩 | 无 | 第 N 个周期触发预压缩摘要并持久化 |
| 长时间空闲后恢复先正式压缩 | 无 | 复用预压缩摘要，正式压缩后再处理消息 |
| 手动压缩后停止当前 warming | 归档/压缩行为由内置实现决定 | 正式压缩开始即停止当前空闲阶段 warming |
| 运行时拦截内置重复请求 | 无 | 支持拦截内置 warming / background compaction |
| 细粒度配置 | 有限 | interval/duration/retry/miss/precompact 等均可配置 |

## 行为概览

- 按 `interval` 定时向最近活跃的目标模型顶层会话发送 keep-alive warming；正常模型请求会重置计时。
- 失败后间隔 `interval * retryRatio` 重试；连续失败达到 `maxFailures` 后停止当前空闲阶段的 warming。
- 通过 `session.generate` 支持的 `AbortSignal`，在超过 `requestTimeout` 后真正中止 warming / 预压缩请求，避免网络恢复后旧请求或重试链继续发送；正常活动、压缩开始、归档、删除、插件卸载也会中止在途请求且不计失败；下一次 warming 从请求完成时刻重新计时，不立即补发。
- 通过 warming 前后 `session.tokens` 差值计算 `cache.read / (input + cache.read + cache.write)`；连续未命中达到 `maxMisses` 后停止当前空闲阶段的 warming。
- 上下文 token 达到 `precompactThresholdTokens` 且没有有效预压缩摘要时，从第 `precompactStartCycle` 个周期（默认第 2 个周期）开始，先用 `session.generate` 生成结构化摘要并持久化，本轮不发普通 warming，下一周期恢复正常 warming；第 1 个周期只发普通 warming；失败重试不增加周期计数。
- 手动或自动正式压缩真正开始时停止当前空闲阶段的 warming；正式压缩可通过 `compaction` hook 复用有效的预压缩摘要，跳过模型调用。
- 超过 `duration` 后恢复对话时，如果存在有效预压缩摘要，会在 `prompt` hook 中请求正式压缩，先压缩再处理用户消息。
- 预压缩摘要、`lastNormalAt` 和 `windowEndsAt` 通过 `ctx.storage` 持久化；warming 定时器不跨重启恢复，下次正常请求重新开始计时。
- 运行时拦截目标模型的内置 warming keep-alive generate 请求和内置 background compaction 摘要请求，即使配置误开内置功能也不会重复发送。
- 只处理顶层会话和 `models` 匹配的模型；子会话在创建状态前即被忽略（不设计时器、不持久化、不发请求）；收到 `session.archived` 时立即停止当前 warming，取消归档不会自动恢复，等下一次正常消息重新开始计时；删除会话会清理状态。

## 兼容性

- 面向 OpenCode v2 插件 API
- 当前测试通过版本：OpenCode `v2.7.0`
- 测试脚本需要 Node.js 支持 TypeScript 剥离（Node 24 + `--experimental-strip-types`）
- 插件依赖部分 OpenCode 插件 hook / event / compaction 行为，升级 OpenCode 大版本后建议重新查看日志并运行测试

## 安装

将仓库放到 OpenCode 插件目录，例如：

```bash
git clone <your-repo-url> ~/.config/opencode/warming-policy
```

在 `~/.config/opencode/opencode.jsonc` 中注册插件：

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

将 `package`、`models` 和 `logFile` 替换为实际值；`models` 支持 `provider/model` 和 `*` 通配符，不配置任何模型时插件不会处理任何会话。

建议同时关闭内置 warming 和内置后台预压缩：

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

## 配置参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 插件总开关 |
| `models` | `[]` | 需要处理的 `provider/model` 匹配模式列表，支持 `*`；必须配置，否则不处理任何模型 |
| `interval` | `"20 minutes"` | warming 间隔，支持 `ms/s/m/h/d` 单位及完整单词 |
| `duration` | `"2 hours"` | warming 窗口，必须大于 `interval` |
| `requestTimeout` | `"2 minutes"` | warming / 预压缩请求超时时间；超时会真正中止请求并计为一次失败 |
| `prompt` | 内置 keep-alive 提示词 | 普通 warming 的 transient prompt |
| `retryRatio` | `0.5` | 失败重试延迟 = `interval * retryRatio` |
| `maxFailures` | `2` | 连续失败阈值 |
| `cacheHitRatio` | `0.5` | 判定缓存命中的最低比例 |
| `maxMisses` | `2` | 连续未命中阈值 |
| `precompactEnabled` | `true` | 是否启用预压缩 |
| `precompactStartCycle` | `2` | 从第几个周期开始允许预压缩；默认第 2 个周期，第 1 个周期只发普通 warming；失败重试不增加周期计数 |
| `precompactThresholdTokens` | `100000` | 触发预压缩的当前上下文 token 阈值 |
| `precompactMaxOutputTokens` | `0` | 预压缩摘要最大输出 token；`0` 表示沿用 OpenCode 自动计算的输出上限，正数才覆盖 |
| `precompactPrompt` | 内置摘要模板 | 可覆盖预压缩提示词 |
| `reuseSummaryOnManualCompact` | `true` | 手动压缩时复用有效预压缩摘要 |
| `compactOnReturnAfterDuration` | `true` | 超过 `duration` 后恢复对话时先正式压缩 |
| `persistSummary` | `true` | 预压缩摘要和时间元数据持久化 |
| `blockBuiltinWarming` | `true` | 运行时拦截目标模型的内置 warming 请求 |
| `blockBuiltinBackgroundCompaction` | `true` | 运行时拦截目标模型的内置 background compaction 请求 |
| `builtinWarmingPrompts` | `[]` | 额外需要拦截的 keep-alive 提示词 |
| `logFile` | 无 | 插件日志文件路径 |

## 日志

日志写入 `logFile`，包含 warming 发送/成功/失败、缓存命中率、预压缩、正式压缩注入、停止原因以及被拦截的内置请求。时间戳使用带时区偏移的本地时间（例如 `2026-12-31T13:32:51.000+08:00`）。

## 测试

测试按共享 mock 脚手架 + 分组用例模块拆分：

```text
tests/warming-policy.test.mjs          # 测试入口
tests/helpers/harness.mjs              # mock OpenCode context 与断言
tests/cases/basic-warming.test.mjs
tests/cases/retry-cache.test.mjs
tests/cases/precompact-compaction.test.mjs
tests/cases/session-lifecycle.test.mjs
tests/cases/request-cancellation.test.mjs
```

使用 Node.js（需要支持 TypeScript 剥离，当前环境 Node 24 可用）从插件目录运行：

```bash
cd ~/.config/opencode/warming-policy
node --experimental-strip-types tests/warming-policy.test.mjs
```

也可以通过绝对路径运行：

```bash
node --experimental-strip-types ~/.config/opencode/warming-policy/tests/warming-policy.test.mjs
```

测试使用 mock 的 OpenCode plugin context，不会调用真实模型或修改真实会话，覆盖：

- 正常 warming 与正常活动重置
- 失败后按 `interval * retryRatio` 重试、连续失败停止
- 缓存命中率判断、连续未命中停止
- 第 1 周期普通 warming、第 2 周期预压缩、后续周期恢复 warming
- 预压缩失败重试不推进周期计数
- `precompactMaxOutputTokens = 0` 不覆盖 host 输出上限
- 预压缩摘要持久化
- 手动压缩在原始历史末尾存在 running compaction 消息时仍复用预压缩摘要，并停止当前 warming
- 超过 `duration` 后恢复对话触发正式压缩
- 请求超时会 abort 传给 `session.generate` 的 signal，连续超时后停止
- 正常活动、压缩开始与归档取消在途请求且不计失败
- 慢请求完成后从完成时刻重新调度，不立即追发 warming
- 事件循环卡顿导致定时器过期时重新调度，不立即发送
- 指令初始化基线不会清除摘要，后续真实更新会清除
- 内置 warming / background compaction 拦截与确定性判断
- 子会话不创建状态、计时器或持久化记录
- 归档事件停止当前 warming，后续正常活动恢复

测试日志会写到系统临时目录下的 `warming-policy-test.log`，每次运行前会删除旧日志。

## License

本项目使用 **MIT + NO CLAUDE License（MITNC-1.0）**，详见 [LICENSE](LICENSE)。

MITNC-1.0 是 source-available license，不属于 OSI 定义的开源许可证；它基于 MIT 式授权，但排除 Anthropic, PBC 及其关联方、相关人员和 Claude 等自动化系统。

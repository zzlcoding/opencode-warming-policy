# warming-policy

自定义 OpenCode warming 策略插件。

## 行为

- 按 `interval` 定时向最近活跃的目标模型会话发送 keep-alive warming；正常模型请求会重置计时。
- 失败后间隔 `interval * retryRatio` 重试；连续失败达到 `maxFailures` 后停止当前空闲阶段的 warming。
- 通过 warming 前后 `session.tokens` 差值计算 `cache.read / (input + cache.read + cache.write)`；连续未命中达到 `maxMisses` 后停止当前空闲阶段的 warming。
- 上下文 token 达到 `precompactThresholdTokens` 且没有有效预压缩摘要时，从第 `precompactStartCycle` 个周期（默认第 2 个周期）开始，先用 `session.generate` 生成结构化摘要并持久化，本轮不发普通 warming，下一周期恢复正常 warming；第 1 个周期只发普通 warming。
- 手动或自动正式压缩真正开始时停止当前空闲阶段的 warming；正式压缩可通过 `compaction` hook 复用有效的预压缩摘要，跳过模型调用。
- 超过 `duration` 后恢复对话时，如果存在有效预压缩摘要，会在 prompt hook 中请求正式压缩，先压缩再处理用户消息。
- 预压缩摘要、`lastNormalAt` 和 `windowEndsAt` 通过 `ctx.storage` 持久化；warming 定时器不跨重启恢复，下次正常请求重新开始计时。
- 运行时拦截内置 warming 的 keep-alive generate 请求和内置 background compaction 摘要请求，即使配置误开内置功能也不会重复发送；区分正式压缩与后台预计算时优先比对 hook 消息最后一条 ID 与 `session.context` 当前上下文末尾 ID，不单纯依赖事件时序。
- 只处理顶层会话和 `models` 匹配的模型；子会话、归档会话、删除会话不处理。

## 配置

在 `~/.config/opencode/opencode.jsonc` 的 `plugins` 数组中配置：

```jsonc
{
  "plugins": [
    {
      "package": "/home/lizz/.config/opencode/warming-policy",
      "options": {
        "enabled": true,
        "models": ["opencode-go/deepseek-v4.1-flash"],
        "interval": "20 minutes",
        "duration": "2 hours",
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
        "logFile": "/home/lizz/.local/share/opencode/warming-policy.log"
      }
    }
  ]
}
```

建议同时关闭内置功能：

```jsonc
{
  "compaction": {
    "auto": true,
    "background": false
  },
  "providers": {
    "opencode-go": {
      "models": {
        "deepseek-v4.1-flash": {
          "settings": { "cache": { "warming": false } }
        }
      }
    }
  }
}
```

## 参数说明

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 插件总开关 |
| `models` | `["opencode-go/deepseek-v4.1-flash"]` | `provider/model` 匹配模式列表，支持 `*` |
| `interval` | `"20 minutes"` | warming 间隔，支持 `ms/s/m/h/d` 单位及完整单词 |
| `duration` | `"2 hours"` | warming 窗口，必须大于 `interval` |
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
| `blockBuiltinWarming` | `true` | 运行时拦截内置 warming 请求 |
| `blockBuiltinBackgroundCompaction` | `true` | 运行时拦截内置 background compaction 请求 |
| `builtinWarmingPrompts` | `[]` | 额外需要拦截的 keep-alive 提示词 |
| `logFile` | 无 | 插件日志文件路径 |

## 日志

日志写入 `logFile`，包含 warming 发送/成功/失败、缓存命中率、预压缩、正式压缩注入、停止原因以及被拦截的内置请求。

## 测试

测试文件位于：

```text
tests/warming-policy.test.mjs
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
- 手动压缩复用预压缩摘要并停止当前 warming
- 超过 `duration` 后恢复对话触发正式压缩
- 内置 warming / background compaction 拦截与确定性判断

测试日志会写到系统临时目录下的 `warming-policy-test.log`，每次运行前会删除旧日志。

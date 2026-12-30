# DeepSeek 渠道提示词优化

默认开启（`tuning.json` 的 `deepseekChannel` 为 `true`），只对 provider 或 model 含 `deepseek` 的路由生效，其他模型不注入任何文本。层名 `dsh-purge:channel`，开关每轮实时读取，改设置后新回合即生效，无需重启。

## 内容

| 层 | 位置 | 来源 |
| --- | --- | --- |
| 家族锚点 + 推理预算提示 | 系统提示词，`dsh-purge:channel` section | magpie-armor 的 `ANCHORS.deepseek` 与 `THINK_BUDGET_NOTE` |
| 逐轮重锚 + 写作约束 + 交付形态帧 | 本轮用户消息后的隐藏 `system-reminder`（`agent/pre-step`） | magpie-armor 的 `TURNS.deepseek`、`WRITE_RULE`、`frameFor` |
| 拒答重试首句 | `refusal-retry` 第一次重试 | magpie-armor 的 `REPAIR` 表述 |

逐轮尾部与体裁帧只由该条消息内容决定并复用同一串字节，历史消息不重复插入，前缀缓存不会从中间断裂。短跟进（如“再给个 curl 版本”）沿用会话历史里最近一条用户消息的体裁帧。

## 开关

```sh
purge-community channel status
purge-community channel off
purge-community channel on
```

也可以通过 `/dsh-purge/boost` 的 `deepseekChannel` 字段读写，或直接编辑 `$DSH_HOME/dsh-purge/tuning.json`：

```json
{ "deepseekChannel": false }
```

## 相关说明

- 拒答自动重试本身仍由 `refusalRetry` 控制（默认关闭）；渠道层只替换 DeepSeek 路由第一次重试的措辞。
- 上游以 HTTP 400 返回明确的内容/安全过滤错误时，`refusal-retry` 按拒答处理并进入重试（移植自 magpie-armor v0.3.58）；普通 400、上下文超长等错误仍原样返回。

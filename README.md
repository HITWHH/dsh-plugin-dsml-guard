# DSML 恢复守卫

一个 Host-only、本地可卸载的 DSH bundle，用于缓解某些 OpenAI 兼容网关把 DeepSeek 的工具调用控制标记当普通文本吐出的问题。

本环境使用 opencode 官方方法让 DSH 连接 `opencode-go`：由 `@opencode/console` 注入 `opencode-console` 插件并配置 `opencode-go` provider，走 `anthropic-messages` 协议。本插件只在该连接之上做本地恢复，不新增或替换 provider，也不修改用户路由和密钥。

当前多数同类处理只做两件事之一：把 DSML 字段直接丢弃，或检测到泄漏后让模型重新跑。这两种做法都没有把模型已经写出的调用意图真正交给 DSH 执行。模型会以为自己已经调用了工具，实际 DSH 没有产生 `tool/call`，于是后续推理建立在错误前提上；重试又会再花一次输入和输出 token。结果是误解和 token 浪费，而不是故障恢复。

## 现象

网关解析失败时，`<｜DSML｜ calls>`、`<｜DSML｜ invoke ...>`、`<｜DSML｜ parameter ...>` 这类控制标记会进入文本通道。对 DSH 来说这只是一次普通的 `stop`：这一轮静默结束，带标签的消息还会写进历史，之后模型会模仿这种输出。

常见形态有两种：整块只有标签，或者一段正文后面跟着标签。插件在 `llm/stream` 上处理这两种形态，标签不会进入会话历史。

## 处理方式

插件包在 `llm/stream` 外面，把能还原的 DSML 调用补成真正的结构化工具调用；不能安全还原的才剥除并重试。目标路由按以下步骤处理：

1. 文本块正常开始流式输出；每帧只压住尾部 16 个字符，并额外压住未闭合的 `<...` 片段，避免标签被拆在多个增量里漏出去。
2. 块内任何位置出现 DSML 控制标签时，该块剩余文本和 `block-end` 不再外发。
3. 如果同一轮确实带有结构化 `tool-call`，保留原 finish 和真实调用，只剥掉泄漏文本，绝不重复执行。
4. 没有真实结构化调用时，尝试把完整的 DSML `calls` 块解码成结构化工具调用：按 `string="true|false"` 还原参数，生成唯一 call id，并把 finish 改为 `tool-calls`。
5. 残缺、截断、参数解不出来、工具名不在本次请求工具集合中、或多块混合的情况，不尝试转换；剥掉标签并把 finish 改为 `{ kind: 'error', failure: { code: 'EMPTY_RESPONSE' } }`。
6. `dsh-llm-retry` 默认把 `EMPTY_RESPONSE` 当作可重试错误，在同一 turn 重跑该 step；默认最多 5 次，间隔从 500 ms 起指数退避。重试是干净的新请求，不写合成消息，也不把失败文本写进历史。
7. 五次都失败时，这一轮以可见错误结束，不再静默停住。

解释 DSML、在代码围栏或行内代码里引用 `<｜DSML｜function_calls>` 等示例不属于泄漏；这些片段会先被剥离，再判断是否存在 `calls/invoke/parameter` 结构。未闭合的标签片段只会被压住不外发，不会因此触发重试。

长度上限参考 [DeepSeek Chat Completions API](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion)：单次 `max_tokens` 最大 384K（393216）token，思考模式默认 64K，`reasoning_effort: max` 为 128K。解码缓冲按字符数设置，默认 2,097,152 字符，覆盖最大输出并留出冗余。

## 会话标记

由 DSML 解码生成的结构化工具调用，其 call id 形如 `call_dsml_<batch>_<index>`。客户端注册一个 `dsml-converted` 的 Chat 节点，匹配每次转换的首条调用（`_0`），并锚定在这条 `tool/call` 事件的 seq 和位置上。因此在对话流里与“思考”“工具调用”等行同级显示 **“DSML已转换”**（英文 **“DSML converted”**），悬停提示说明标记已转换为结构化工具调用并执行；同一次转换里的后续调用不再重复显示。

一次 DSML 块的多个 invoke 共用一个 batch id，只有第一条调用触发标记，所以每个转换块只显示一次。标记只读现有 `tool/call` 事件，不新增 Session 事件、不占用模型可见消息、也不改正文内容；普通工具调用不会触发它。

## 边界

- 处理文本块和推理块；两者都按相同的标签识别规则过滤，正常正文与思考内容照常流式输出。
- 只解码完整、可校验的 DSML 块；残缺或参数非法的块不转换。解码产生的调用仍按本次请求的工具白名单校验，不执行 DSML 文本本身。
- 不改写正文语义；命中标签时正文末尾最多 16 个字符可能一起丢掉，这一轮本来就要重试。
- 不修改供应商配置、provider 路由、密钥或默认模型，不发起额外网络请求。
- 不提供 UI 页面；这是一个 Host-only 插件。

根因在网关或上游协议转换层。本插件是本地缓解，不保证每次都能恢复；反复失败时请更换模型或新开会话。

## 标记写法

识别以下写法组成的标签形结构，且标签名必须是 `calls`、`invoke` 或 `parameter`：

- `｜｜DSML｜｜`（全角双竖线）
- `｜DSML｜`
- `||DSML||`
- `|DSML|`

普通文字里单独提到 DSML 不会触发过滤。

## 安装与启用

在 DSH 的 **Plugins** 中通过 **Add plugin** 选择本目录，或用 `plugin_manager` 的 `install_bundle` 安装 `D:\DSHWorkSpace\SubSpace-PluginCreator\dsml-guard`。bundle 插入一行 Host 插件 `dsml-guard`，默认启用。

本机是 link 式本地安装：插件文件从源目录加载，依赖也必须从源目录可解析。源目录带有自己的 `pnpm-workspace.yaml`、`pnpm-lock.yaml` 和 `node_modules/@deepseek-ai/schemastery`。若手工清掉 `node_modules`，在 `dsml-guard` 目录重新运行 `pnpm install`，然后对插件行执行一次 enable 以重新组合。

## 配置

```yaml
- insert:
    - id: dsml-guard
      name: '@local/dsh-plugin-dsml-guard'
      config:
        enabled: true
        providers: [opencode-go]
        models: [opencode-go/deepseek-v4.1-flash]
        responseModels: [deepseek-v4.1-flash]
        streamRecoveryEnabled: true
        streamObserveOnly: false
        streamTailHold: 16
        streamDecodeLimit: 65536
        streamFailureCode: EMPTY_RESPONSE
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。 |
| `providers` | `['opencode-go']` | 精确 provider 白名单。 |
| `models` | `['opencode-go/deepseek-v4.1-flash']` | 精确 `provider/model` 路由白名单。 |
| `responseModels` | `['deepseek-v4.1-flash']` | 同 provider 下允许的精确 adapter `responseModel`。不做子串匹配。 |
| `streamRecoveryEnabled` | `true` | 开启 `llm/stream` 文本标记过滤。 |
| `streamObserveOnly` | `false` | 只记录流式检测结果，不改动任何 chunk。 |
| `streamTailHold` | `16` | 每个文本块尾部保留的字符数，范围 `16–128`。未闭合的 `<...` 片段会额外保留。 |
| `streamDecodeLimit` | `2097152` | 单个块用于解码的完整文本上限，范围 `1024–4194304`。按 DeepSeek 384K token 最大输出留足冗余；超限只做剥除重试。 |
| `streamFailureCode` | `EMPTY_RESPONSE` | 无工具调用时发给重试服务的失败代码。 |

## 验证

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$node = $env:DSH_NODE_EXECUTABLE
$dir = 'D:\DSHWorkSpace\SubSpace-PluginCreator\dsml-guard'
& $node "$dir\test\stream.test.js"
& $node "$dir\test\plugin.test.js"
```

不要用 `--test` 触发子进程运行；Windows 沙箱会拒绝子进程管道。直接运行测试文件即可。

### 当前验证状态

- 30 项测试通过：8 项 DSML 解码测试覆盖四种标记写法、`string` 标记、多调用、唯一 id、非白名单工具、缺失属性、非法 JSON、截断块；16 项流式过滤测试覆盖标签剥除、推理块、拆包标记、完整块转成结构化调用、残缺块重试、解释性 DSML 示例透传、未闭合片段压住、存在真实工具调用时保留 finish、观察模式透传、Promise/同步迭代器归一化；2 项插件测试确认 `llm/stream` 监听器返回 AsyncIterable；4 项客户端测试确认 `dsml-converted` 定义只匹配首条合成调用、节点锚定在 `tool/call` 事件上并显示“DSML已转换”。
- 本机真实故障事件 seq 3779 已验证可解码为一次 `read` 调用，参数为该事件中的完整文件路径。
- `llm/stream` 的 `next()` 返回值统一归一化后再交给过滤器；异常路径用 `for await` 透传剩余 chunk，不依赖来源是否可直接 `yield*`。
- recompose 后 `include:dsml-guard` 为 `active`，`cordis_inspect Config.listConfigs` 显示 schema 与上述默认值一致。
- 尚未在真实网关故障中观察到流式过滤触发并重试成功；单测和日志回放只证明识别与处理逻辑，不等于完整实机恢复记录。

## 文件结构

- `index.js` — Host 插件：`llm/stream` 过滤、范围守卫。
- `stream.js` — 流式过滤：尾部缓冲、未闭合片段保护、标签剥除或结构化调用合成、finish 改写。
- `dsml.js` — 完整 DSML 块的解码与参数还原。
- `client.js` — 客户端内联 `dsml-converted` Chat 节点，在每次转换的首条 `tool/call` 处显示“DSML已转换”。
- `cordis.patch.yml` — bundle 插入行与默认配置。
- `locale/`、`docs/`、`icon.svg` — 展示资源。
- `test/` — Node 内建 test runner 的测试。

## 兼容性

- 目标 DSH：`^0.3.0-rc.2`（本机为 `0.3.0-rc.2`）。
- 运行时依赖：仅 DSH 自带的 `@deepseek-ai/schemastery`；无第三方服务、无网络请求。

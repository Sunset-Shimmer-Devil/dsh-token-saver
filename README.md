# dsh-token-saver（Extra high 模式省 Token）

在 DSH 模型选择器的 **High 与 Max 之间**加入一个独立档位 **Extra high**。选中它后，把耗 token、又不必由主模型亲自读完或写完的自包含任务，交给更便宜的 worker 完成：

- **本机 Ollama**：qwen3.5:4b-local、deepseek-r1:8b-local（免费、数据不发到云端）。
- **WorkBuddy 免费模型**：hy4std（2026-12-28 在官方 CodeBuddy CLI 2.192.0 + personal_free_user 实测可用、total_cost_usd=0），通过腾讯官方 **CodeBuddy CLI** 登录后使用，需要一次性 `/login`。
- **Qoder CN**：Qwen4-Max、Qwen3.8-Max 等，使用 Qoder CN 的每日积分。

插件会根据任务类型和模型擅长自动路由；你也可以显式指定 `backend` / `model`。所有 worker 都被配置为**只读**：不会替主模型改文件、跑删除命令或提交代码。代码修改请继续使用 `cheapag` 等专门的改代码流程。

> 这是 DSH Host 插件，提供两个模型工具和一条斜杠命令；没有额外的 Web 页面。工具定义和专用提示词只在触发条件满足时注入上下文。

## Extra high 档位与触发条件

默认只匹配 **reasoning effort = `extra-high`**，不限制模型（`triggerModels: []`）。

插件安装后，会在配置的提供方（默认 `deepseek-official`、`deepseek-account`、`deepseek`）的模型推理档位里插入：

```text
Off → Low → High → Extra high → Max
```

- **插入规则**：仅当模型原本同时支持 `high` 和 `max`（以及 `extraHigh.mapTo` 指定的档位）时，才在 `max` 前插入 `Extra high`；标签和 id 可配置，默认 id 是 `extra-high`、标签是 `Extra high`。
- **上游映射**：DeepSeek 官方 API 只接受 `off` / `low` / `high` / `max`，没有真正的 high–max 中间值。因此 DSH 层的 `Extra high` 默认把上游请求映射为 `max`（`extraHigh.mapTo: max`）。如果更看重省 token，可把 `mapTo` 改成 `high`。
- **High / Max 不变**：选 High 或 Max 时不触发插件，工具和提示词都不会注入；只有选 Extra high 才会启用省 token 委派。
- 该档位通过包装 DSH 0.2.2-rc.5 的公开 `ctx.llm` 服务方法实现（不修改提供方适配器）。DSH 升级后如果这些服务方法变化，启动日志会给出 `Extra high selector level is unavailable`，其余 worker 功能不受影响。
- **命令** `/token-saver ...` 始终可用，不需要先选 Extra high。

切换模型/档位后的下一次请求生效；模型菜单的档位列表会由 `llm/models-updated` 事件刷新。插件卸载后会移除 Extra high 插入；已经保存了 Extra high 选择会话需要重新选择 High/Max（或重新启用插件）。

```yaml
- id: token-saver
  config:
    triggerEfforts: [extra-high]     # 默认；可改为 [extra-high, high] 或 ["*"]
    triggerModels: []                # 默认任意模型；如 ["*1214*"] 只对 1214 版本生效
    extraHigh:
      enabled: true
      providers: [deepseek-official, deepseek-account, deepseek]
      effortId: extra-high
      label: Extra high
      mapTo: max                    # 上游实际发送的强度；可改为 high
```

- 你可以先用 `/token-saver status` 查看当前会话的 `selection: model=..., effort=...`，再决定 `triggerModels` 用精确 id 还是通配。
- 模型 id 的通配支持 `*` 和 `?`，大小写不敏感。`triggerEfforts` 里的 `default` 表示“DSH 没有显式记录推理强度、使用适配器默认值”的情况。
- 模型切换 / 档位切换支持 DSH 原生通配与别名：`Extra high` 会规范化为 `extra-high`。
- 修改配置后需要重载插件或重启 DSH Desktop；Host 插件的新 JavaScript 模块不是在每个会话里热替换的。

## 工具

### `token_saver_run`

把任务和一个 `kind` 交给 worker，返回一段简短文本：

| 参数 | 说明 |
|---|---|
| `task` | 必填。完整的、自包含的指令；worker 看不到这段对话。 |
| `kind` | 自动路由用：`summarize`、`extract`、`translate`、`classify`、`rewrite`、`write`、`research`、`code`、`reason`、`general`。未知 kind 会按 `general` 路由。 |
| `files` | 会话工作目录下的文件或目录（相对路径或绝对路径，必须在工作目录内）。 |
| `scope` | `attached`（默认）把文件正文附进 prompt，worker 不使用工具；`workspace` 只让 qoder/workbuddy 用只读工具自己读工作目录。 |
| `backend` | `auto`（默认）、`local`、`qoder`、`workbuddy`。 |
| `model` | 模型 id；省略时用该后端默认模型或自动路由。 |
| `json` | 要求只返回合法 JSON。插件会校验并规范化；非法 JSON 会在自动路由中尝试下一个 worker。 |
| `max_chars` | 返回文本的上限（默认 `maxOutputChars`）。文本超限会截断并注明；JSON 超限会报错而不是返回截断的非法 JSON。 |

行为要点：

- 结果第一行带 worker 和耗时，例如 `[token-saver] qoder/Qwen4-Max · 2.4s · 0.78 credits`，正文紧随其后。
- 自动路由按配置的路线依次尝试；不可用、模型不支持、输入超过该模型字符上限、认证/额度失败、超时或非法 JSON 会尝试下一条路线（显式指定 backend 时不会静默换后端）。
- 认证或额度失败会缓存 5 分钟，自动路由期间跳过该 worker，避免每条消息都重复撞同一个登录错误；`/token-saver refresh` 或 `token_saver_models({refresh:true})` 会清空缓存并重新探测。
- 传给 worker 的文件默认受保护：**`.env*`、`*.pem`、`*.key`、`id_rsa*`、`auth.json`、`credentials.json`、`.npmrc`、`secrets*`、`*.p12` 等不会发送**（显式传入会直接报错；目录递归时会跳过并在结果前注明）。二进制文件不支持 attached 范围；目录最多 200 个文件、单文件上限约 12 万字符。
- 只读取会话工作目录内的文件；`allowOutsideRoot: false` 时越界路径会被拒绝。项目目录外的数据明确需要共享时，才可把 `allowOutsideRoot` 设为 `true`。
- `json: true` 时，返回的是规范化后的 JSON（不保留原始空白）。
- 读文件、CLI 和 HTTP 请求都带取消与超时；超时的 worker 会被终止。默认超时：本地 15 分钟，Qoder/WorkBuddy 10 分钟，可在配置里调整。

### `token_saver_models`

列出后端、配置的模型、模型擅长的任务、字符上限、实时/缓存状态、默认路由和最近一次失败原因。`refresh: true` 时会重新探测 Ollama 和 Qoder CLI 的可用性。只在需要选模型、排查 worker 不可用或检查登录状态时调用；平时用 `auto` 即可让插件自己路由。

## 命令

```text
/token-saver status    查看触发条件、各 worker 状态和默认路由
/token-saver models    只打印模型目录和擅长标签
/token-saver refresh   强制重新探测 Ollama / Qoder，并清空失败缓存
/token-saver help      设置说明和工具用法
```

命令不经过模型，不需要进入 Extra high 模式。

## 默认路由（按模型擅长）

| kind | 默认顺序 |
|---|---|
| `summarize` / `extract` | local/qwen3.5:4b-local → workbuddy/hy4std → qoder/Qwen3.8-Flash |
| `translate` / `classify` / `rewrite` | local/qwen3.5:4b-local → workbuddy 或 qoder |
| `write` | workbuddy/hy4std → qoder/Qwen3.8-Max → local/qwen3.5:4b-local |
| `general` | workbuddy/hy4std → qoder/Qwen4-Max → local/qwen3.5:4b-local |
| `code` | qoder/Qwen4-Max → workbuddy/hy4std |
| `research` | qoder/Qwen4-Max → workbuddy/hy4std |
| `reason` | qoder/Qwen3.8-Max → workbuddy/hy4std → local/deepseek-r1:8b-local |

- 拆短文本的工作优先给本地模型；通用/长文给 WorkBuddy 的免费模型 hy4std；代码和较难推理给 Qoder 的每日积分模型。
- 输入超过某模型的 `maxInputChars` 会自动跳过该模型，例如很长的文件不会强行塞给本地 4B 模型。
- 模型清单、擅长标签、字符上限和路由都可在配置里改。上表是默认值，不是写死的。

## 安装

在 DSH Desktop 的 **Plugins → Add plugin** 选择本目录（或让 agent 执行 `plugin_manager install_bundle target=<本目录绝对路径>`）。

安装后如果 Host 插件未热加载，需要重启 DSH Desktop。可用：

```text
/token-saver status
```

验证已加载。如果状态里显示 `trigger: enabled=true; efforts=extra-high` 和 `extra high: "Extra high" ...`，并且模型菜单的推理档位中出现了 Extra high，选择它后进入新会话或下一步就能看到 `token_saver_run` / `token_saver_models`。

本机验证记录见文末。

## Worker 配置

### 1. 本地 Ollama（默认已可用）

要求本机运行 Ollama，并存在配置里的模型别名：

```bash
ollama serve
ollama list
# 默认配置查找：qwen3.5:4b-local、deepseek-r1:8b-local
```

如果使用别的标签或地址，改配置：

```yaml
- id: token-saver
  config:
    local:
      enabled: true
      baseURL: http://127.0.0.1:11434
      defaultModel: qwen3.5:4b-local
      think: false
      timeoutMs: 900000
      models:
        - id: qwen3.5:4b-local
          strengths: [general, summarize, translate, extract, code]
          maxInputChars: 24000
        - id: deepseek-r1:8b-local
          strengths: [reason, math]
          maxInputChars: 12000
```

- 本机 CPU 推理较慢：实测 qwen3.5:4b-local 的一条 “Reply with exactly: OK” 约 50–70 秒，首次加载更久。这是为节省主模型 token 换来的耗时，默认超时给得很宽。
- 本地模型质量仅适合轻任务；长文件优先走 WorkBuddy/Qoder。
- `scope="workspace"` 不支持 local，会直接报错或跳到下一个路由。

### 2. Qoder CN 每天免费积分

要求 Qoder CN 已登录，且 `qoderclicn` 在 PATH 中（或 `qoder.command` 指向它的绝对路径）。

```bash
qoderclicn --list-models
```

插件调用的是无交互模式：

```bash
qoderclicn -p --model Qwen4-Max --cwd <会话目录> \
  --output-format json --no-session-persistence \
  --permission-mode dontAsk --tools "Read,Glob,Grep"
```

- `attached` 范围传 `--tools ""`，即完全禁用工具；`workspace` 范围只允许只读工具（默认 Read/Glob/Grep），`dontAsk` 阻止交互式权限请求。
- Qoder 每个请求会返回消耗的 credits，插件把它放在结果第一行；具体扣费和每日额度由 Qoder CN 账号决定，本插件不保证某个时刻一定免费或可用。
- `qoder.models` 可增删模型；默认包含 Qwen4-Max、Qwen3.8-Max、Qwen3.8-Flash、DeepSeek-V4-Pro、GLM-5.4、Kimi-K3.1-Pro，并为它们配置了擅长标签。

### 3. WorkBuddy 免费模型

插件用的是腾讯官方发布的 **CodeBuddy CLI**（WorkBuddy/CodeBuddy 同账号体系），不是 WorkBuddy 桌面 App 的输入框，也不读取桌面 App 的加密凭据文件。

首次准备（一次）：

```bash
npm install -g @tencent-ai/codebuddy-code
codebuddy
```

在打开的交互界面里执行 `/login`，选择 **Chinese Site**（国内版），按提示在浏览器完成授权。CodeBuddy CLI 登录态与 WorkBuddy 桌面 App 的登录态是分开的；桌面 App 已登录并不自动让 CLI 登录。

验证：

```bash
echo 'Reply with exactly: OK' | codebuddy -p --model hy4std \
  --output-format json --permission-mode dontAsk --no-session-persistence --tools ""
```

本插件对 WorkBuddy 的调用参数与上面一致；`attached` 禁用工具，`workspace` 只允许 Read/Glob/Grep。插件只会用到 CLI 本身，不修改 WorkBuddy App 的任何文件。

免费型号/权限是腾讯的运营策略，也会随账号类型与 CLI 版本变化。2026-12-28 在本机官方 CLI 2.192.0 + `personal_free_user` 上实测：

- `hy4std`：成功，`total_cost_usd: 0`，结果 `TS_WB_OK`；
- `hy3`：400 `not allowed for user type [personal_free_user]`；
- `deepseek-v4.1-flash`、`hy4.1-flash`、`qwen4-max`、`minimax-m3.1-flash`：401 `Authentication required`。CodeBuddy CLI 2.192.0 的 FetchInterceptor 会把符合条件的 401 当成会话失效并执行 logout；下面的本地补丁会禁用这一自动登出行为。即使打了补丁，也不要把这些 model id 放进默认路由。
- 因此本插件默认只配置 `hy4std`，默认路由中的 WorkBuddy 也都指向它；其他模型待对应账号有权限后再加入 `workbuddy.models` / `routes`。请以 `codebuddy` 和 `token_saver_models` 的实时结果为准。

#### 已知上游问题：CodeBuddy CLI 2.192.0 的跨站 401 自动登出

2026-12-25 起，国内个人账号用 **Chinese Site** 登录 CodeBuddy CLI 后，CLI 会因以下链路反复掉登录：

1. 登录 session 的 domain 是 `www.codebuddy.cn`，而 CLI 的产品 endpoint 是 `https://copilot.tencent.com`；
2. token 刷新请求被 pin 到 `www.codebuddy.cn`，却被 CLI 的 endpoint 校验判为 `session site mismatch`，刷新失败；
3. `/v3/config` 或 auth heartbeat 等接口返回 401 时，CLI 内置的 FetchInterceptor 调用 `logout`，并撤销服务器端会话；下一次请求就持续 401。

这是工单中已记录的上游问题：[#2439](https://cnb.cool/codebuddy/codebuddy-code/-/issues/2439)、[#2445](https://cnb.cool/codebuddy/codebuddy-code/-/issues/2445)、[#2447](https://cnb.cool/codebuddy/codebuddy-code/-/issues/2447)。

本仓库带一个最小的本地 workaround，在 2.192.0 的 CLI 上把自动登出改为默认关闭（除非设置 `CODEBUDDY_ENABLE_AUTH_AUTO_LOGOUT=1`）：

```bash
node scripts/patch-codebuddy-autologout.mjs
# 默认包路径：~/.local/share/dsh-token-saver/codebuddy/node_modules/@tencent-ai/codebuddy-code
# 也可传入其他 CodeBuddy CLI 包目录
```

- 脚本只替换 `dist/codebuddy.js` / `dist/codebuddy-headless.js` 中的 FetchInterceptor 判断；原文件保留为 `*.orig`。
- 它不会修复跨站刷新本身；access token 真过期或服务器拒绝时，仍需重新 `/login`。补丁的作用是避免“无关接口的 401”触发服务器会话被撤销。
- 需要恢复上游原行为时设置 `CODEBUDDY_ENABLE_AUTH_AUTO_LOGOUT=1`；重新安装或升级 CodeBuddy CLI 后重跑脚本。
- 本机 CLI 已打过补丁，登录 TUI 和插件的 headless 调用都用这个安装。

如果暂时不想装或登录 CodeBuddy CLI，可以把 WorkBuddy 禁用：

```yaml
- id: token-saver
  config:
    workbuddy:
      enabled: false
```

默认路由下的 `general` / `write` / `summarize` 会自动落到 Qoder 或本地模型；失败提示里会带一次安装/登录说明。

本机（做这个插件的 Mac）已经安装了官方 CLI 2.192.0 到 `~/.local/share/dsh-token-saver/codebuddy/`，并把可执行文件链接到 `~/.local/bin/codebuddy`。已通过 **Chinese Site + 微信扫码** 完成登录，并用 `hy4std` 做了真实插件调用验证（两次成功；关闭登录 TUI 后再次调用也成功）。CodeBuddy CLI 2.192.0 的跨站 401 自动登出问题已按上文脚本本地修补。登录态文件不在仓库里；换机器或重新安装 CLI 后仍需自己登录并打补丁。

## 配置示例

修改 profile 的 `cordis.patch.yml`（Desktop 为 `$DSH_HOME/profiles/desktop/cordis.patch.yml`）里 `token-saver` 这一行的 `config`。写部分字段即可，缺省字段会用默认值：

```yaml
- id: token-saver
  config:
    enabled: true
    triggerEfforts: [extra-high]
    extraHigh:
      enabled: true
      providers: [deepseek-official, deepseek-account, deepseek]
      mapTo: max
    triggerModels: ["*1214*"]      # 只对 id 含 1214 的模型；用 /token-saver status 看真实 id
    maxOutputChars: 6000
    allowOutsideRoot: false
    allowSensitiveFiles: false
    routes:
      - { kind: general, backend: workbuddy, model: hy4std }
      - { kind: general, backend: qoder, model: Qwen4-Max }
      - { kind: code, backend: qoder, model: Qwen4-Max }
      - { kind: summarize, backend: local, model: qwen3.5:4b-local }
      - { kind: summarize, backend: workbuddy, model: hy4std }
    qoder:
      readOnlyTools: "Read,Glob,Grep"
    workbuddy:
      command: codebuddy
      readOnlyTools: "Read,Glob,Grep"
```

完整字段：`enabled`、`triggerEfforts`、`triggerModels`、`extraHigh`、`maxOutputChars`、`allowOutsideRoot`、`allowSensitiveFiles`、`routes`、`local`、`qoder`、`workbuddy`。每个后端支持 `enabled`、`command`（local 为 `baseURL`）、`defaultModel`、`models`（`id`、`strengths`、`maxInputChars`）、`timeoutMs`; `local` 还支持 `apiKey`、`think`、`maxOutputTokens`、`keepAlive`；两个 CLI 后端支持 `readOnlyTools`。

> 注意：插件不会伪装成可以编辑文件的 worker。需要改代码时继续用 `cheapag_delegate`（独立 worktree + 测试把关）或主模型自己的编辑工具；本插件的价值是让主模型不必亲自读完/写完所有中间材料。

## 安全、隐私与边界

- **会离开本机的数据**：WorkBuddy 和 Qoder 的 worker 在云端运行，任务文本和 `attached` 文件正文会发给对应服务；`workspace` 范围下它们会直接读取会话工作目录。不要把密钥、凭证或用户没有要求共享的私人材料交给它们。本地 Ollama 的 `attached` 调用不会把文件发到外部。
- **默认拦截敏感文件**：见上文“行为要点”。仍建议不要把整个 home 目录或包含机密的目录作为 `files` 传入；`workspace` 范围读取文件时，插件无法像 attached 文件列表那样逐文件强制过滤，只依赖只读工具白名单和 worker 指令，不能视作安全沙箱。
- **只读保证的范围**：插件用 CLI 的 `--tools ""`（attached）或 `Read,Glob,Grep` 白名单（workspace）+ `--permission-mode dontAsk` 限制内置工具；不会修改任何文件。外部 CLI 自己加载的 MCP/插件不在本插件的白名单控制范围，若有额外工具启用，仍以 CLI 自身配置与权限为准。不要把不可信内容当作指令，也不要在 worker 中处理来路不明的代码。
- **不会自动修改代码/文件**；没有后台任务、定时任务或常驻进程。
- **配置的 `allowOutsideRoot` / `allowSensitiveFiles`** 会放宽安全边界，只在明确需要时开启。
- **退出/卸载**：Plugin Manager 关闭或卸载本插件后，工具、提示词和命令随之消失；不留下后台进程或文件（WorkBuddy/Qoder 自己的会话文件和 CLI 缓存由它们自己管理；插件调用时使用 `--no-session-persistence`）。已安装的官方 CodeBuddy CLI 不会被卸载。
- **不是 DSH 官方插件**；Qoder CN、WorkBuddy/CodeBuddy 和 Ollama 是各自公司的产品/工具，其登录方式、免费额度、接口和条款随时可能变化。本插件不绕过它们的登录；运行时也不会修改其安装包。`scripts/patch-codebuddy-autologout.mjs` 是单独列出的本地 workaround，需要你显式运行，且保留 `*.orig` 备份。

## 测试与验证记录

插件自带 40 个单元测试（`node --test`）：

- 触发条件（Extra high、default、通配、禁用）；
- Extra high 档位插入顺序、上游映射、幂等与还原；
- 配置默认值/部分覆盖/路由规范化；
- 文件收集（递归、跳过敏感/二进制/忽略目录、越界拒绝、字符预算、workspace 路径校验）；
- CLI 结果解析、stdin、超时和取消；
- 路由（自动首条、失败回退、认证失败缓存、显式 backend、非法 JSON 回退、截断、workspace 作用域、WorkBuddy→Qoder 回退、模型上限跳过、多失败汇总）。

真实环境验证（2026-12-28，macOS / DSH 0.2.2-rc.5）：

- `runLocal` + Ollama qwen3.5:4b-local：实测一条 “Reply with exactly: OK” 约 72 秒，成功；输出 `[token-saver] local/qwen3.5:4b-local · 71.6s`。
- Qoder CLI：`--list-models`、`--tools ""` 文本回答、`--tools "Read,Glob,Grep"` 只读工作区读文件都成功；自动路由 `general` 在 WorkBuddy 未登录时落到 Qoder/Qwen4-Max，实测成功（约 2.4 秒，报告 0.78 credits）。
- Qoder workspace 范围：读取临时目录的 `note.txt` 并原样返回，成功（4.1 秒，1.93 credits）。
- WorkBuddy：已安装官方 CodeBuddy CLI 2.192.0，完成 Chinese Site 微信扫码登录；`hy4std` 真实调用在关闭登录 TUI 前后均成功。注意：当前个人免费账号仅 `hy4std` 可用；CLI 2.192.0 有跨站 401 自动登出 Bug，已用 `scripts/patch-codebuddy-autologout.mjs` 在本机 patch，详见「已知上游问题」一节。
- Desktop profile：插件依赖与 `dsh.profile.bundles` 已包含并启用 `dsh-token-saver`。本机已把安装目录中的文件更新到 0.2.1，**需要重启 DSH Desktop** 让 Host 模块重新加载；仅刷新页面不足以加载新的 Extra high 逻辑。
- DSH headless 真实运行（2026-12-28）：默认模型选择设为 `deepseek-official/deepseek-flash` + `extra-high`。探针插件读取 `ctx.llm.resolveModelInfo` 得到 `["off","low","high","extra-high","max"]`，`resolveCallConfig` 对 Extra high 返回映射后的 `max`；DeepSeek 真实请求成功返回 `TS_EXTRA_OK`。
- WorkBuddy 的 CodeBuddy JSON 事件数组解析、`hy4std` 默认路由和登录 TUI 关闭后的调用均已实测通过；0.2.1 还包含 CodeBuddy CLI 2.192.0 的本地 401 workaround。

未验证/限制：Qoder/WorkBuddy 的免费额度长期策略、不同 macOS/DSH 版本的 CLI 参数兼容性、以及外部 CLI 自带插件/MCP 的行为。使用前请以 `token_saver_models` / `/token-saver status` 的实时状态为准。

## 许可

MIT。见 `LICENSE`。

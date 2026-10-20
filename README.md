<div align="center">
  <img src="assets/icon.svg" width="72" alt="dsh-btw icon">
</div>

# dsh-btw

给 DeepSeek Harness 一个**原生注册的 `/btw` 斜杠命令**：对齐 Claude Code 的旁问（side question）。

```
/btw 刚才那个配置文件叫什么来着？
/btw 那个接口报的什么错？          # 会自己去 grep 日志
```

问一个关于**当前会话**的侧面问题，答案**不进对话历史**、**不打断正在跑的轮次**。

> 界面文案与 v0.2 保持一致：`input.hint` 仍是 `<问题>`，命令描述只描述旁问本身。
> 内部开关（`--bare`）不进 hint、不进描述、也不出现在用法提示里 —— 它只是后路，
> 不该在界面上出现。

它不是插件自建的浮层：走 DSH 的命令面 `ctx.commands.register()`，由官方适配器直接解析执行。

---

## 三条性质

| 性质 | 为什么成立 |
|---|---|
| **不进对话历史** | handler 不产生 user/assistant 消息；答案以 `command/done` 事件回流，`command/run` / `command/done` 是**仅日志**事件、没有轮次包裹，UI 在**模型历史之外**渲染结算文本 |
| **不打断当前轮（也不冻住输入框）** | handler 立即返回受理成功（composer 的 submitting 相位马上解除，输入框继续可用），旁问转后台执行；答案跑完后由插件把 `command/done` 事件（复用 executor 已落盘的 `command/run` 配对 id）append 进会话，UI 的命令流节点按 `commandId` 关联渲染出答案。headless / 无 `session.append` 环境自动退回同步作答 |
| **只读** | 旁问能用的工具被 `READ_ONLY_TOOLS` 白名单限死（默认 `read` / `grep` / `glob`），handler 里还有一次独立校验（模型可能编出白名单外的名字）。`bash` 被刻意排除：既能 `cat` 也能 `rm`，光看名字分不出来。`llm.stream` 只发文本与白名单 schema，不注册任何其它工具 |

> ⚠️ **白名单是唯一防线，别指望宿主兜底。** 旁问调 `ctx.tools.execute({…, agent})` 确实走宿主完整管线
> （审批询问 + 按 `agent.session` 的会话沙箱档位），但用户机的默认预设是
> `danger-full-access` + `approval: never`（见 `~/.dsh/profiles/desktop/cordis.yml` 的 permission 段）——
> 这一档下**不询问也不限制**（实测无 agent 调 `write` 会静默写成功）。
> 宿主那层只在切到 `read-only` / `workspace-write` 预设时才真正发力。
> 想加工具请先确认它是只读的：能写文件、能发消息、能杀进程、能改定时任务的一律不进白名单。

### v0.3 起：能自己去看

旧版旁问**只读会话里出现过的文字**（用户消息 + 助手正文）。实测账本（本机 444 个真实会话）：

| 会话内容 | 实际体量 | 旧版 |
|---|---|---|
| 用户消息 + 助手正文 | 597 万字符 | ✅ |
| 思考 reasoning | **5196 万字符** | ❌ |
| 工具调用 | **90572 次** | ❌ |
| 工具返回 | **6676 万字符** | ❌ |

只看得到约 **4.8%**；更致命的是 44009 条助手消息里 **67% 根本没有正文**（只有 tool-call），那些轮次对旧版等于不存在。
所以旧版对「工具干过的事」基本答不上来。

v0.3 两处修复：

1. **上下文纳料**（`lib/transcript.js`）：工具调用、工具返回、思考摘要都进上下文。
   三类内容**各自独立预算**——实测工具结果占会话总量 91.8%，混进主预算会把「用户说了什么」挤没。
   实测工具密集会话（293 个）平均注入量 **9180 → 51509 字符（5.61x）**，293/293 全部变多。
2. **只读工具 mini loop**（`lib/index.js`）：`llm.stream({ tools })` → 收 `tool-call` → `ctx.tools.execute()` → 结果回灌 → 再 stream，上限 8 次调用 / 4 轮。

> 代价：偏离了 Claude Code `/btw` 的「无工具」语义。要退回纯上下文可用内部开关 `--bare`（不对外显示）。

---

## 结构

```
lib/index.js       host 半边：ctx.commands.register({ name: 'btw', … }) + 只读工具 mini loop
lib/transcript.js  上下文组装：事件 → 对话/工具/思考（+ 磁盘会话文件的兜底读取）
```

**命令契约**（DSH 命令面，已按类型声明核对）：

```ts
ctx.commands.register({          // 返回 disposer
  name: 'btw',                   // 小写，字母/数字/_/-
  description: '…',
  input: { hint: '<问题>' },
  handler: async ({ agent, rawInput, signal }) => {
    // 直接对 agent 运行，不产生 model message
    return { kind: 'success', text: answer }   // 或 { kind: 'error', text }
  },
})
```

- 命令行 = 第 0 字节的斜杠 + 名字 + 空白之后的全部内容作为 `rawInput`；
- handler 抛异常会被命令面结算成 `{ kind: 'error', text }`；
- 无 UI 的演示主干 / ACP 自动化不提供命令面，那里本插件不激活（`inject` 里有 `commands`）。

**上下文数据源（按优先级）**：

1. `agent.session`（官方 `Session`）：`snapshotEvents()` 是**实时**事件（含尚未落盘的步骤）、
   `requestContext()` 直接给出当前 provider/model、`id` 是 SessionId —— 零 IO、不依赖磁盘格式；
2. 磁盘会话文件 `$DSH_HOME/sessions/…/session.v4.jsonl.zstd`（多帧 zstd 切帧）—— 只在拿不到 session 视图时兜底。

**模型选择**：`session.requestContext()` → 会话事件里最近用过的 → 最近任意会话 → `llm.listModels(provider)`。

> ⚠️ 最后一级**不能用 `listProviders()`** —— 它只返回 `{ id, name }`，**不含 models**
> （实测真实宿主：9 个 provider 全是 `{"id":"gpt","name":"GPT"}` 这种形状）。
> v0.2 读 `p.models / p.modelIds / p.catalog` 全是 undefined，循环空转后抛
> 「找不到可用模型」—— **任何还没发过消息的新会话里旁问都会直接失败**。v0.3 改用 `llm.listModels(id)`（异步）。

**只读工具面**：`ctx.tools` 用 `ctx.get('tools')` **软取**（故意不写进 `inject`：那样会变成硬前置，
没有工具服务的主干里插件就不激活了）。取不到就自动降级为纯上下文模式。

**上下文预算**（`lib/index.js` 的 `TRANSCRIPT_LIMITS`）：对话 60 轮 / 60000 字符 / 单条 6000；
工具 40000 字符（单条结果 1500、入参 300）；思考单条 6000、总量 6000。
**最新优先**：预算不够时丢的是旧的那头，最近的工具调用留得最完整。
这些是**旁问专用**预算，只决定 `/btw` 这一次请求带多少上下文，不影响主对话任何一轮。

> 工具预算 2026-10-12 由 24000 提到 40000。在用户真实会话（1.67MB、320 条工具）上做的四方案对比：
> 「每条约一份保底片段」看着覆盖更广（48 条），但**完整保留数掉到 0**、还把最近那条 1014 字结果削成
> 250 字（恰是最该看的那条），故否决；改总量后完整保留 22→38、最近长结果不削。
> 实测该会话：有返回结果的工具 **25→45 条（+80%）**，本次旁问上下文 +15945 字符（约 4.5k tokens）。

## 用法

| 输入 | 行为 |
|---|---|
| `/btw <问题>` | 可用只读工具查证；结算文本就地显示，不进模型上下文 |
| `/btw --bare <问题>` | 内部后路，**不在界面上宣传**：不给工具，只依据会话里已出现的内容 |
| `/btw`（不带问题） | 返回用法提示 |

两点体验上的事实（实测）：

- 输入 `/` 弹出的菜单里只有**技能 / 上下文**分组，host 命令**不出现在该菜单** —— DSH 的命令是直接解析执行的。
- 答案在 handler 结算后**一次性**出现，不是逐字流式（命令面的模型如此）。

---

## 安装（三件套，已在本机 desktop profile 落地）

1. `~/.dsh/profiles/desktop/package.json` 的 `dependencies`：
   `"dsh-btw": "link:../../local-plugins/dsh-btw"`
2. `~/.dsh/profiles/desktop/cordis.patch.yml` 末尾：
   ```yaml
   - insert:
       - id: dsh-btw
         name: 'dsh-btw'
   ```
3. `cd ~/.dsh/profiles/desktop && ~/.dsh/bin/pnpm10 install`

**重启 DSH Desktop 应用**后生效。

## 验证状态

### v0.2（离线探针 + 克隆 profile 的真实宿主）

| 项 | 结果 |
|---|---|
| 插件在真实宿主激活 | `[dsh-btw] command /btw registered; disposer=function` |
| handler · session 视图分支 | `via=session`，1666 事件 → 32 轮 / 10802 字符 |
| handler · 磁盘兜底分支 | `via=agent.id/file`，同样 32 轮 |
| handler · 空问题 / 模型报错 | 分别返回用法提示 / 由命令面结算成 error |

### v0.3（本轮，全部实测）

**离线探针 51 项全绿**（`probe.mjs` 43 项 + `probe-model.mjs` 8 项）：
纳料、三类预算、`--bare` 解析、mini loop（调用/回灌/拒绝非白名单/工具抛错/撞上限）、
失败路径、后台 `command/done` 回流、`listModels` 兜底、`ctx` 传递优先级。

**真实 adapter 形状判别**（baseURL 指死端口：形状非法会先抛 `UNSUPPORTED_CONTENT`，合法才走到传输层）：
deepseek adapter **实测接受**手搓的 `assistant(tool-call)` + `tool(result)`（报 `TRANSPORT` ＝ 序列化通过）；
pi-ai 的 `toPiContext` **纯函数实测接受**并正确产出 `toolResult` + `toolName` 回填 + `toolCallId` 配对。

**真实宿主端到端**（探针 profile 起真宿主，真 agent，真 provider `deepseek-official/deepseek-flash`）：

```
[dsh-btw] ask via=session … turns=0/0 model=deepseek-official/deepseek-flash tools=glob,grep,read bare=false
[dsh-btw] tool call name=read args={"file_path": "/tmp/btw-e2e-target.txt"}
handler 返回 kind=success 耗时=1107ms
答案="`E2E-TOKEN-91827`"           ← 自主调工具读到、答对
[dsh-btw] ask … tools=off bare=true
--bare 答案="这次会话里还没有出现过任何文件路径。"   ← 正确关闭工具且如实说不知道
```

| 项 | 结果 |
|---|---|
| 插件在真实宿主激活 | ✅ |
| `ctx.tools.schemas()` 能枚举只读工具 | ✅ `read,grep,glob` 可见（`bash,edit,write` 也能枚举，由白名单滤掉） |
| `ctx.tools.execute()` 从非 agent-loop 调用者可执行 | ✅ 真读到文件内容；不存在的文件正确返回 `isError` |
| 真实 provider 的工具往返 | ✅ 模型主动调 `read` → 执行 → 回灌 → 第二轮答对 |
| 真实 provider 端到端调**真正注册的** `/btw` | ✅ 1107ms 答对令牌 |
| `--bare` 关闭工具 | ✅ 且如实回答"会话里没出现过" |
| 上下文纳料（真实数据，293 个工具密集会话） | ✅ 9180 → 51509 字符（**5.61x**），293/293 变多 |
| 工具可见度（同 293 个会话；**会话均值之比**，非逐会话比值的平均） | ✅ 平均 112.3 条工具中 **44.8 条带返回结果（40%）** |
| 三类预算不被击穿（341 个会话） | ✅ 工具最大 40015/40000、思考 6012/6000、正文 46572/60000 |

> 结论与依据（测试期间由用户真实反馈驱动出的一处修复）：
> **原工具预算 24000 只够约 25 条结果，而真实会话里有 300+ 条工具调用** ——
> 所以问「刚才那条命令返回了什么」会答不上来。曾怀疑是分配顺序反了（丢了新的、留了旧的），
> 实测推翻：保留项平均序号 91.0、省略项 38.9，顺序本来就是"最新优先"（依据 `/tmp/btw_percall.mjs`
> 逐条输出：尾部 16 条几乎全有结果，头部 80 条先降级）。瓶颈是总量，据此把预算提到 40000。

未在自动化里覆盖的一项：**从 Web composer 提交 `/btw` 到命令面**（自动化输入进不了该 composer 的应用状态，连内置 `/goal` 也一样）。
这一环由官方适配器负责，本轮通过「直调真实注册的命令定义 + 真 agent」替代覆盖，仍需真人键盘在 GUI 里确认一次。

## 回滚

删掉 `cordis.patch.yml` 里那个 `- insert:` 块（和 `package.json` 里的依赖行），重启应用。
备份见 `~/.dsh/backups/desktop-before-btw-20260930-151014/`（v0.2 时点）。

代码级回滚：本目录是 git 仓库，`git log` 可回到 v0.2（`8b67608`）。

## 已知边界

- 会话文件 > 32MB 时兜底路径放弃读取（`transcript.js` 的 `MAX_FILE_BYTES`）；session 视图不受此限。
- 答案按纯文本结算，不做 Markdown 排版。
- 没有 Claude 那套 `f`（分叉成子代理）/ `c`（复制原始 Markdown）/ 历史答案翻页。
- mini loop 上限 8 次工具调用 / 4 轮；撞上限会在答案末尾注明「可能还有没查完的」。
- 工具结果是**截断**进上下文的（单条 1500 字符、总量 40000）：旁问看得到「做了什么」，
  看不全「返回了什么」。要完整内容得自己 `read`（那正是它现在能做的事）。
- 工具可见度约 40%（实测 293 个工具密集会话的平均值之比）：会话越长、工具越多，
  越早的那批只剩「名字」没有「返回」。最近的那批是完整的。

---

## ☕ 赞赏支持

如果 dsh-btw 对你的研究与测试有所帮助，欢迎请作者喝杯咖啡 ☕

<p align="center">
  <img src="assets/sponsor.jpg" width="260" alt="微信赞赏码" />
  <img src="assets/afdian_reward.jpg" width="200" alt="爱发电赞助码" />
</p>

<p align="center">
  <b>给项目点个 Star ⭐</b> 同样是对开发者最大的鼓励！
</p>

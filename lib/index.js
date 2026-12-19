// dsh-btw — host 半边：一个真正注册进 DSH 命令面的斜杠命令 `/btw`
//
// 对齐 Claude Code 的 `/btw`（旁问 / side question）：问一个关于**当前会话**的侧面问题，
// 答案不进对话历史、不打断正在跑的轮次。
//
// 走 DSH 的原生命令面（`ctx.commands.register()`），不自建浮层、也不注册 webServer 路由：
//   · 斜杠在第 0 字节 + 小写名 = 命令，handler 直接对 agent 运行，**不产生 model message**；
//   · 生命周期事件 `command/run` / `command/done` 是仅日志事件、没有轮次包裹，
//     UI 在**模型历史之外**渲染结算文本 —— 所以旁问的问答都不进模型上下文。
//
// 三条性质：
//   · 不进历史     —— handler 不产生 user/assistant 消息，也不写会话；            [结构性]
//   · 不打断当前轮 —— 上下文只读内存视图（或磁盘会话文件兜底读），完全不碰
//                    steer / queue 通道；工具走独立 execution、不进 agent loop；   [结构性]
//   · 只读工具     —— v0.3 起旁问**可以自己去看**（read / grep / glob …），白名单
//                    只放只读工具，且经宿主 `ctx.tools.execute()` 走完整权限管线。  [白名单]
//
// 只读白名单是**真正的防线**，不要指望宿主替你兜底（实测结论）：
// 旁问调 `ctx.tools.execute({…, agent})` 确实走宿主的完整管线，因此
//   · `tools/pre-execute` 的审批询问会照常出现（需要审批的工具照样弹给用户）；
//   · 文件沙箱按 `exec.agent.session` 的**会话档位**裁决（`tool-fs/sandbox.ts`
//     的 `resolvePolicy` 正是这么取的），所以旁问继承当前会话的沙箱限制。
// 但用户机器上的默认预设是 `danger-full-access` + `approval: never`
// （见 `~/.dsh/profiles/desktop/cordis.yml` 的 permission 段）——
// 这一档下**不询问、不限制**：实测无 agent 调 write 也会静默写成功。
// 结论：白名单不是"第二道防线"，它是唯一一道；宿主那层只在用户切到
// `read-only` / `workspace-write` 预设时才真正发力。
//
// 上下文数据源（按优先级）：
//   1. `agent.session`（官方 Session 类）：`snapshotEvents()` 是**实时**事件（含尚未落盘的步骤）、
//      `requestContext()` 直接给出当前 provider/model、`id` 是 SessionId —— 零 IO、不依赖磁盘格式；
//   2. 磁盘会话文件 `$DSH_HOME/sessions/…/session.v4.jsonl.zstd`（多帧 zstd）—— 只在拿不到
//      session 视图时兜底。
//
// 上下文里现在**含**工具调用与思考摘要（v0.3）；`/btw --bare <问题>` 可退回纯上下文模式。

import { buildTranscript, extractModelSelection, findRecentModelSelection, findSessionFile, readSessionEvents } from "./transcript.js";

export const name = "dsh-btw";

/**
 * `llm` / `commands` 必须显式声明：cordis 对**未注入**的服务访问会抛
 * `cannot get property "llm" without inject`（实测踩到过 —— 用可选链也拦不住，
 * 因为抛的是属性 getter 本身）。
 * `commands` 是命令面服务：无 UI 的演示主干与 ACP 自动化不提供它，那里本插件自然不激活。
 * `tools` **故意不写进 inject**：旁问要能在没有工具服务的主干里照样工作（纯上下文模式），
 * 所以用 `ctx.get('tools')` 软取，取不到就降级 —— inject 里放它会变成硬前置。
 */
export const inject = ["llm", "commands"];

const COMMAND_NAME = "btw";
/**
 * 上下文预算。
 *
 * ⚠️ **这是速度的主要旋钮**：它直接决定每次旁问要模型先读多少 token。
 * 实测（用户真实会话）：v0.2 送进模型 12879 字符（≈8k tokens），
 * 我一度加到 52847 字符（≈33k tokens）—— **4.1 倍**，用户立刻反馈"变慢了"。
 * 所以调这几个数的第一判据是**速度**，"答得更全"是第二位的。
 *
 * 三类内容各自独立预算，因为它们体量差着数量级（全库实测：助手正文 430 万字符、
 * 思考 5196 万、工具返回 6676 万）。混在一个预算里，工具会把对话正文挤没。
 *
 * ⚠️ 这些是**旁问专用**预算，不是全局设置：它只决定 `/btw` 这一次请求带多少上下文，
 * 不影响主对话任何一轮。
 *
 * 2026-10-12 二次调整（用户选"中间档：平衡"）。依据是**把上下文按三类拆开量**：
 *   对话正文 13436 (25.1%) | 思考 0 (0.0%) | 工具入参 14125 (26.4%) | 工具返回 25870 (48.4%)
 *   → 工具合计占 **74.9%**，是唯一有效杠杆；思考在这条会话里占 0%，砍它零收益。
 *   → 另量 351 个会话的正文量：p50=6471 / p90=17423 / p99=36001，**顶到 60000 的 0 个**
 *     —— maxChars 从未起作用，留着不影响速度，故不动。
 */
const TRANSCRIPT_LIMITS = {
	maxTurns: 60,
	/**
	 * 对话正文预算。**保持 60000 不动**：实测 351 个会话里没有一个顶到这个上限
	 * （p99=36001，max=46572），它从未真正限制过什么，不是速度瓶颈。
	 */
	maxChars: 60000,
	maxCharsPerTurn: 6000,
	/**
	 * 工具总预算。24000 → 40000 → **15000**（现在）。
	 *
	 * 提到 40000 是为了"答得更全"（见下），但用户实测反馈变慢后，按"工具占 74.9%"
	 * 把它收回来 —— 这次以**速度**为准。
	 *
	 * 历史依据（提 40000 时做的四方案对比，同一份 1.67MB 真实会话、320 条工具）：
	 *   24000 + 无保底    → 22/320 有结果、完整保留 22、最近长结果 1014→1014
	 *   24000 + 每条保底 250 字 → 覆盖 48/320 但完整保留掉到 0、最近长结果 1014→250 ← 被否
	 *   40000 + 无保底    → 39/320、完整保留 38、1014→1014
	 * 结论：瓶颈是**总量**、不是分配顺序（顺序实测正确：最新的 27/28 条有结果，旧的先降级）。
	 * 现在把它收紧到 15000 是**有意用"覆盖变窄"换速度** —— 最近的那批仍然完整，靠的就是这个顺序。
	 */
	maxToolChars: 15000,
	/**
	 * 单条工具入参上限。300 → **180**。
	 * 实测：保留结果的 50 条入参合计 13639 字符（均值 273），是笔纯开销
	 * （旁问真正要看的是**返回**，不是入参）；压到 180 可省约 4639 字符 ≈ 2900 tokens。
	 */
	maxToolArgs: 180,
	/**
	 * 单条工具结果上限。**保持 1500** —— 它是"最近那条长结果能看全"的保障，
	 * 上面那份四方案对比就是围绕它做的，不能跟着总量一起降。
	 */
	maxToolResultPerCall: 1500,
	/** 思考：保持原值（实测这条会话思考占比 0%，砍它零收益，不凭印象改）。 */
	maxReasoningPerMessage: 600,
	maxReasoningChars: 6000,
};

/**
 * 只读工具白名单。命名依据：本机 50289 次真实工具调用的分布
 * （bash 26951 / edit 6323 / read 6257 / todo_write 1639 / write 1409 / grep 1055 / glob 155 …），
 * 只放**不会改东西**的那几个。
 *
 * ⚠️ 这份白名单是旁问**唯一**的写入防线（见文件头：默认预设 danger-full-access + approval:never
 * 下宿主不询问也不限制）。所以：
 *   · 不放 `bash` —— 既能 `cat` 也能 `rm`，光看名字分不出来；
 *   · 不放 `edit` / `write` —— 直接改写文件；
 *   · 不放 `send_message` / `subagent` —— 会向外界产生副作用；
 *   · 不放 `job_kill` / `schedule_*` —— 影响进程与定时任务。
 * handler 里还有一次独立的白名单校验，因为模型可能编出白名单外的名字。
 */
const READ_ONLY_TOOLS = ["read", "grep", "glob"];

/** mini loop 上限：调用次数与轮数都卡死，避免旁问变成无限探索。 */
/**
 * mini loop 上限。**每次工具调用都会把全部 messages 重发一遍**，所以调用次数直接乘成本：
 * 实测单轮 ≈33.5k tokens 时，调 1 次 → 累计 67.9k、2 次 → 103k、4 次 → 175.7k。
 * 用户反馈变慢后从 8 收到 6（每轮 4 次上限不变，即最多 2 轮工具）。
 */
const TOOL_LOOP = { maxCalls: 6, maxRounds: 4, resultChars: 4000 };

const log = (...a) => console.log("[dsh-btw]", ...a);

/** 带工具的提示词（默认）。 */
const SYSTEM_PROMPT = [
	"你是「旁问」助手。用户正在一个进行中的会话里，插了一个侧面问题，需要你回答。",
	"",
	"规则：",
	"1. 优先依据下面给出的会话上下文回答。上下文里没有、但你能用只读工具（read / grep / glob）查到的，就去查，查完再答。",
	"2. 工具只读：不能改文件、不能跑任意命令、不能搜索网络。查不到就说不知道，不要编。",
	"3. 回答要短而直接。通常一两句话；确实需要列举时才用列表。",
	"4. 不要复述上下文，也不要用「根据上下文」这类开场白，直接给答案。",
	"5. 用与用户提问相同的语言回答。",
	"6. 不要交代「我调用了工具」这类过程话术，直接给结论。",
].join("\n");

/** `--bare` 的提示词：与 v0.2 完全一致（无工具语义）。 */
const BARE_SYSTEM_PROMPT = [
	"你是「旁问」助手。用户正在一个进行中的会话里，插了一个侧面问题，需要你只根据这个会话已经出现过的内容来回答。",
	"",
	"规则：",
	"1. 只能依据下面给出的会话上下文回答。上下文里没有的，直接说不知道或没有提到过，不要推测、不要编。",
	"2. 你没有工具：不能读文件、不能跑命令、不能搜索。不要说要去看什么、去跑什么。",
	"3. 回答要短而直接。通常一两句话；确实需要列举时才用列表。",
	"4. 不要复述上下文，也不要用「根据上下文」这类开场白，直接给答案。",
	"5. 用与用户提问相同的语言回答。",
].join("\n");

/**
 * 取会话视图：优先官方 Session 对象（实时、零 IO），失败再读磁盘。
 *
 * 类型依据（来自 DSH 声明）：
 *   `Agent { readonly id: SessionId; readonly session: Session }`
 *   `Session { get id(): SessionId; snapshotEvents(): readonly SessionEvent[];
 *              ownEvents(): readonly SessionEvent[]; requestContext(): RequestContext | undefined }`
 * 事件形状与磁盘 JSONL 一致（`{ type, seq, time, data }`），所以 `buildTranscript` 两边通吃。
 */
async function readSession(agent) {
	const session = agent?.session;
	if (session !== undefined && session !== null) {
		try {
			const events =
				typeof session.snapshotEvents === "function"
					? Array.from(session.snapshotEvents() ?? [])
					: typeof session.ownEvents === "function"
						? Array.from(session.ownEvents() ?? [])
						: [];
			if (events.length > 0) {
				const id = String(session.id ?? agent?.id ?? "");
				let model = null;
				if (typeof session.requestContext === "function") {
					const rc = session.requestContext();
					if (rc !== undefined && rc !== null && typeof rc.provider === "string" && rc.provider !== "" && typeof rc.model === "string" && rc.model !== "") {
						model = { provider: rc.provider, model: rc.model };
					}
				}
				return { sessionId: id, via: "session", events, model };
			}
		} catch (error) {
			log(`session view failed, falling back to disk: ${String(error?.message ?? error)}`);
		}
	}

	// 兜底：磁盘会话文件（多帧 zstd）。字段名没有对外承诺，所以按可能性依次试。
	const candidates = [
		["agent.session.id", agent?.session?.id],
		["agent.id", agent?.id],
		["agent.sessionId", agent?.sessionId],
	];
	let id = "";
	let via = "none";
	for (const [label, value] of candidates) {
		if (typeof value === "string" && value !== "") {
			id = value;
			via = label;
			break;
		}
	}
	const found = await findSessionFile(id);
	return { sessionId: id, via: `${via}/file`, events: found !== null ? readSessionEvents(found.file) : [], model: null };
}

/** 一个 (provider, model) 对是否可用：两者都得是非空字符串。 */
function isRoute(value) {
	return value !== undefined && value !== null
		&& typeof value.provider === "string" && value.provider !== ""
		&& typeof value.model === "string" && value.model !== "";
}

/**
 * 旁问用哪个模型。优先级（**第一级是 2026-10-12 新加的**）：
 *
 *   0. `agent.options` —— 该 agent 实际在用的 provider/model，官方公开 API，零 IO、最权威；
 *   1. `session.requestContext()` —— 会话最近一次请求的路由（首轮之前是 undefined）；
 *   2. 会话事件里最近用过的（`request/context` / `request/header` / `model/selection`）；
 *   3. `findRecentModelSelection()` —— 磁盘兜底：从**别人的会话**借一个；
 *   4. `llm.listModels(provider)` —— 实时问 adapter。
 *
 * ⚠️ 为什么把 `agent.options` 提到第一级（实测证据）：
 * 第 3 级是按 mtime 扫磁盘、从**其他会话**借模型的，借到什么取决于当时磁盘上谁最新 ——
 * 同一份磁盘相隔几分钟跑，它给出过 `deepseek-official/deepseek-flash`，也给出过
 * `company/deepseek-v4.1-flash`。就是个时间相关的竞态来源。而 `agent.options` 在
 * 同一批实验里**两轮都稳定给出正确值**（`deepseek-official/deepseek-flash`），
 * 它才是"这个 agent 现在到底用什么"的权威答案。
 *
 * ⚠️ 最后一级**不能用 `listProviders()`**：它只返回 `{ id, name }`，**不含 models**
 * （实测真实宿主：9 个 provider 全是 `{"id":"gpt","name":"GPT"}` 这种形状）。
 * v0.2 的自研兜底分支读 `p.models / p.modelIds / p.catalog` 全是 undefined，
 * 于是循环空转后抛「找不到可用模型」—— 在**任何还没发过消息的新会话**里
 * 旁问都会直接失败。正路是 `llm.listModels(providerId)`（异步，返回带 id 的模型列表）。
 *
 * ⚠️ 也不要试图用 `listModels()` 校验模型"能不能用"：实测 `listModels(company)` 会
 * **列出** `glm-5.3-flash`，而上游账号组照样以 `not supported by any configured account
 * in this group` 拒绝它（404）。**清单里有 ≠ 真能用**，这种校验拦不住那类失败。
 *
 * @param {object} llm
 * @param {readonly object[]} events
 * @param {{provider:string,model:string}|null} fromSession
 * @param {{provider?:string,model?:string}|undefined} [fromAgent] - `agent.options`
 */
async function pickModel(llm, events, fromSession, fromAgent) {
	// 0 级：agent 自己的 options（最权威）。
	if (isRoute(fromAgent)) return { provider: fromAgent.provider, model: fromAgent.model };
	if (fromSession !== null) return fromSession;
	const fromEvents = extractModelSelection(events);
	if (fromEvents !== null) return fromEvents;
	const recent = await findRecentModelSelection();
	if (recent !== null) return recent;

	// —— 最后兜底：实时问 adapter 要模型列表。
	// 优先会话里最近真正用过的 provider，其次任意一个能列出模型的 provider。
	const preferred = extractProviderHint(events);
	let providers = [];
	try {
		providers = llm?.listProviders?.() ?? [];
	} catch {
		providers = [];
	}
	const ids = [];
	if (typeof preferred === "string" && preferred !== "") ids.push(preferred);
	for (const p of providers) {
		const id = typeof p === "string" ? p : p?.id ?? p?.name;
		if (typeof id === "string" && id !== "" && !ids.includes(id)) ids.push(id);
	}
	for (const id of ids) {
		if (typeof llm?.listModels !== "function") break;
		let models = [];
		try {
			models = await llm.listModels(id);
		} catch (error) {
			log(`listModels(${id}) failed: ${String(error?.message ?? error)}`);
			continue;
		}
		if (!Array.isArray(models) || models.length === 0) continue;
		const first = models[0];
		const model = typeof first === "string" ? first : first?.id ?? first?.name;
		if (typeof model === "string" && model !== "") return { provider: id, model };
	}
	throw new Error("找不到可用模型：请在任意会话里先发一条消息再旁问");
}

/** 会话里出现过的 provider 名（不要求同时有 model），给兜底取模型当优先线索。 */
function extractProviderHint(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		const ev = events[i];
		const d = ev?.data ?? {};
		const candidates =
			ev?.type === "request/context" ? [d.provider]
				: ev?.type === "request/header" ? [d.header?.config?.provider]
					: ev?.type === "model/selection" ? [d.provider, d.providerId, d.route]
						: [];
		for (const c of candidates) {
			if (typeof c === "string" && c !== "") return c;
		}
	}
	return null;
}

/**
 * 把轮次数组渲染成给模型看的上下文文本。
 * 工具与思考各带标签，和对话正文区分开 —— 模型要能一眼看出
 * "这是用户说的 / 这是我想的 / 这是工具返回的"。
 */
function renderContext(turns) {
	if (turns.length === 0) return "（当前会话还没有任何对话内容，或会话不可读。）";
	const parts = [];
	for (let i = 0; i < turns.length; i++) {
		const t = turns[i];
		const lines = [`#${i + 1} ${t.role === "user" ? "用户" : "助手"}：`];
		if (t.text !== "") lines.push(t.text);
		if (typeof t.reasoning === "string" && t.reasoning !== "") lines.push(`[当时在想] ${t.reasoning}`);
		if (Array.isArray(t.tools)) {
			for (const tool of t.tools) {
				lines.push(`[工具] ${tool.name}(${tool.args ?? ""})`);
				if (typeof tool.result === "string" && tool.result !== "") {
					lines.push(`[结果${tool.isError === true ? "·失败" : ""}] ${tool.result}`);
				} else if (tool.omitted === true) {
					lines.push("[结果·已省略（超出上下文预算）]");
				}
			}
		}
		parts.push(lines.join("\n"));
	}
	return parts.join("\n\n---\n\n");
}

/** 收集可用的只读工具 schema（按白名单过滤，且必须真在宿主可见工具里）。 */
function pickReadOnlyTools(tools, agent) {
	if (tools === undefined || tools === null) return [];
	let schemas = [];
	try {
		// DSH 0.3.0 removed tools.schemas(); the scoped list is tools.getAll(scope).
		if (typeof tools.getAll === "function") schemas = tools.getAll(agent) ?? [];
		else if (typeof tools.schemas === "function") schemas = tools.schemas(agent) ?? [];
		else return [];
	} catch (error) {
		log(`tools.getAll failed: ${String(error?.message ?? error)}`);
		return [];
	}
	const allowed = new Set(READ_ONLY_TOOLS);
	return schemas
		.filter(s => typeof s?.name === "string" && allowed.has(s.name))
		.map(s => ({ name: s.name, description: String(s.description ?? ""), parameters: s.parameters ?? { type: "object", properties: {} } }));
}

/** 把工具结果压成给模型看的一段文本（只取 text 块）。 */
function renderToolResult(result, limit) {
	const blocks = Array.isArray(result?.content) ? result.content : [];
	const text = blocks
		.filter(b => b?.type === "text" && typeof b.text === "string")
		.map(b => b.text)
		.join("\n")
		.trim();
	if (text === "") return result?.isError === true ? "（工具失败，无输出）" : "（无输出）";
	return text.length > limit ? text.slice(0, limit) + `\n…（已截断，完整 ${text.length} 字）` : text;
}

/** 把多行文本压成一行（日志与注解用）。 */
function oneLine(text) {
	return String(text).replace(/\s+/gu, " ").trim();
}

/**
 * 跑一次旁问：读会话 → 单轮请求（可带只读工具）→ 返回答案文本。
 *
 * mini loop 形状（**不复用 agent loop**；旁问要的是一次性的临时执行）：
 *   llm.stream({ tools }) → 收 `block-end` 的 tool-call 块 → `tools.execute(...)`
 *   → 结果作为 tool-role 消息回灌 → 再 stream，直到没有工具调用或撞到上限。
 *
 * 为什么手搓消息：`llm.stream` 是**单轮** API，多轮要自己维护 messages。
 * assistant 侧用 `{ type: 'tool-call', id, name, arguments }` 块、结果侧用
 * `{ role: 'tool', toolCallId }` 消息 —— 已核对两端 adapter 都吃这种形状：
 *   · deepseek：serialize() 把 tool 消息转成 `{ type:'tool_result', tool_use_id }`；
 *   · pi-ai：toPiContext() 转成 `{ role:'toolResult', toolCallId, toolName }`，
 *     toolName 由前一条 assistant 的 toolCall 块回填。
 *
 * @returns {Promise<{answer:string, usedTools:number, tools:readonly string[]}>}
 */
async function ask(llm, agent, question, options = {}) {
	const { sessionId, via, events, model } = await readSession(agent);
	const { turns, total, chars, toolTurns = 0, reasoningChars = 0 } = buildTranscript(events, TRANSCRIPT_LIMITS);
	// 模型选择：把 agent 自己的 options 传进去当第一优先（权威来源，见 pickModel 注释）。
	let agentOptions;
	try {
		agentOptions = agent?.options;
	} catch {
		agentOptions = undefined;
	}
	const picked = await pickModel(llm, events, model, agentOptions);

	// 工具面：软取 tools 服务（不在 inject 里，取不到就降级为纯上下文模式）。
	//
	// 取法优先级：插件自己的 ctx → agent.ctx。
	// 为什么优先插件 ctx：`apply(ctx)` 拿到的就是本插件的 context，一定存在；
	// 而 `agent.ctx` 是 agent 作用域 context（Agent 上通过模块增强声明提供，
	// 见 dsh-agent 的 runtime-types.ts），依赖 host 装配细节，作为兜底更稳。
	// 两者拿到的是同一个全局 ToolRuntime 单例，行为一致。
	let tools;
	if (options.bare !== true) {
		tools = options.tools;
		if (tools === undefined) {
			try {
				tools = options.ctx?.get?.("tools");
			} catch {
				tools = undefined;
			}
		}
		if (tools === undefined) {
			try {
				tools = agent?.ctx?.get?.("tools");
			} catch {
				tools = undefined;
			}
		}
	}
	const readOnly = tools === undefined || tools === null ? [] : pickReadOnlyTools(tools, agent);
	const useTools = readOnly.length > 0;

	log(
		`ask via=${via} session=${sessionId || "-"} events=${events.length} turns=${turns.length}/${total} chars=${chars}` +
		` toolTurns=${toolTurns} reasoningChars=${reasoningChars} model=${picked.provider}/${picked.model}` +
		` tools=${useTools ? readOnly.map(t => t.name).join(",") : "off"} bare=${options.bare === true}`,
	);

	const messages = [
		{ role: "system", content: [{ type: "text", text: useTools ? SYSTEM_PROMPT : BARE_SYSTEM_PROMPT }] },
		{
			role: "user",
			content: [
				{
					type: "text",
					text: `【当前会话上下文（共 ${turns.length} 条，从旧到新）】\n\n${renderContext(turns)}\n\n【旁问】\n${question}`,
				},
			],
		},
	];

	/** 默认不可取消；有调用方的 signal 就跟随（命令面会传）。 */
	const signal = options.signal ?? new AbortController().signal;
	let out = "";
	let calls = 0;
	let round = 0;
	let truncated = false;

	while (true) {
		out = "";
		const toolCalls = [];
		const streamOptions = {
			provider: picked.provider,
			model: picked.model,
			messages,
			...(useTools ? { tools: readOnly } : {}),
		};

		for await (const chunk of llm.stream(streamOptions)) {
			const t = chunk?.type;
			if (t === "text-delta") {
				out += chunk.text ?? chunk.delta ?? "";
			} else if (t === "block-end" && chunk?.block?.type === "tool-call") {
				// 单轮 API 不会替我们执行工具，只把模型要调的工具交回来。
				toolCalls.push(chunk.block);
			} else if (t === "finish" && chunk?.reason !== null && typeof chunk?.reason === "object" && chunk.reason.kind === "error") {
				// 模型失败是以 `finish.reason.kind === "error"` 回来的：既不抛异常、也不是 error chunk。
				throw new Error(String(chunk.reason.failure?.message ?? chunk.reason.message ?? "模型返回错误"));
			} else if (t === "error") {
				throw new Error(String(chunk.message ?? chunk.error ?? "stream error"));
			}
		}

		if (toolCalls.length === 0 || !useTools) break;
		if (round >= TOOL_LOOP.maxRounds || calls >= TOOL_LOOP.maxCalls) {
			truncated = true;
			break;
		}
		round += 1;

		// 模型这一轮的 tool-call 块必须原样回灌，否则 provider 侧配对不上。
		messages.push({
			role: "assistant",
			source: { kind: "model", provider: picked.provider, model: picked.model },
			content: toolCalls,
		});

		for (const call of toolCalls) {
			const name = String(call?.name ?? "");
			const argsText = oneLine(String(call?.arguments ?? "{}"));
			if (calls >= TOOL_LOOP.maxCalls) {
				truncated = true;
				messages.push({
					role: "tool",
					toolCallId: call.id,
					content: [{ type: "text", text: "（已达旁问的工具调用上限，未执行）" }],
					isError: true,
				});
				continue;
			}
			calls += 1;
			let parsed = {};
			try {
				parsed = JSON.parse(String(call?.arguments ?? "{}"));
			} catch {
				// 参数不是合法 JSON：交给工具自己报错，比自己编一条更有诊断价值。
				parsed = {};
			}
			// 白名单二次校验：模型可能编出白名单外的名字（提示词不是安全边界）。
			if (!READ_ONLY_TOOLS.includes(name)) {
				log(`tool call rejected (not read-only): ${name}`);
				messages.push({
					role: "tool",
					toolCallId: call.id,
					content: [{ type: "text", text: `工具 ${name} 不在旁问的只读白名单内，已拒绝。` }],
					isError: true,
				});
				continue;
			}
			log(`tool call name=${name} args=${argsText}`);
			try {
				// 走宿主的完整管线（审批询问 + 按 agent.session 的会话沙箱档位）。
				// 注意：默认预设是 danger-full-access + approval:never，那一档下
				// 宿主不询问也不限制 —— 白名单才是真正的防线，别把安全押在这里。
				const result = await tools.execute({
					callId: call.id,
					name,
					arguments: parsed,
					agent,
					signal,
				});
				messages.push({
					role: "tool",
					toolCallId: call.id,
					content: [{ type: "text", text: renderToolResult(result, TOOL_LOOP.resultChars) }],
					...(result?.isError === true ? { isError: true } : {}),
				});
			} catch (error) {
				log(`tool execute failed name=${name}: ${String(error?.message ?? error)}`);
				messages.push({
					role: "tool",
					toolCallId: call.id,
					content: [{ type: "text", text: `工具执行失败：${String(error?.message ?? error)}` }],
					isError: true,
				});
			}
		}
	}

	let answer = out.trim();
	if (answer === "" && truncated) answer = "（旁问达到了工具调用上限，没能给出结论；可以换个更具体的问题再试）";
	if (answer === "") throw new Error("模型没有返回内容");
	if (truncated) answer += "\n\n（注：旁问达到了工具调用上限，可能还有没查完的。）";
	return { answer, usedTools: calls, tools: readOnly.map(t => t.name) };
}

/**
 * 后台结算旁问：LLM 跑完后把结果以一条 `command/done` 事件（复用 executor 已落盘的
 * `command/run` 配对 id）追加进会话 —— UI 的命令流节点按 commandId 关联 start/update，
 * 事件到达即把节点 outcome 从「受理中」替换成答案。log-only 事件不进模型上下文，
 * 「不进历史 / 不打断当前轮」两条性质不变。
 *
 * 为什么不复用 handler 的返回值：命令面 `execute()` 会 await handler 完整跑完才结算，
 * 而 composer 的 SubmitMachine 对斜杠命令停在 `submitting` 相位直到结算回来 —— 同步
 * 等 LLM 会把输入框冻住整个流式时长。所以 handler 立即返回受理成功，答案走旁路。
 */
async function settleAside(llm, session, commandId, agent, question, options = {}) {
	const settle = (kind, text) => {
		try {
			session.append("command/done", { commandId, kind, ...(text === undefined ? {} : { text }) });
			log(`aside settled kind=${kind} commandId=${commandId}`);
		} catch (error) {
			log(`append command/done failed: ${String(error?.message ?? error)}`);
		}
	};
	try {
		const { answer, usedTools } = await ask(llm, agent, question, options);
		settle("success", answer);
		log(`aside answered usedTools=${usedTools}`);
	} catch (error) {
		settle("error", String(error?.message ?? error));
	}
}

export function apply(ctx) {
	const llm = ctx.llm;

	// 直接注册（与官方 goal / feedback 插件同形）。**不要把 register 放进 ctx.effect 的回调里**：
	// 那样注册时机取决于 effect 调度，可能晚于客户端启动时的那一次命令发现。
	// register 自己返回 disposer，拿在手里等卸载时摘掉即可。
	const dispose = ctx.commands.register({
		name: COMMAND_NAME,
		// 描述与原版措辞一致，只去掉「没有工具」这个**加了工具后已不成立**的断言。
		// 不新增「可用只读工具查证」这类你未要求的说明。
		description: "旁问：只根据当前会话回答，答案不进对话历史、不打断当前轮",
		input: { hint: "<问题>" },
		handler: async ({ agent, rawInput, commandId, signal }) => {
			// `--bare` = 退回纯上下文模式（v0.2 语义：不给工具，只依据会话里已出现过的内容）。
			const raw = String(rawInput ?? "").trim();
			const bare = /^--bare(?=\s|$)/u.test(raw);
			const question = bare ? raw.replace(/^--bare\s*/u, "").trim() : raw;
			if (question === "") {
				return { kind: "error", text: "用法：/btw <问题>（例如 /btw 刚才那个配置文件叫什么？）" };
			}
			if (llm === undefined || llm === null || typeof llm.stream !== "function") {
				return { kind: "error", text: "llm 服务不可用（未注入 llm）" };
			}
			const options = { bare, signal, ctx };
			// 立即受理：composer 的 submitting 相位马上解除，输入框不被 LLM 流时长冻住。
			// 答案由 settleAside 跑完后以 command/done 事件回流渲染。
			// 没有 session.append / commandId 的环境（headless、离线探针直调 definition）退回
			// 同步作答 —— 那里没有 UI 流节点，同步返回是唯一通道。
			const session = agent?.session;
			if (session !== undefined && session !== null && typeof session.append === "function" && typeof commandId === "string" && commandId !== "") {
				void settleAside(llm, session, commandId, agent, question, options);
				return { kind: "success", text: "旁问已受理，正在后台作答…" };
			}
			// 抛出的异常由命令面结算成 { kind: "error", text }，不必自己包一层。
			const { answer } = await ask(llm, agent, question, options);
			return { kind: "success", text: answer };
		},
	});
	log(`command /${COMMAND_NAME} registered; disposer=${typeof dispose}`);
	if (typeof dispose === "function") ctx.effect(() => dispose, "dsh-btw: command dispose");

	log(`host half mounted; command=/${COMMAND_NAME}`);
}
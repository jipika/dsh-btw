// dsh-btw — 会话读取（host 半边内部模块，**只读**）
//
// 落盘格式（0.2.0-rc.x 实测，与 dsh-writing-style 同源结论）：
//   $DSH_HOME/sessions/--<cwd 编码>--/<sessionId>/session.v4.jsonl.zstd
// 文件是**多帧 zstd 追加**（每个 flush 一帧，实测 1MB 文件 507 帧），
// 不能整体解压：必须扫 zstd magic `28 B5 2F FD` 切帧、逐帧解压再拼接，
// 否则只拿到第一帧（症状是"会话看起来是空的"）。
//
// 取五类事件（v0.3 起纳入工具与思考，实测盲区从 ~95% 降到可解释范围）：
//   · `user/message` 且 `data.source.kind === "user"`  → role user
//     （同一条 type 被真人输入 / 系统注入 / 子代理提示词 / 工具转述共用，
//      source.kind 才是宿主区分来源的字段）
//   · `assistant/message` 的 `content[].type === "text"` → role assistant
//   · `assistant/message` 的 `stream[].chunk` 里 `block-type === "reasoning"` 的
//     `block-end.block.text` → 思考摘要（**只取末尾 N 字**：实测思考体量是正文的 12 倍，
//     全量会挤爆预算；旁问要的是"当时在想什么"，不是逐字复现）
//   · `tool/call`           → 一行 `[工具] name(args 摘要)`
//   · `tool/result`         → `[结果] 正文`（**截断 + 标注省略字节**；实测占全库 91.8%，
//     全量塞进去会把对话正文挤没）
//
// 三类内容用**独立预算**（见 buildTranscript）：对话正文优先，工具与思考各自有上限，
// 谁都不挤谁 —— 这是"稍微问一点就不知道"的正面修法。
//
// 本模块不含任何写入路径。

const fs = process.getBuiltinModule("node:fs");
const fsp = process.getBuiltinModule("node:fs/promises");
const path = process.getBuiltinModule("node:path");
const os = process.getBuiltinModule("node:os");
const zlib = process.getBuiltinModule("node:zlib");

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/** 单文件读取上限：旁问不需要全量，超大会话直接放弃尾读。 */
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const SESSION_FILENAMES = ["session.v4.jsonl.zstd", "session.v3.jsonl.zstd"];

export function dshHome() {
	const env = process.env.DSH_HOME;
	return typeof env === "string" && env !== "" ? env : path.join(os.homedir(), ".dsh");
}

export function sessionsRoot() {
	return path.join(dshHome(), "sessions");
}

/**
 * cwd → 会话目录名。DSH 的编码规则（实测）：
 *   · 去掉前导 `/`，`/` 一律换 `-`，两端各补一个 `-`；
 *   · 非 ASCII 字符逐个转成 `~XXXX`（UTF-16 码元、大写 hex、补足 4 位）。
 */
export function encodeCwd(cwd) {
	const trimmed = String(cwd).replace(/^\/+/, "");
	let out = "";
	for (const ch of trimmed) {
		const code = ch.codePointAt(0) ?? 0;
		if (ch === "/") out += "-";
		else if (code < 0x20 || code > 0x7e) {
			for (let i = 0; i < ch.length; i++) out += "~" + ch.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0");
		} else out += ch;
	}
	return "--" + out + "--";
}

/** 把一个 session.vN.jsonl.zstd 解成事件数组（切帧 + 逐帧解压 + 拼 JSONL）。 */
export function readSessionEvents(file) {
	let buf;
	try {
		const st = fs.statSync(file);
		if (st.size > MAX_FILE_BYTES) return [];
		buf = fs.readFileSync(file);
	} catch {
		return [];
	}
	const offsets = [];
	let i = 0;
	while (true) {
		const k = buf.indexOf(ZSTD_MAGIC, i);
		if (k < 0) break;
		offsets.push(k);
		i = k + 4;
	}
	let text = "";
	for (let j = 0; j < offsets.length; j++) {
		const seg = buf.subarray(offsets[j], j + 1 < offsets.length ? offsets[j + 1] : buf.length);
		try {
			text += zlib.zstdDecompressSync(seg).toString("utf8");
		} catch {
			// 单帧坏掉不该让整个会话作废（切帧靠 magic 猜测，偶有伪命中）。
		}
	}
	const out = [];
	for (const line of text.split("\n")) {
		if (line === "") continue;
		try {
			out.push(JSON.parse(line));
		} catch {
			// 半行（正在写入的最后一帧）直接跳过。
		}
	}
	return out;
}

/**
 * 只按 sessionId 定位会话文件：不知道 cwd 也不影响
 * （sessionId 是 UUID，在 sessions 的各个工作区目录下唯一）。
 * @returns {Promise<{file:string,mtime:number,size:number,workspace:string,sessionId:string}|null>}
 */
export async function findSessionFile(sessionId, root = sessionsRoot()) {
	if (typeof sessionId !== "string" || sessionId === "") return null;
	let dirs;
	try {
		dirs = await fsp.readdir(root, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const d of dirs) {
		if (!d.isDirectory()) continue;
		for (const name of SESSION_FILENAMES) {
			const f = path.join(root, d.name, sessionId, name);
			try {
				const st = await fsp.stat(f);
				if (st.isFile()) return { file: f, mtime: st.mtimeMs, size: st.size, workspace: d.name, sessionId };
			} catch {
				// 换下一个候选名 / 下一个工作区
			}
		}
	}
	return null;
}

function joinTextBlocks(blocks) {
	if (!Array.isArray(blocks)) return "";
	const parts = [];
	for (const block of blocks) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.trim() !== "") parts.push(block.text);
	}
	return parts.join("\n").trim();
}

function clip(text, max) {
	if (!Number.isFinite(max) || max <= 0 || text.length <= max) return text;
	return text.slice(0, max) + `\n…（此处省略 ${text.length - max} 字）`;
}

/**
 * 从 `assistant/message` 的 stream 记录里取思考正文。
 *
 * 形状（实测 0.2.1-alpha.2）：
 *   `stream: [{ type: "chunk", time, chunk: { type: "block-end", index, block: { type: "reasoning", text } } }, …]`
 * 也兼容 `{ type: "reasoning-delta", text }` 这种直接形态（早期版本/其它 adapter）。
 *
 * **取末尾**：思考是"边想边写"，结论在最后；且实测体量极大（全库 5196 万字符 vs 正文 430 万）。
 */
export function extractReasoning(events, maxPerMessage = 600) {
	const out = [];
	for (const ev of events) {
		if (ev?.type !== "assistant/message") continue;
		const stream = ev?.data?.stream;
		if (!Array.isArray(stream)) continue;
		let text = "";
		for (const rec of stream) {
			const chunk = rec?.chunk ?? rec;
			if (chunk?.type === "reasoning-delta" && typeof chunk.text === "string") text += chunk.text;
			else if (chunk?.type === "block-end" && chunk?.block?.type === "reasoning" && typeof chunk.block.text === "string") text += chunk.block.text;
		}
		const trimmed = text.trim();
		if (trimmed === "") continue;
		out.push({
			text: tail(trimmed, maxPerMessage),
			omitted: Math.max(0, trimmed.length - maxPerMessage),
		});
	}
	return out;
}

/** 取末尾 max 字符（思考与长结果的取法一致：结论在后）。 */
function tail(text, max) {
	if (!Number.isFinite(max) || max <= 0 || text.length <= max) return text;
	return `…（省略前 ${text.length - max} 字）` + text.slice(text.length - max);
}

/**
 * 组装旁问上下文。**三类内容各自独立预算**：
 *
 *   1. 对话（user / assistant 正文）—— 主预算，从最新往回吃到 maxChars；
 *   2. 工具（tool/call + tool/result）—— 独立预算 maxToolChars，按"每轮一个新数组"挂在
 *      对应轮次上；最近的优先留全，老的截得更狠；
 *   3. 思考 —— 独立预算 maxReasoningChars，只留每条的末尾片段。
 *
 * 为什么分开：实测本机工具结果占会话总量 91.8%、思考占量更大，混在一个预算里
 * 会把"用户说了什么"挤没 —— 那正是原版旁问"稍微问一点就不知道"的成因。
 *
 * @returns {{turns:Array<{role:string,text:string,tools?:Array<{name:string,args:string,result?:string,isError?:boolean}>}>, total:number, chars:number, toolTurns:number, reasoningChars:number}}
 */
export function buildTranscript(events, options = {}) {
	const maxTurns = Number.isFinite(options.maxTurns) ? options.maxTurns : 60;
	const maxChars = Number.isFinite(options.maxChars) ? options.maxChars : 60000;
	const maxCharsPerTurn = Number.isFinite(options.maxCharsPerTurn) ? options.maxCharsPerTurn : 6000;
	// 兜底默认值必须与 lib/index.js 的 TRANSCRIPT_LIMITS 保持一致（那里有选择依据的完整表格）。
	const maxToolChars = Number.isFinite(options.maxToolChars) ? options.maxToolChars : 15000;
	const maxToolArgs = Number.isFinite(options.maxToolArgs) ? options.maxToolArgs : 180;
	const maxToolResultPerCall = Number.isFinite(options.maxToolResultPerCall) ? options.maxToolResultPerCall : 1500;
	const maxReasoningPerMessage = Number.isFinite(options.maxReasoningPerMessage) ? options.maxReasoningPerMessage : 600;
	const maxReasoningChars = Number.isFinite(options.maxReasoningChars) ? options.maxReasoningChars : 6000;

	// —— 第一遍：按事件顺序拼出对话轮次，工具调用挂在"当前所属的轮次"上。
	//    工具经常出现在一轮的末尾（assistant 只发 tool-call 没有正文），所以要允许
	//    挂到最近一条已存在的轮次上；开头的孤立工具则自建一条 assistant 轮。
	const all = [];
	/** callId → 该调用在 all 里的引用（用于回填结果）。 */
	const pendingCalls = new Map();

	const pushTool = (tool) => {
		let owner = all.length > 0 ? all[all.length - 1] : undefined;
		if (owner === undefined || owner.role !== "assistant") {
			owner = { role: "assistant", text: "", tools: [] };
			all.push(owner);
		}
		// 已存在的 assistant 轮可能还没有 tools 数组（v0.2 形状），按需建。
		if (!Array.isArray(owner.tools)) owner.tools = [];
		owner.tools.push(tool);
		return tool;
	};

	for (const ev of events) {
		if (ev?.type === "user/message") {
			if (ev?.data?.source?.kind !== "user") continue;
			const text = joinTextBlocks(ev?.data?.content);
			if (text !== "") all.push({ role: "user", text: clip(text, maxCharsPerTurn) });
		} else if (ev?.type === "assistant/message") {
			const text = joinTextBlocks(ev?.data?.message?.content);
			if (text !== "") all.push({ role: "assistant", text: clip(text, maxCharsPerTurn) });
		} else if (ev?.type === "tool/call") {
			const name = typeof ev?.data?.name === "string" ? ev.data.name : "?";
			const rawArgs = typeof ev?.data?.arguments === "string" ? ev.data.arguments : "";
			const tool = pushTool({ name, args: clip(oneLine(rawArgs), maxToolArgs) });
			const callId = ev?.data?.callId;
			if (typeof callId === "string" && callId !== "") pendingCalls.set(callId, tool);
		} else if (ev?.type === "tool/result") {
			const callId = ev?.data?.message?.toolCallId;
			const text = joinTextBlocks(ev?.data?.message?.content);
			const isError = ev?.data?.message?.isError === true;
			const target = typeof callId === "string" ? pendingCalls.get(callId) : undefined;
			const payload = clip(text, maxToolResultPerCall);
			if (target !== undefined) {
				target.result = payload;
				if (isError) target.isError = true;
			} else {
				// 结果找不到配对的调用（会话从中间截断）：仍然保留，改名标出来。
				pushTool({ name: "(结果)", args: "", result: payload, ...(isError ? { isError: true } : {}) });
			}
		}
	}

	// —— 第二遍：思考，按轮次顺序挂在后面（与对话轮次一一对应，缺的跳过）。
	const reasoning = extractReasoning(events, maxReasoningPerMessage);
	let reasoningIndex = 0;
	for (const t of all) {
		if (t.role !== "assistant") continue;
		const r = reasoning[reasoningIndex++];
		if (r !== undefined && r.text !== "") t.reasoning = r.text;
	}

	// —— 第三遍：从最新往回吃。对话正文、工具、思考三笔预算各自结算。
	//
	// 方向很关键：**最新的内容最完整**。旁问问的多半是"刚才那个"，
	// 所以先按对话预算挑出保留的轮次（从新往旧），再在这些轮次里
	// 从新往旧分配工具预算与思考预算；老的那头先降级成"名字 + 已省略"。
	const turns = [];
	let chars = 0;
	for (let i = all.length - 1; i >= 0; i--) {
		const t = all[i];
		if (turns.length >= maxTurns) break;
		const textLen = t.text.length;
		if (turns.length > 0 && chars + textLen > maxChars) break;
		turns.push(t);
		chars += textLen;
	}
	turns.reverse();

	let toolChars = 0;
	let reasoningChars = 0;
	/** 先按新→旧分配预算，把"给多少"记在每项上；再统一渲染，避免顺序错乱。 */
	const budgeted = [];
	for (let i = turns.length - 1; i >= 0; i--) {
		const t = turns[i];
		const entry = { role: t.role, text: t.text };

		// 思考：整条能装下就整条，装不下取末尾片段；完全没预算了就整条丢弃。
		if (typeof t.reasoning === "string" && t.reasoning !== "") {
			const room = maxReasoningChars - reasoningChars;
			if (room > 120) {
				const piece = t.reasoning.length <= room ? t.reasoning : tail(t.reasoning, room);
				entry.reasoning = piece;
				reasoningChars += piece.length;
			}
		}

		// 工具：同一个轮内也按"后发生的优先"分配。
		if (Array.isArray(t.tools) && t.tools.length > 0) {
			const kept = [];
			for (let k = t.tools.length - 1; k >= 0; k--) {
				const tool = t.tools[k];
				const argsLen = tool.args?.length ?? 0;
				const room = maxToolChars - toolChars - argsLen;
				if (room <= 0) {
					// 连入参都装不下：只留名字，明说省略。
					kept.push({ name: tool.name, args: "", omitted: true });
					continue;
				}
				const resultLen = tool.result?.length ?? 0;
				if (resultLen <= room) {
					kept.push({ ...tool });
					toolChars += argsLen + resultLen;
				} else if (room > 200) {
					const piece = clip(tool.result, room);
					kept.push({ ...tool, result: piece });
					toolChars += argsLen + piece.length;
				} else {
					kept.push({ ...tool, result: undefined, omitted: true });
					toolChars += argsLen;
				}
			}
			kept.reverse();
			if (kept.some(tool => tool.result !== undefined || tool.args !== "")) entry.tools = kept;
			else if (kept.length > 0) entry.tools = kept;
		}
		budgeted.push(entry);
	}
	budgeted.reverse();
	return {
		turns: budgeted,
		total: all.length,
		chars,
		toolTurns: budgeted.filter(t => Array.isArray(t.tools)).length,
		reasoningChars: budgeted.reduce((sum, t) => sum + (t.reasoning?.length ?? 0), 0),
	};
}

/** 把多行文本压成一行（工具入参是 JSON，压平更好读，也省预算）。 */
function oneLine(text) {
	return text.replace(/\s+/gu, " ").trim();
}

/**
 * 会话最近一次真正在用的模型（旁问默认跟随它）。
 *
 * 三个来源，倒序取最近一条能同时给出 provider + model 的：
 *   · `request/context` —— 每个请求都写，最可靠（实测 {provider, model, contextWindow}）
 *   · `request/header`  —— 兜底，路径是 data.header.config.{provider,model}
 *   · `model/selection` —— 用户显式切换模型时才写
 */
export function extractModelSelection(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		const ev = events[i];
		const t = ev?.type;
		const d = ev?.data ?? {};
		let provider;
		let model;
		if (t === "request/context") {
			provider = d.provider;
			model = d.model;
		} else if (t === "request/header") {
			provider = d.header?.config?.provider;
			model = d.header?.config?.model;
		} else if (t === "model/selection") {
			provider = d.provider ?? d.providerId ?? d.route;
			model = d.model ?? d.modelId;
		} else continue;
		if (typeof provider === "string" && provider !== "" && typeof model === "string" && model !== "") {
			return { provider, model };
		}
	}
	return null;
}

/** 会话标题（浮层上显示"在问哪个会话"）。 */
export function extractTitle(events) {
	let title = "";
	for (const ev of events) {
		if (ev?.type !== "session/title") continue;
		const t = ev?.data?.title ?? ev?.data?.text;
		if (typeof t === "string" && t.trim() !== "") title = t.trim();
	}
	return title;
}

/** 按 mtime 列出最近的会话文件（只用于"借一个默认模型"）。 */
export async function listRecentSessionFiles(root = sessionsRoot(), limit = 16) {
	const out = [];
	let dirs;
	try {
		dirs = await fsp.readdir(root, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const d of dirs) {
		if (!d.isDirectory()) continue;
		let subs;
		try {
			subs = await fsp.readdir(path.join(root, d.name), { withFileTypes: true });
		} catch {
			continue;
		}
		for (const s of subs) {
			if (!s.isDirectory()) continue;
			for (const name of SESSION_FILENAMES) {
				const f = path.join(root, d.name, s.name, name);
				try {
					const st = await fsp.stat(f);
					if (st.isFile()) {
						out.push({ file: f, mtime: st.mtimeMs, size: st.size, workspace: d.name, sessionId: s.name });
						break;
					}
				} catch {
					// 换下一个候选名
				}
			}
		}
	}
	out.sort((a, b) => b.mtime - a.mtime);
	return out.slice(0, limit);
}

/**
 * 往前翻最近用过的会话，借一个 provider/model。
 * 场景：在一个**还没发过消息**的新会话里旁问 —— 它自己没有 `request/context`，
 * 光靠 `listProviders()` 只会拿到 provider 名、拿不到模型（实测回落到
 * `provider="gpt" model=""` → `UNKNOWN_MODEL`）。用户日常在用的那个模型最靠谱。
 */
export async function findRecentModelSelection(root = sessionsRoot(), limit = 16) {
	for (const item of await listRecentSessionFiles(root, limit)) {
		const model = extractModelSelection(readSessionEvents(item.file));
		if (model !== null) return model;
	}
	return null;
}

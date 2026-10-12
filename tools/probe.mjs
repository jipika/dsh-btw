// dsh-btw v0.3 离线探针：直调命令 definition，覆盖 mini loop 各分支。
// 不启动真实宿主，不联网，不写会话。
import { apply } from "../lib/index.js";
import { buildTranscript, extractReasoning } from "../lib/transcript.js";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
	if (cond) { pass++; console.log(`  ✓ ${name}`); }
	else { fail++; console.log(`  ✗ ${name} ${detail}`); }
};
const section = (t) => console.log(`\n=== ${t} ===`);

// —— 假宿主 ——
function makeCtx(llm) {
	const captured = {};
	const ctx = {
		llm,
		commands: { register(def) { captured.def = def; return () => {}; } },
		effect() {},
		on() {},
	};
	apply(ctx);
	return captured.def;
}

/** 假会话：返回固定事件。 */
function makeAgent(events, opts = {}) {
	const appended = [];
	return {
		agent: {
			id: "session-probe",
			session: {
				id: "session-probe",
				snapshotEvents() { return events; },
				requestContext() { return { provider: "probe", model: "probe-model" }; },
				append(type, data) { appended.push({ type, data }); },
			},
			ctx: opts.ctx,
		},
		appended,
	};
}

/** 造一段含工具与思考的会话事件。 */
function sampleEvents() {
	return [
		{ type: "user/message", seq: 1, data: { source: { kind: "user" }, content: [{ type: "text", text: "读一下 /tmp/a.md" }] } },
		{
			type: "assistant/message", seq: 2, data: {
				message: { role: "assistant", content: [{ type: "text", text: "好的，我看一下" }] },
				stream: [
					{ type: "chunk", chunk: { type: "block-start", blockType: "reasoning" } },
					{ type: "chunk", chunk: { type: "block-end", block: { type: "reasoning", text: "先确认路径……结论是文件不存在" } } },
				],
			},
		},
		{ type: "tool/call", seq: 3, data: { turn: 1, step: 1, callId: "call_a", name: "read", arguments: '{"file_path":"/tmp/a.md"}' } },
		{ type: "tool/result", seq: 4, data: { turn: 1, step: 1, message: { role: "tool", toolCallId: "call_a", content: [{ type: "text", text: "ENOENT: no such file" }] } } },
		{ type: "user/message", seq: 5, data: { source: { kind: "user" }, content: [{ type: "text", text: "那 /tmp/b.md 呢" }] } },
		{ type: "assistant/message", seq: 6, data: { message: { role: "assistant", content: [{ type: "text", text: "b.md 存在" }] }, stream: [] } },
		// 注入消息应被过滤
		{ type: "user/message", seq: 7, data: { source: { kind: "system" }, content: [{ type: "text", text: "系统注入" }] } },
	];
}

// ============ 1. buildTranscript：纳料与独立预算 ============
section("buildTranscript：工具与思考进上下文");
{
	const { turns, toolTurns, reasoningChars } = buildTranscript(sampleEvents(), {});
	ok("工具轮数 = 1", toolTurns === 1, `got ${toolTurns}`);
	ok("思考字符 > 0", reasoningChars > 0, `got ${reasoningChars}`);
	const allTools = turns.flatMap(t => t.tools ?? []);
	ok("工具调用名 = read", allTools[0]?.name === "read", JSON.stringify(allTools[0]));
	ok("工具结果已回填到调用上", allTools[0]?.result === "ENOENT: no such file", JSON.stringify(allTools[0]));
	ok("系统注入的消息被过滤", !JSON.stringify(turns).includes("系统注入"));
	ok("思考挂在助手轮上", turns.some(t => typeof t.reasoning === "string" && t.reasoning.includes("结论是文件不存在")));
}
{
	// 预算：工具结果被截断，但不挤占对话正文
	const many = [];
	for (let i = 0; i < 200; i++) {
		many.push({ type: "user/message", seq: i * 3 + 1, data: { source: { kind: "user" }, content: [{ type: "text", text: `问题 ${i}` }] } });
		many.push({ type: "tool/call", seq: i * 3 + 2, data: { callId: `c${i}`, name: "read", arguments: `{"file_path":"/tmp/f${i}"}` } });
		many.push({ type: "tool/result", seq: i * 3 + 3, data: { message: { role: "tool", toolCallId: `c${i}`, content: [{ type: "text", text: "X".repeat(5000) }] } } });
	}
	// 预算：工具结果被截断，但不挤占对话正文。
	//
	// 口径说明（别把下面这条断言读成"放宽阈值"）：
	//   · BUDGET 是本次显式传入的 maxToolChars，与插件默认值（40000）无关 —— 这里测的是
	//     "给定预算时会不会超"，不是"默认值是多少"；
	//   · SLACK 是**总字符余量**：分配按每条"入参 + 结果"逐个累加，最后一个装得下的条目
	//     可能让总和略微越过整数边界（浮点式边界 + titleText 计数口径），故留 2000 字符余量。
	//     它**不是**单条结果的余量 —— 单条上限由 maxToolResultPerCall 独立约束（见下一条断言）。
	const BUDGET = 24000;
	const SLACK = 2000;
	const r = buildTranscript(many, { maxToolChars: BUDGET, maxToolResultPerCall: 1500 });
	const toolChars = r.turns.flatMap(t => t.tools ?? []).reduce((s, t) => s + (t.args?.length ?? 0) + (t.result?.length ?? 0), 0);
	ok(`工具总量不超预算（总字符余量 ${SLACK}）`, toolChars <= BUDGET + SLACK, `got ${toolChars}`);
	ok("单条结果不超 maxToolResultPerCall（独立于总量）", r.turns.flatMap(t => t.tools ?? []).every(t => (t.result?.length ?? 0) <= 1500 + 60), "");
	ok("对话正文仍在", r.turns.some(t => t.role === "user" && /问题 19\d/.test(t.text)));
}
{
	// 回归（2026-10-12 收紧 maxToolChars 40000→15000 时要求的一条）：
	// 收紧总量会让**旧的**工具返回更早退化成占位，但**最近那条长返回必须仍被完整保留** ——
	// 否则就是"为了快把最该看的东西砍了"，那是不可接受的退化。
	// 依据：四方案对比里"每条保底片段"之所以被否，正是因为完整保留数掉到 0。
	const events = [];
	const N = 40;
	for (let i = 0; i < N; i++) {
		events.push({ type: "user/message", seq: i * 3, data: { source: { kind: "user" }, content: [{ type: "text", text: `问 ${i}` }] } });
		events.push({ type: "tool/call", seq: i * 3 + 1, data: { callId: `k${i}`, name: "read", arguments: `{"file_path":"/tmp/g${i}"}` } });
		// 每条结果 1200 字（小于单条上限 1500，因此"完整保留"是可判定的）
		events.push({ type: "tool/result", seq: i * 3 + 2, data: { message: { role: "tool", toolCallId: `k${i}`, content: [{ type: "text", text: `R${i}-`.padEnd(1200, "y") }] } } });
	}
	const r = buildTranscript(events, { maxToolChars: 15000, maxToolArgs: 180, maxToolResultPerCall: 1500 });
	const flat = r.turns.flatMap(t => t.tools ?? []);
	const withRes = flat.filter(x => typeof x.result === "string");
	ok("收紧后总量仍不超预算（余量 2000）", flat.reduce((s, x) => s + (x.args?.length ?? 0) + (x.result?.length ?? 0), 0) <= 15000 + 2000);
	ok("最近那条长返回被完整保留（未被削成片段）", withRes.length > 0 && withRes[withRes.length - 1].result.length >= 1190, `末条结果 ${withRes[withRes.length - 1]?.result?.length ?? 0} 字`);
	ok("最旧的那批退化成占位（这是收紧的预期代价）", flat.length > 0 && typeof flat[0].result !== "string", JSON.stringify(flat[0]));
	ok("最近一条的内容可辨认（能读出是第几条）", /^R39-/.test(String(withRes[withRes.length - 1]?.result ?? "")), String(withRes[withRes.length - 1]?.result ?? "").slice(0, 20));
}
{
	const r = buildTranscript(sampleEvents(), {});
	ok("extractReasoning 直接可用", extractReasoning(sampleEvents(), 100).length === 1);
	ok("reasoning 取末尾（超长时）", (() => {
		const long = [{ type: "assistant/message", data: { message: { content: [] }, stream: [{ type: "chunk", chunk: { type: "block-end", block: { type: "reasoning", text: "A".repeat(5000) + "尾巴" } } }] } }];
		const out = extractReasoning(long, 12)[0];
		// 取末尾 12 字 → "AAAA…AA尾巴"；omitted = 5002 - 12 = 4990
		return out.text.endsWith("尾巴") && out.omitted === 4990;
	})(), JSON.stringify(extractReasoning([{ type: "assistant/message", data: { message: { content: [] }, stream: [{ type: "chunk", chunk: { type: "block-end", block: { type: "reasoning", text: "A".repeat(5000) + "尾巴" } } }] } }], 12)[0]));
}

// ============ 2. handler：空问题 / --bare 解析 ============
section("handler：输入解析");
{
	const def = makeCtx({ stream: async function* () {} });
	const { agent } = makeAgent(sampleEvents());
	const r = await def.handler({ agent, rawInput: "   ", commandId: "", signal: new AbortController().signal });
	ok("空问题 → error", r.kind === "error", JSON.stringify(r));
	// 这条断言原写的是「用法提示含 --bare」——那是越权产物：用户只要求加工具，
	// 没要求把任何开关写进提示。反过来断言提示**不含**内部的 --bare 开关。
	ok("用法提示不暴露内部开关（界面只显示 <问题>）", !String(r.text).includes("--bare"), r.text);
}
{
	let seen = null;
	const llm = { stream: async function* (o) { seen = o; yield { type: "text-delta", text: "答" }; } };
	const def = makeCtx(llm);
	const { agent } = makeAgent(sampleEvents());
	const r = await def.handler({ agent, rawInput: "--bare 这是问题", commandId: "", signal: new AbortController().signal });
	ok("--bare 成功", r.kind === "success", JSON.stringify(r));
	ok("--bare 不带 tools", seen.tools === undefined, JSON.stringify(Object.keys(seen)));
	ok("--bare 用无工具提示词", seen.messages[0].content[0].text.includes("你没有工具"), seen.messages[0].content[0].text.slice(0, 40));
	ok("--bare 问题已剥离前缀", seen.messages[1].content[0].text.endsWith("这是问题"), seen.messages[1].content[0].text.slice(-20));
}
{
	// 无 tools 服务 → 自动降级
	let seen = null;
	const llm = { stream: async function* (o) { seen = o; yield { type: "text-delta", text: "答" }; } };
	const def = makeCtx(llm);
	const { agent } = makeAgent(sampleEvents(), { ctx: { get: () => undefined } });
	const r = await def.handler({ agent, rawInput: "普通问题", commandId: "", signal: new AbortController().signal });
	ok("无 tools 服务仍成功", r.kind === "success", JSON.stringify(r));
	ok("无 tools 服务 → 不给 tools", seen.tools === undefined);
	ok("上下文含工具痕迹", seen.messages[1].content[0].text.includes("[工具] read"), "");
	ok("上下文含思考痕迹", seen.messages[1].content[0].text.includes("[当时在想]"), "");
}

// ============ 3. mini loop ============
section("mini loop：工具调用 → 结果回灌 → 收尾");
{
	const streams = [];
	const executed = [];
	const tools = {
		schemas: () => [
			{ name: "read", description: "读文件", parameters: { type: "object" } },
			{ name: "bash", description: "跑命令", parameters: { type: "object" } },
			{ name: "edit", description: "改文件", parameters: { type: "object" } },
		],
		execute: async (exec) => { executed.push(exec); return { isError: false, value: null, content: [{ type: "text", text: "文件内容：hello" }] }; },
	};
	const llm = {
		stream: async function* (o) {
			streams.push(o);
			if (streams.length === 1) {
				yield { type: "block-end", index: 0, block: { type: "tool-call", id: "c1", name: "read", arguments: '{"file_path":"/tmp/x"}' } };
				yield { type: "finish", reason: { kind: "tool-calls" } };
			} else {
				yield { type: "text-delta", text: "答案是 hello" };
				yield { type: "finish", reason: { kind: "stop" } };
			}
		},
	};
	const def = makeCtx(llm);
	const { agent } = makeAgent(sampleEvents(), { ctx: { get: (n) => (n === "tools" ? tools : undefined) } });
	const r = await def.handler({ agent, rawInput: "文件里是什么", commandId: "", signal: new AbortController().signal });
	ok("最终成功", r.kind === "success", JSON.stringify(r));
	ok("答案来自第二轮", r.text === "答案是 hello", r.text);
	ok("执行了 1 次工具", executed.length === 1, `got ${executed.length}`);
	ok("工具名正确", executed[0]?.name === "read");
	ok("参数已解析为对象", executed[0]?.arguments?.file_path === "/tmp/x", JSON.stringify(executed[0]?.arguments));
	ok("传了 agent（权限管线用）", executed[0]?.agent !== undefined);
	ok("第一轮给的只读 schema = 白名单命中的那 1 个(read)", Array.isArray(streams[0].tools) && streams[0].tools.length === 1 && streams[0].tools[0].name === "read", JSON.stringify(streams[0].tools?.map(t => t.name)));
	ok("白名单剔除了 bash/edit", streams[0].tools.every(t => t.name !== "bash" && t.name !== "edit"));
	ok("第二轮 messages 含 assistant(tool-call)", streams[1].messages.some(m => m.role === "assistant" && Array.isArray(m.content) && m.content[0]?.type === "tool-call"));
	ok("第二轮 messages 含 tool 结果且 id 配对", streams[1].messages.some(m => m.role === "tool" && m.toolCallId === "c1" && m.content[0].text.includes("hello")));
	ok("第二轮仍带工具（允许多轮）", Array.isArray(streams[1].tools));
}
{
	// 模型编出白名单外的工具名 → 拒绝
	const executed = [];
	const tools = {
		schemas: () => [{ name: "read", description: "读", parameters: { type: "object" } }],
		execute: async (e) => { executed.push(e); return { isError: false, value: null, content: [{ type: "text", text: "x" }] }; },
	};
	let round = 0;
	const llm = {
		stream: async function* () {
			round++;
			if (round === 1) yield { type: "block-end", block: { type: "tool-call", id: "c9", name: "bash", arguments: '{"command":"rm -rf /"}' } };
			else yield { type: "text-delta", text: "没做" };
		},
	};
	const def = makeCtx(llm);
	const { agent } = makeAgent(sampleEvents(), { ctx: { get: () => tools } });
	const r = await def.handler({ agent, rawInput: "清空磁盘", commandId: "", signal: new AbortController().signal });
	ok("拒绝后仍成功收尾", r.kind === "success", JSON.stringify(r));
	ok("非白名单工具未被执行", executed.length === 0, `got ${executed.length}`);
}
{
	// 工具执行抛错 → 转 isError 回灌，不炸掉旁问
	const tools = {
		schemas: () => [{ name: "read", description: "读", parameters: { type: "object" } }],
		execute: async () => { throw new Error("permission denied"); },
	};
	let round = 0;
	const seen = [];
	const llm = {
		stream: async function* (o) { round++; seen.push(o); yield { type: "text-delta", text: round === 1 ? "" : "读不了" }; },
	};
	const def = makeCtx(llm);
	const { agent } = makeAgent(sampleEvents(), { ctx: { get: () => tools } });
	// 第一轮必须给出工具调用才会进 loop
	const llm2 = {
		stream: async function* (o) {
			seen.push(o);
			if (seen.length === 1) yield { type: "block-end", block: { type: "tool-call", id: "c7", name: "read", arguments: "{}" } };
			else yield { type: "text-delta", text: "读不了" };
		},
	};
	const def2 = makeCtx(llm2);
	const r = await def2.handler({ agent, rawInput: "读文件", commandId: "", signal: new AbortController().signal });
	ok("工具抛错不炸掉旁问", r.kind === "success", JSON.stringify(r));
	ok("错误以 isError 回灌", seen[1].messages.some(m => m.role === "tool" && m.isError === true && /permission denied/.test(m.content[0].text)));
}
{
	// 撞上限：模型一直要调工具
	const tools = {
		schemas: () => [{ name: "read", description: "读", parameters: { type: "object" } }],
		execute: async () => ({ isError: false, value: null, content: [{ type: "text", text: "x" }] }),
	};
	let n = 0;
	const llm = { stream: async function* () { n++; yield { type: "block-end", block: { type: "tool-call", id: `c${n}`, name: "read", arguments: "{}" } }; } };
	const def = makeCtx(llm);
	const { agent } = makeAgent(sampleEvents(), { ctx: { get: () => tools } });
	const r = await def.handler({ agent, rawInput: "一直读", commandId: "", signal: new AbortController().signal });
	ok("撞上限仍返回 success", r.kind === "success", JSON.stringify(r));
	ok("提示达到上限", String(r.text).includes("上限"), r.text);
	ok("轮数受限（<= maxRounds+1 次 stream）", n <= 5, `got ${n}`);
}

// ============ 4. 失败路径 ============
section("失败路径");
{
	const llm = { stream: async function* () { yield { type: "finish", reason: { kind: "error", failure: { message: "boom" } } }; } };
	const def = makeCtx(llm);
	const { agent } = makeAgent(sampleEvents());
	let threw = null;
	try { await def.handler({ agent, rawInput: "问", commandId: "", signal: new AbortController().signal }); } catch (e) { threw = e; }
	ok("finish.reason.kind=error 会抛出", threw !== null && /boom/.test(String(threw?.message)), String(threw?.message));
}
{
	// 有 commandId + session.append → 走后台结算路径
	const llm = { stream: async function* () { yield { type: "text-delta", text: "后台答案" }; } };
	const def = makeCtx(llm);
	const { agent, appended } = makeAgent(sampleEvents());
	const r = await def.handler({ agent, rawInput: "问", commandId: "cmd-1", signal: new AbortController().signal });
	ok("立即受理（composer 解冻）", r.kind === "success" && r.text.includes("受理"), JSON.stringify(r));
	await new Promise(res => setTimeout(res, 60));
	const done = appended.find(a => a.type === "command/done");
	ok("后台落了 command/done", done !== undefined);
	ok("commandId 复用", done?.data?.commandId === "cmd-1");
	ok("答案正确回流", done?.data?.text === "后台答案", JSON.stringify(done?.data));
}

console.log(`\n${"=".repeat(40)}\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);

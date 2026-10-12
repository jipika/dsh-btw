// 针对 pickModel 的三个分支 + 新发现的 listModels 兜底 bug 的离线用例。
import { apply } from "../lib/index.js";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
	if (cond) { pass++; console.log(`  ✓ ${name}`); }
	else { fail++; console.log(`  ✗ ${name} ${detail}`); }
};

function makeCtx(llm) {
	const captured = {};
	apply({ llm, commands: { register(d) { captured.def = d; return () => {}; } }, effect() {} });
	return captured.def;
}
function makeAgent(events, opts = {}) {
	const appended = [];
	return {
		agent: {
			id: "session-model-probe",
			session: { id: "session-model-probe", snapshotEvents: () => events, requestContext: () => opts.rc ?? undefined, append: (t, d) => appended.push({ type: t, data: d }) },
			ctx: opts.ctx,
			options: opts.options,
		},
		appended,
	};
}

/**
 * 单条事件：readSession 只在 `events.length > 0` 时才采用 session 视图
 * （否则绕过 `requestContext()` 直接走磁盘兜底）—— 所以凡是要验证
 * 「第 1 级 requestContext」的用例，都必须至少给一条事件。
 */
const ONE_EVENT = [{ type: "permission/preset", seq: 0, time: Date.now(), data: { preset: "x" } }];

console.log("=== pickModel：agent.options 是第一优先（2026-10-12 新加）===");
{
	// 依据：磁盘兜底（第 3 级）按 mtime 从别人会话借模型，同一份磁盘几分钟内给过两个不同答案；
	// agent.options 才是"这个 agent 现在用什么"的权威来源，所以必须压过后面所有级别。
	// 这里给一个**明显的** agent.options，同时让后三级也各有值，验证谁赢。
	let seen = null;
	const llm = {
		listProviders: () => [{ id: "company", name: "Company" }, { id: "deepseek-official", name: "DS" }],
		listModels: async () => [{ id: "company-default-model" }],
		stream: async function* (o) { seen = o; yield { type: "text-delta", text: "答" }; },
	};
	const def = makeCtx(llm);
	// rc 也给值（第 1 级），options 也给值（第 0 级）→ 应取 options
	const { agent } = makeAgent([], {
		rc: { provider: "company", model: "glm-5.3-flash" },
		options: { provider: "deepseek-official", model: "deepseek-flash" },
		ctx: { get: () => undefined },
	});
	const r = await def.handler({ agent, rawInput: "问", commandId: "", signal: new AbortController().signal });
	ok("handler 成功", r.kind === "success", JSON.stringify(r));
	ok("取的是 agent.options（压过 requestContext）",
		seen?.provider === "deepseek-official" && seen?.model === "deepseek-flash",
		JSON.stringify({ p: seen?.provider, m: seen?.model }));
}
{
	// 隔离磁盘兜底（第 3 级）：DSH_HOME 指向空目录，否则第 3 级会抢先返回真磁盘上的模型，
	// 把这两条断言变成"在测磁盘"而不是"在测回退"。
	const fs = process.getBuiltinModule("node:fs");
	const os = process.getBuiltinModule("node:os");
	const path = process.getBuiltinModule("node:path");
	const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "btw-fallback-home-"));
	fs.mkdirSync(path.join(emptyHome, "sessions"), { recursive: true });
	const saved = process.env.DSH_HOME;
	process.env.DSH_HOME = emptyHome;

	// agent.options 不完整（缺 model）时，必须回退到下一级，而不是拿半个路由发请求。
	let seen = null;
	const llm = { stream: async function* (o) { seen = o; yield { type: "text-delta", text: "答" }; } };
	const def = makeCtx(llm);
	const { agent } = makeAgent(ONE_EVENT, {
		rc: { provider: "company", model: "glm-5.3-flash" },
		options: { provider: "deepseek-official" },   // 缺 model
		ctx: { get: () => undefined },
	});
	await def.handler({ agent, rawInput: "问", commandId: "", signal: new AbortController().signal });
	ok("options 缺 model 时回退到 requestContext", seen?.provider === "company" && seen?.model === "glm-5.3-flash", JSON.stringify({ p: seen?.provider, m: seen?.model }));

	// 完全没有 options（老宿主/其他调用方）也要照常工作。
	let seen2 = null;
	const llm2 = { stream: async function* (o) { seen2 = o; yield { type: "text-delta", text: "答" }; } };
	const def2 = makeCtx(llm2);
	const { agent: agent2 } = makeAgent(ONE_EVENT, { rc: { provider: "p", model: "m" }, options: undefined, ctx: { get: () => undefined } });
	const r2 = await def2.handler({ agent: agent2, rawInput: "问", commandId: "", signal: new AbortController().signal });
	ok("无 options 时照常工作", r2.kind === "success" && seen2?.provider === "p" && seen2?.model === "m", JSON.stringify({ p: seen2?.provider, m: seen2?.model }));

	// options 存在但两侧都为空 → 同样要回退（而不是拿空路由发请求）
	let seen3 = null;
	const llm3 = { stream: async function* (o) { seen3 = o; yield { type: "text-delta", text: "答" }; } };
	const def3 = makeCtx(llm3);
	const { agent: agent3 } = makeAgent(ONE_EVENT, { rc: { provider: "p3", model: "m3" }, options: { provider: "", model: "" }, ctx: { get: () => undefined } });
	await def3.handler({ agent: agent3, rawInput: "问", commandId: "", signal: new AbortController().signal });
	ok("options 两侧皆空时回退", seen3?.provider === "p3", JSON.stringify({ p: seen3?.provider }));

	if (saved === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved;
	fs.rmSync(emptyHome, { recursive: true, force: true });
}

console.log("=== pickModel：listModels 兜底（v0.2 的真 bug）===");
{
	// 隔离磁盘兜底：把 DSH_HOME 指向空目录，这样 findRecentModelSelection 必然返回 null，
	// 才能真正走到 listModels 那一级。
	const fs = process.getBuiltinModule("node:fs");
	const os = process.getBuiltinModule("node:os");
	const path = process.getBuiltinModule("node:path");
	const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "btw-empty-home-"));
	fs.mkdirSync(path.join(emptyHome, "sessions"), { recursive: true });
	const saved = process.env.DSH_HOME;
	process.env.DSH_HOME = emptyHome;

	const calls = [];
	const llm = {
		listProviders: () => [{ id: "gpt", name: "GPT" }, { id: "deepseek-official", name: "DeepSeek" }],
		listModels: async (id) => {
			calls.push(id);
			if (id === "gpt") throw new Error("no adapter registered");
			return [{ provider: id, id: "deepseek-flash", name: "Flash" }];
		},
		stream: async function* (o) { globalThis.__seen = o; yield { type: "text-delta", text: "答" }; },
	};
	const def = makeCtx(llm);
	const { agent } = makeAgent([], { rc: undefined, ctx: { get: () => undefined } });
	const r = await def.handler({ agent, rawInput: "问一句", commandId: "", signal: new AbortController().signal });
	ok("兜底仍能给出答案（没抛「找不到可用模型」）", r.kind === "success", JSON.stringify(r));
	const seen = globalThis.__seen;
	ok("模型来自 listModels（不是 listProviders 的空转）", typeof seen === "object" && seen !== null && seen.provider === "deepseek-official" && seen.model === "deepseek-flash", JSON.stringify(seen && { p: seen.provider, m: seen.model }));
	ok("跳过了列不出模型的 provider", calls.includes("gpt") && calls.includes("deepseek-official"), calls.join(","));

	// 全列不出 → 才该抛错
	const llm2 = { listProviders: () => [{ id: "a", name: "A" }], listModels: async () => { throw new Error("nope"); }, stream: async function* () { yield { type: "text-delta", text: "x" }; } };
	const def2 = makeCtx(llm2);
	const { agent: agent2 } = makeAgent([], { rc: undefined, ctx: { get: () => undefined } });
	let threw = null;
	try { await def2.handler({ agent: agent2, rawInput: "问", commandId: "", signal: new AbortController().signal }); } catch (e) { threw = e; }
	ok("全列不出模型时才抛错", threw !== null && /找不到可用模型/.test(String(threw.message)), String(threw?.message));

	if (saved === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved;
	fs.rmSync(emptyHome, { recursive: true, force: true });
}

console.log("\n=== 工具面：ctx 传递优先级 ===");
{
	const tools = {
		schemas: () => [{ name: "read", description: "读", parameters: { type: "object" } }],
		execute: async () => ({ isError: false, value: null, content: [{ type: "text", text: "OK" }] }),
	};
	let seen = null;
	const llm = { stream: async function* (o) { seen = o; yield { type: "text-delta", text: "答" }; } };
	const def = makeCtx(llm);
	// options.ctx 提供 tools 服务
	const { agent } = makeAgent([], { rc: { provider: "p", model: "m" }, ctx: undefined });
	const r = await def.handler({ agent, rawInput: "问", commandId: "", signal: new AbortController().signal, ...{} });
	ok("handler 正常返回", r.kind === "success", JSON.stringify(r));
	ok("agent.ctx 拿不到时降级为纯上下文（不给 tools）", seen.tools === undefined);
}
{
	const tools = {
		schemas: () => [{ name: "read", description: "读", parameters: { type: "object" } }],
		execute: async () => ({ isError: false, value: null, content: [{ type: "text", text: "OK" }] }),
	};
	let seen = null;
	const llm = { stream: async function* (o) { seen = o; yield { type: "text-delta", text: "答" }; } };
	const def = makeCtx(llm);
	const { agent } = makeAgent([], { rc: { provider: "p", model: "m" }, ctx: { get: (n) => (n === "tools" ? tools : undefined) } });
	await def.handler({ agent, rawInput: "问", commandId: "", signal: new AbortController().signal });
	ok("agent.ctx 提供 tools 时真的带上工具", Array.isArray(seen.tools) && seen.tools[0].name === "read", JSON.stringify(seen.tools));
	ok("工具提示词生效（含只读说明）", seen.messages[0].content[0].text.includes("只读"), seen.messages[0].content[0].text.slice(0, 60));
}

console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);

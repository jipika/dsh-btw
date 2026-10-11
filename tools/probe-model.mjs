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
		},
		appended,
	};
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

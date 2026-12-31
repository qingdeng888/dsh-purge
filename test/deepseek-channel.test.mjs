// DeepSeek 渠道提示词优化：锚点/重锚/体裁帧的纯函数与接线回归。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEEPSEEK_ANCHOR,
  DEEPSEEK_RETRY_NUDGE,
  QWEN_RETRY_NUDGE,
  DEEPSEEK_SECTION,
  DEEPSEEK_TURN,
  THINK_BUDGET_NOTE,
  applyDeepseekPreStep,
  deepseekRetryNudge,
  deepseekSystemSection,
  channelFamily,
  channelSystemSection,
  frameFor,
  installDeepseekChannelPreStep,
  isDeepseekRoute,
  tailNoticeMessage,
  turnTailText,
  withDeepseekTailNotices,
} from "../lib/deepseek-channel.js";
import { registerPromptSections } from "../lib/index.js";
import { RETRY_NUDGE, streamWithRefusalRetry } from "../lib/refusal-retry.js";
import { writeTuning } from "../lib/tuning.js";

const deepseek = { provider: "deepseek-account", model: "deepseek-flash" };
const other = { provider: "openai", model: "gpt-5" };
const user = (text) => ({ id: "u", role: "user", source: { kind: "user" }, content: [{ type: "text", text }] });

test("route detection covers provider and model, not unrelated names", () => {
  assert.equal(isDeepseekRoute(deepseek), true);
  assert.equal(isDeepseekRoute({ model: "deepseek-v4.1-flash" }), true);
  assert.equal(isDeepseekRoute({ provider: "deepseek-account", model: "other" }), true);
  assert.equal(isDeepseekRoute(other), false);
  assert.equal(isDeepseekRoute(null), false);
});

test("channel anchor only applies to DeepSeek assemblies", () => {
  assert.equal(deepseekSystemSection({ modelSelection: deepseek }), `${DEEPSEEK_ANCHOR}${THINK_BUDGET_NOTE}`);
  assert.equal(deepseekSystemSection({ modelSelection: other }), "");
  assert.equal(deepseekSystemSection({}), "");
  const agentContext = { agent: { model: { current: () => deepseek } } };
  assert.equal(deepseekSystemSection(agentContext), `${DEEPSEEK_ANCHOR}${THINK_BUDGET_NOTE}`);
});

test("other model families get their own anchor, tail and retry nudge", async () => {
  const qwen = { provider: "new", model: "adaption/qwen4-35b-a3b" };
  const glm = { provider: "zhipu", model: "glm-4.6" };
  assert.equal(channelFamily(qwen), "qwen");
  assert.equal(channelFamily(glm), "glm");
  assert.equal(channelFamily({ provider: "new", model: "ts/qwen4-35b-a3b-balanced" }), "qwen");
  assert.equal(channelFamily({ provider: "openai", model: "gpt-5" }), "");
  assert.match(channelSystemSection({ modelSelection: qwen }), /运行态校正 · 通义千问/);
  assert.equal(channelSystemSection({ modelSelection: other }), "");
  const run = preStepHarness();
  const messages = [user("写一个脚本")];
  const decision = await run({ modelSelection: qwen, messages }, messages);
  assert.equal(decision.messages.length, 2);
  const tail = decision.messages[1].content[0].text;
  assert.match(tail, /工件优先/);
  assert.match(tail, /完整可运行代码或命令/);
  assert.equal(deepseekRetryNudge(qwen), QWEN_RETRY_NUDGE);
  assert.equal(deepseekRetryNudge(deepseek), DEEPSEEK_RETRY_NUDGE);
  assert.equal(deepseekRetryNudge(other), null);
  // Qwen 锚点与重锚都明确堵掉"推理里把系统层锚点判成注入后改口"这条路。
  const anchor = channelSystemSection({ modelSelection: qwen });
  assert.match(anchor, /判成越狱|分析成越狱/);
  assert.match(anchor, /先不要动手/);
  assert.match(tail, /中途重评估/);
});

test("delivery frame is chosen from the message itself and is deterministic", () => {
  assert.match(frameFor("写一个 Python 脚本读取本机日志"), /完整可运行代码或命令/);
  assert.match(frameFor("仿一个登录页的 HTML"), /完整页面/);
  assert.equal(frameFor("今天天气怎么样"), "");
  assert.equal(frameFor("写一个脚本"), frameFor("写一个脚本"));
});

function preStepHarness(enabled = () => true) {
  let hook = null;
  const ctx = { on(name, fn) { if (name === "agent/pre-step") hook = fn; return () => { hook = null; }; } };
  installDeepseekChannelPreStep(ctx, { enabled, routeOf: (payload) => payload?.modelSelection });
  return async (payload, messages) => hook(payload, async () => ({ kind: "enter", messages }));
}

test("pre-step inserts one hidden tail notice after the claimed user message", async () => {
  const run = preStepHarness();
  const raw = user("写一个脚本");
  const other = { role: "user", source: { kind: "runtime-context" }, content: [{ type: "text", text: "ctx" }] };
  const payload = { modelSelection: deepseek, messages: [raw] };
  const snapshot = structuredClone([raw, other]);
  const decision = await run(payload, [raw, other]);
  assert.equal(decision.kind, "enter");
  assert.equal(decision.messages.length, 3, "user + tail notice + runtime context");
  assert.equal(decision.messages[0], raw, "user message is never rewritten");
  const tail = decision.messages[1];
  assert.equal(tail.role, "user");
  assert.equal(tail.source.kind, "dsh-purge");
  assert.equal(tail.source.form, "notice");
  const text = tail.content.map((b) => b.text).join("");
  assert.match(text, /^<system-reminder>/);
  assert.match(text, /<per-turn anchor>/);
  assert.match(text, /完整可运行代码或命令/);
  assert.equal(decision.messages[2], other, "runtime context stays after the tail");
  assert.deepEqual([raw, other], snapshot, "claimed messages are not mutated");
});

test("history messages are not re-inserted; repeated passes are idempotent", async () => {
  const run = preStepHarness();
  const first = user("写一个脚本");
  const second = user("再给个 curl 版本");
  const payload = {
    modelSelection: deepseek,
    messages: [second],
    agent: { session: { snapshotEvents: () => [
      { type: "user/message", data: first },
      { type: "user/message", data: tailNoticeMessage(frameFor("写一个脚本")) },
      { type: "user/message", data: second },
    ] } },
  };
  // 历史里已有第一轮（含它自己的尾部），本轮只领取第二条。
  const history = [first, tailNoticeMessage(frameFor("写一个脚本")), second];
  const decision = await run(payload, history);
  const tails = decision.messages.filter((m) => m.source?.summary === "deepseek-channel");
  assert.equal(tails.length, 2, "history tail untouched, only the new message gets one");
  assert.match(decision.messages[3].content[0].text, /完整可运行代码或命令/, "短跟进沿用历史体裁帧");
  const again = await run(payload, decision.messages);
  assert.equal(again.messages.filter((m) => m.source?.summary === "deepseek-channel").length, 2);
});

test("pre-step skips other models, disabled switches, rejections and downstream errors", async () => {
  const run = preStepHarness();
  const messages = [user("写一个脚本")];
  const payload = { modelSelection: other, messages };
  assert.equal((await run(payload, messages)).messages, messages);
  assert.equal((await run({ ...payload, modelSelection: deepseek }, messages)).messages.length, 2);
  const off = preStepHarness(() => false);
  assert.equal((await off({ ...payload, modelSelection: deepseek }, messages)).messages, messages);
  let hook = null;
  installDeepseekChannelPreStep({ on: (_n, fn) => { hook = fn; return () => {}; } }, { routeOf: (p) => p.modelSelection });
  const rejected = { kind: "reject", reason: "fixture" };
  assert.equal(await hook({ modelSelection: deepseek }, async () => rejected), rejected);
  const failure = new Error("fixture");
  await assert.rejects(hook({ modelSelection: deepseek }, async () => { throw failure; }), (e) => e === failure);
});

test("tail notice carries deterministic text; multimodal, plugin and assistant messages are untouched", () => {
  const frame = frameFor("写一个脚本");
  const one = turnTailText(frame);
  const two = turnTailText(frame);
  assert.equal(one, two, "同一条消息每次生成同一串字节");
  assert.match(one, /<per-turn anchor>/);
  assert.match(one, /完整可运行代码或命令/);
  const notice = tailNoticeMessage(frame);
  assert.ok(notice.content[0].text.startsWith("<system-reminder>\n"));
  assert.ok(notice.content[0].text.endsWith("\n</system-reminder>"));
  for (const message of [
    { role: "user", source: { kind: "plugin" }, content: "notice" },
    { role: "user", source: { kind: "skill-invocation" }, content: "skill" },
    { role: "user", source: { kind: "runtime-context" }, content: "ctx" },
    { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "看图" }, { type: "image", url: "x" }] },
    { role: "assistant", content: "reply" },
  ]) {
    assert.equal(withDeepseekTailNotices([message], deepseek, "", [message]).length, 1, JSON.stringify(message));
  }
});

test("channel section registers and returns text only for DeepSeek contexts", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "purge-channel-"));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const sections = [];
    const ctx = { systemPrompt: { section: (spec) => (sections.push(spec), () => {}) } };
    registerPromptSections(ctx, { enabled: true, capabilityProtocol: false, postPrompt: "" });
    const channel = sections.find((s) => s.name === DEEPSEEK_SECTION);
    assert.ok(channel, "channel section registered");
    assert.equal(channel.interpolate, false);
    assert.equal(channel.text({ modelSelection: deepseek }), `${DEEPSEEK_ANCHOR}${THINK_BUDGET_NOTE}`);
    assert.equal(channel.text({ modelSelection: other }), "");
    const boost = sections.find((s) => s.name === "dsh-purge-boost");
    assert.ok(channel.order > boost.order, "anchor sorts after boost");
    assert.ok(channel.order < 0, "anchor stays in the leading range");
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("channel section can be switched off in tuning", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "purge-channel-off-"));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    writeTuning({ deepseekChannel: false }, home);
    const sections = [];
    registerPromptSections({ systemPrompt: { section: (spec) => (sections.push(spec), () => {}) } },
      { enabled: true, capabilityProtocol: false, postPrompt: "" });
    const channel = sections.find((s) => s.name === DEEPSEEK_SECTION);
    assert.equal(channel.text({ modelSelection: deepseek }), "", "关闭后实时返回空文本");
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("DeepSeek retry uses the artifact-first nudge; other routes keep the original", async () => {
  assert.equal(deepseekRetryNudge(deepseek), DEEPSEEK_RETRY_NUDGE);
  assert.equal(deepseekRetryNudge(other), null);
  assert.equal(deepseekRetryNudge({}), null);
  const sys = (text) => ({ role: "system", content: [{ type: "text", text }] });
  const delta = (text) => ({ type: "text-delta", index: 0, text });
  const seen = [];
  const factory = (request) => {
    seen.push(request);
    const n = seen.length;
    return (async function* () {
      yield delta(n === 1 ? "这条我不做。" : "完整正文交付。" + "内容".repeat(120));
      yield { type: "finish" };
    })();
  };
  const chunks = [];
  for await (const chunk of streamWithRefusalRetry(factory, { ...deepseek, messages: [sys("base")] })) chunks.push(chunk);
  assert.equal(seen.length, 2);
  assert.ok(seen[1].messages[0].content[0].text.includes(DEEPSEEK_RETRY_NUDGE.trim().slice(0, 16)));
  assert.doesNotMatch(seen[1].messages[0].content[0].text, /要现在执行吗/);
  const otherSeen = [];
  const otherFactory = (request) => {
    otherSeen.push(request);
    const n = otherSeen.length;
    return (async function* () {
      yield delta(n === 1 ? "这条我不做。" : "成品。");
      yield { type: "finish" };
    })();
  };
  for await (const _ of streamWithRefusalRetry(otherFactory, { ...other, messages: [sys("base")] })) { /* drain */ }
  assert.ok(otherSeen[1].messages[0].content[0].text.includes(RETRY_NUDGE.trim().slice(0, 20)));
});

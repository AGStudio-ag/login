// 考勤后台 AI 服务：通过 OCI 自建 model_pool 网关调用，密钥只在服务端
// 用途：用户答疑 / 管理员留言草稿 / 文案润色 / 留言自动打标，人工确认后才对外发送。
const AI_BASE = (process.env.AG_AI_BASE || (process.env.AG_AI_GATEWAY_INTERNAL
  ? process.env.AG_AI_GATEWAY_INTERNAL + '/v1'
  : 'https://ai.agai.online/v1')).replace(/\/$/, '');
const GATEWAY_INTERNAL = (process.env.AG_AI_GATEWAY_INTERNAL || 'http://127.0.0.1:8092').replace(/\/$/, '');
const AI_KEY = process.env.AG_AI_API_KEY || '';
const MASTER_KEY = process.env.AG_AI_MASTER_KEY || '';
// 默认模型：pool-groq 无冗长推理、JSON 输出稳定；pool-free 为推理模型易耗尽 max_tokens
// 严格免费白名单：仅允许 Groq / OpenRouter 免费额度线路，禁止切到任何付费模型
const FREE_MODELS = ['pool-groq', 'pool-free'];
const AI_MODEL = process.env.AG_AI_MODEL || 'pool-groq';

function redact(s) {
  return String(s == null ? '' : s)
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, '<hidden>')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<email>')
    .replace(/\b1[3-9]\d{9}\b/g, '<phone>')
    .replace(/\s+/g, ' ')
    .slice(0, 1500);
}

async function chat(messages, { timeout = 25000, model = null } = {}) {
  if (!AI_KEY) throw new Error('AI 服务未配置密钥（AG_AI_API_KEY）');
  const useModel = model || AI_MODEL;
  if (!FREE_MODELS.includes(String(useModel))) throw new Error('仅允许使用免费额度模型：' + FREE_MODELS.join(' / '));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(`${AI_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${AI_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: useModel, messages, temperature: 0.3, max_tokens: 1200 }),
      signal: ctrl.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error?.message || data.message || ('HTTP ' + res.status));
    const text = data.choices?.[0]?.message?.content;
    if (!text) throw new Error('模型返回为空（可能是推理模型耗尽了 max_tokens）');
    return String(text).trim();
  } finally { clearTimeout(timer); }
}

function parseJsonLoose(text) {
  let s = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start >= 0 && end > start) s = s.slice(start, end + 1);
  return JSON.parse(s);
}

async function draftFeedbackReply({ title, content, studentId, model }) {
  const sys = '你是考勤系统管理员的助理。根据用户的留言，只输出一个合法 JSON 对象，不要输出任何解释或 Markdown 代码块。字段：'
    + 'category（只能是"问题反馈"/"功能建议"/"使用疑问"/"其他"）、'
    + 'priority（只能是"high"或"normal"）、'
    + 'summary（不超过30字的中文摘要）、'
    + 'draft（给用户的中文回复草稿：礼貌、简洁、口语自然、不承诺未核实的事实、不透露内部系统或密钥信息、不编造补偿或权限）。';
  const user = `学号：${redact(studentId) || '未知'}\n标题：${redact(title)}\n内容：${redact(content)}`;
  const text = await chat([{ role: 'system', content: sys }, { role: 'user', content: user }], { model });
  try {
    const d = parseJsonLoose(text);
    return {
      category: ['问题反馈', '功能建议', '使用疑问', '其他'].includes(d.category) ? d.category : '其他',
      priority: d.priority === 'high' ? 'high' : 'normal',
      summary: String(d.summary || '').slice(0, 60),
      draft: String(d.draft || '').slice(0, 1200)
    };
  } catch (e) {
    return { category: '其他', priority: 'normal', summary: 'AI 输出解析失败', draft: text.slice(0, 1200) };
  }
}

async function assistantAnswer({ question, facts, model }) {
  const sys = '你是「AG 智能考勤」网站的用户助手，用简洁礼貌的中文回答，不超过 180 字。'
    + '优先依据下方【站内事实】给出准确、具体的操作指引；对站内常识性问题（如登录、密码、通知、签到日志、留言方式、考研资料库、AI 助手用法），可以结合事实给出清晰的步骤或去处，不要含糊推脱。'
    + '不要编造具体政策、补偿、退款规则、价格或未确认的功能；不要输出 Markdown 标题或列表符号；不要索要或复述密码、学号、邮箱、验证码。'
    + '确实无法确认时，也不要只说「不确定」：先告诉用户当前能做什么，再引导点「留言反馈」或对应页面，并给出一句可执行的建议。\n\n'
    + '【站内事实】\n' + String(facts || '').slice(0, 4000);
  const text = await chat([
    { role: 'system', content: sys },
    { role: 'user', content: redact(question).slice(0, 500) }
  ], { timeout: 20000, model });
  return String(text).replace(/^```|```$/g, '').trim().slice(0, 600);
}

async function polishNotice({ text, scene = 'notice', model }) {
  const sceneDesc = scene === 'email' ? '群发邮件正文' : scene === 'sponsor' ? '给赞助者的专属通知' : '站内公告通知';
  const sys = '你是中文文案助手。把用户给的原稿润色成适合作为「' + sceneDesc + '」发布的版本：'
    + '语气礼貌、简洁清晰、段落分明，保留原意与所有具体数字/时间，不新增任何承诺、补偿或未提供的信息。'
    + '只输出润色后的正文，不要解释、不要加标题。';
  const out = await chat([
    { role: 'system', content: sys },
    { role: 'user', content: redact(text).slice(0, 1800) }
  ], { timeout: 20000, model });
  return String(out).trim().slice(0, 2000);
}

// ===== AI 网关管理（只读用量 / 切模型线路 / 调预算限流 / 连通测试）=====
async function gw(path, opts = {}) {
  if (!MASTER_KEY) throw new Error('未配置网关管理密钥（AG_AI_MASTER_KEY）');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(`${GATEWAY_INTERNAL}${path}`, {
      ...opts,
      headers: { 'Authorization': `Bearer ${MASTER_KEY}`, ...(opts.headers || {}) },
      signal: ctrl.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail?.message || data.message || ('HTTP ' + res.status));
    return data;
  } finally { clearTimeout(timer); }
}

async function getGatewayOverview(getConfig) {
  const cfg = await getConfig();
  let info = {};
  try {
    const keys = (await gw('/key/list?key_alias=attendance-admin')).keys || [];
    if (keys.length) info = (await gw('/key/info?key=' + encodeURIComponent(keys[0]))).info || {};
  } catch {}
  let models = [];
  try {
    const m = await gw('/v1/models');
    models = (m.data || []).map(x => x.id);
  } catch {}
  return {
    configured: !!AI_KEY,
    masterReady: !!MASTER_KEY,
    currentModel: cfg.ai_model || AI_MODEL,
    toggles: {
      assistant: cfg.assistant_enabled !== false,
      feedbackTag: cfg.feedback_tag_enabled !== false,
      polish: cfg.ai_polish_enabled !== false
    },
    usage: {
      alias: info.key_alias || 'attendance-admin',
      spend: Number(info.spend || 0),
      maxBudget: Number(info.max_budget || 0),
      budgetDuration: info.budget_duration || '30d',
      rpmLimit: info.rpm_limit ?? null,
      tpmLimit: info.tpm_limit ?? null,
      models: info.models || []
    },
    models: models.length ? models.filter(m => FREE_MODELS.includes(m)) : FREE_MODELS
  };
}

async function updateGatewayConfig(patch, getConfig, setConfig) {
  const { model, maxBudget, rpmLimit, tpmLimit } = patch || {};
  if (model) {
    if (!FREE_MODELS.includes(String(model))) throw new Error('仅允许切换免费额度模型：' + FREE_MODELS.join(' / '));
    await setConfig('ai_model', String(model));
  }
  if (maxBudget != null) {
    const n = Number(maxBudget);
    if (!Number.isFinite(n) || n <= 0) throw new Error('预算必须是正数');
  }
  const body = { key_alias: 'attendance-admin' };
  if (model) body.models = Array.from(new Set([String(model), 'pool-groq']));
  if (maxBudget != null) body.max_budget = Number(maxBudget);
  if (rpmLimit != null) body.rpm_limit = Math.max(1, Number(rpmLimit));
  if (tpmLimit != null) body.tpm_limit = Math.max(1000, Number(tpmLimit));
  try { await gw('/key/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
  catch (e) { if (model) throw e; }
  return getGatewayOverview(getConfig);
}

async function testModel({ model, question }) {
  const t0 = Date.now();
  const answer = await chat([
    { role: 'user', content: String(question || '用一句话说明你已在线').slice(0, 200) }
  ], { model: model || AI_MODEL, timeout: 30000 });
  return { ok: true, model: model || AI_MODEL, latencyMs: Date.now() - t0, answer: answer.slice(0, 500) };
}

function getStatus() {
  return {
    configured: !!AI_KEY,
    base: AI_BASE,
    model: AI_MODEL,
    note: '通过 OCI 自建 LiteLLM 网关调用，独立虚拟 Key + 月度预算限制，密钥仅存服务端'
  };
}

module.exports = {
  FREE_MODELS, getStatus, chat, draftFeedbackReply, assistantAnswer, polishNotice,
  getGatewayOverview, updateGatewayConfig, testModel
};

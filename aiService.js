// 考勤后台 AI 服务：通过 OCI 自建 model_pool 网关调用，密钥只在服务端
// 用途：留言分类摘要 + 回复草稿（人工确认后才发送），绝不自动对外发消息。
const AI_BASE = (process.env.AG_AI_BASE || 'https://ai.agai.online/v1').replace(/\/$/, '');
const AI_KEY = process.env.AG_AI_API_KEY || '';
// pool-groq 无冗长推理、JSON 输出稳定；pool-free 为推理模型，易耗尽 max_tokens
const AI_MODEL = process.env.AG_AI_MODEL || 'pool-groq';

function redact(s) {
  return String(s == null ? '' : s)
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, '<hidden>')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<email>')
    .replace(/\b1[3-9]\d{9}\b/g, '<phone>')
    .replace(/\s+/g, ' ')
    .slice(0, 1500);
}

async function chat(messages, { timeout = 25000 } = {}) {
  if (!AI_KEY) throw new Error('AI 服务未配置密钥（AG_AI_API_KEY）');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(`${AI_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${AI_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: AI_MODEL, messages, temperature: 0.3, max_tokens: 1200 }),
      signal: ctrl.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error?.message || data.message || ('HTTP ' + res.status));
    const text = data.choices?.[0]?.message?.content;
    if (!text) throw new Error('模型返回为空');
    return String(text).trim();
  } finally { clearTimeout(timer); }
}

function parseJsonLoose(text) {
  let s = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start >= 0 && end > start) s = s.slice(start, end + 1);
  return JSON.parse(s);
}

async function draftFeedbackReply({ title, content, studentId }) {
  const sys = '你是考勤系统管理员的助理。根据用户的留言，只输出一个合法 JSON 对象，不要输出任何解释或 Markdown 代码块。字段：'
    + 'category（只能是"问题反馈"/"功能建议"/"使用疑问"/"其他"）、'
    + 'priority（只能是"high"或"normal"）、'
    + 'summary（不超过30字的中文摘要）、'
    + 'draft（给用户的中文回复草稿：礼貌、简洁、口语自然、不承诺未核实的事实、不透露内部系统或密钥信息、不编造补偿或权限）。';
  const user = `学号：${redact(studentId) || '未知'}\n标题：${redact(title)}\n内容：${redact(content)}`;
  const text = await chat([{ role: 'system', content: sys }, { role: 'user', content: user }]);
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

function getStatus() {
  return {
    configured: !!AI_KEY,
    base: AI_BASE,
    model: AI_MODEL,
    note: '通过 OCI 自建 LiteLLM 网关调用，独立虚拟 Key + 月度预算限制，密钥仅存服务端'
  };
}

module.exports = { getStatus, draftFeedbackReply, chat };

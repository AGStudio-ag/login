// 27 研考资料库 AI 助教：先走本地 FAQ 秒回，未命中再用独立虚拟 Key 调 AI
// 知识边界严格限定在 dbzz/site/data/portal.json 的资料目录，不编造题目答案。
const fs = require('fs');
const path = require('path');

const AI_BASE = (process.env.AG_AI_BASE || 'https://ai.agai.online/v1').replace(/\/$/, '');
const AI_KEY = process.env.AG_KAOYAN_AI_KEY || '';
let portal = null;
try {
  portal = JSON.parse(fs.readFileSync(path.join(__dirname, 'kaoyanPortal.json'), 'utf8'));
} catch { portal = {}; }

function redact(s) {
  return String(s == null ? '' : s)
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<email>')
    .replace(/\b1[3-9]\d{9}\b/g, '<phone>')
    .replace(/\s+/g, ' ')
    .slice(0, 300);
}

function buildFacts() {
  const meta = portal.meta || {};
  const stats = (portal.stats || []).map(s => `${s.label} ${s.value}${s.note ? '（' + s.note + '）' : ''}`).join('；');
  const subjects = (portal.subjects || []).map(s => {
    const links = (s.links || s.items || []).slice(0, 8).map(l =>
      `${l.title || l.name || l.label || ''}→${l.href || l.url || ''}`).join('，');
    return `${s.name}（入口 ${s.mainHref || ''}）：${s.summary || ''}${links ? '；子页：' + links : ''}`;
  }).join('\n');
  const roadmap = (portal.roadmap || []).map(r => `${r.subject}：${r.text}`).join('\n');
  return [
    `资料库名称：${meta.title || '27 研考资料库'}，${meta.subtitle || ''}，考试日期 ${meta.examDate || '以首页倒计时为准'}。`,
    `资源规模：${stats}`,
    '科目与入口：\n' + subjects,
    '上线进度：\n' + roadmap,
    '边界：只负责帮用户找到资料库里已有的资料和入口，不讲解具体题目、不预测押题、不提供未收录的外部资源；超出资料库范围就礼貌说明并建议查看对应科目页面。'
  ].join('\n');
}

const FAQ = [
  { keys: ['政治', '速记', '必背', '肖四', '选择题', '分析题'],
    answer: '政治资料在「政治」页：495 张政治卡（A 必背 151 张优先），肖四已上线（20 道分析题背诵 + 120 道可练选择题）。建议冲刺期先看速记与肖四分析题。',
    href: '/subject/#politics' },
  { keys: ['数学二', '数学', '真题', '高数', '线代', '数二'],
    answer: '数学二真题与解析在「数学二」页，含按章节/年份的真题与模拟；数学二脉络图可先快速过一遍框架。',
    href: '/math2.html' },
  { keys: ['英语', '作文', '单词', '词汇', '阅读', '作文模板'],
    answer: '英语二资料在「英语」页：123 张作文记忆卡、写作模板与词汇同步；作文可直接进英语写作页。',
    href: '/english/' },
  { keys: ['专业课', '数电', '数字电路', '公考'],
    answer: '专业课（数电）与公考资料分别在「digital」和「gongkao」目录，从首页科目卡片即可进入。',
    href: '/digital/' },
  { keys: ['倒计时', '还有几天', '时间', '复习节奏', '阶段', '计划'],
    answer: '首页顶部有初试倒计时与阶段提示，会根据剩余天数自动切换复习阶段（基础/强化/冲刺/最后两周/最后一周）。点首页即可查看。',
    href: '/' },
  { keys: ['下载', '资料在哪', '入口', '怎么用', '免费'],
    answer: '资料库完全免费开放，首页按科目分区，点对应卡片进入；下载页可批量获取资料。',
    href: '/downloads.html' },
  { keys: ['你好', '在吗', 'hi', 'hello', '谢谢'],
    answer: '你好，我是研考资料库助教 📚 可以问我政治速记、数学二真题、英语作文、复习节奏等资料入口问题，秒回。',
    href: '' }
];

function matchFaq(q) {
  const t = String(q || '').toLowerCase();
  let best = null, hits = 0;
  for (const f of FAQ) {
    let n = 0;
    for (const k of f.keys) if (t.includes(k.toLowerCase())) n++;
    if (n > hits) { hits = n; best = f; }
  }
  return hits > 0 ? best : null;
}

function findLinks(q) {
  const t = String(q || '').toLowerCase();
  const out = [];
  for (const s of (portal.subjects || [])) {
    if (t.includes(String(s.name || '').toLowerCase())) {
      out.push({ name: s.name, href: s.mainHref });
      for (const l of (s.links || s.items || []).slice(0, 2)) {
        if (l.title || l.name) out.push({ name: l.title || l.name, href: l.href || l.url });
      }
    }
  }
  return out.slice(0, 4);
}

async function answer(question) {
  const q = redact(question).trim();
  if (!q) throw new Error('问题为空');
  const faq = matchFaq(q);
  if (faq) return { from: 'faq', answer: faq.answer, links: faq.href ? [{ name: '打开资料', href: faq.href }] : [] };
  if (!AI_KEY) return { from: 'faq', answer: '这个问题我暂时不确定，请回到首页按科目查找对应资料。', links: [] };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(`${AI_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${AI_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'pool-groq', temperature: 0.2, max_tokens: 500,
        messages: [
          { role: 'system', content: '你是「27 研考资料库」的助教，只根据下方资料目录回答，用简洁中文（不超过160字），帮用户找到对应资料与入口；不编造题目答案、不预测押题、不提供目录外资源。超出范围就回答：「这个我不确定，建议在首页按科目查找或联系管理员。」\n\n【资料目录】\n' + buildFacts() },
          { role: 'user', content: q }
        ]
      }),
      signal: ctrl.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error?.message || ('HTTP ' + res.status));
    const text = String(data.choices?.[0]?.message?.content || '').trim();
    return { from: 'ai', answer: text.slice(0, 600) || '这个我不确定，建议在首页按科目查找。', links: findLinks(q) };
  } finally { clearTimeout(timer); }
}

module.exports = { answer, matchFaq, buildFacts };

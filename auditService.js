// 超级管理终端 · 结构化日志与审计服务
// 标准：RFC 5424 八级严重度（0 emerg ~ 7 debug）+ OpenTelemetry SeverityNumber 映射
// 三类日志分层：VisitorLog（HTTP 访问）/ AuditLog（业务与审计）/ AiLog（AI 问答全量）
// 所有写入均异步、非阻塞、失败静默，绝不影响用户主流程。
const LEVELS = {
  EMERGENCY: { num: 0, otel: 21, label: '紧急', color: '#be123c' },
  ALERT:     { num: 1, otel: 19, label: '警报', color: '#be123c' },
  CRITICAL:  { num: 2, otel: 18, label: '严重', color: '#e11d48' },
  ERROR:     { num: 3, otel: 17, label: '错误', color: '#e11d48' },
  WARNING:   { num: 4, otel: 13, label: '警告', color: '#d97706' },
  NOTICE:    { num: 5, otel: 10, label: '注意', color: '#2563eb' },
  INFO:      { num: 6, otel: 9,  label: '信息', color: '#475569' },
  DEBUG:     { num: 7, otel: 5,  label: '调试', color: '#94a3b8' }
};

// 路径 → 中文动作名（让后台一目了然）
const ACTION_MAP = [
  [/^\/api\/login$/, '用户登录'],
  [/^\/api\/logout$/, '用户登出'],
  [/^\/api\/send-email-code$/, '发送邮箱验证码'],
  [/^\/api\/verify-email/, '邮箱验证'],
  [/^\/api\/change-password$/, '修改密码'],
  [/^\/api\/reset-password$/, '重置密码'],
  [/^\/api\/sign\/manual$/, '手动签到'],
  [/^\/api\/checkin$/, '每日打卡'],
  [/^\/api\/ai\/assistant$/, '考勤 AI 助教提问'],
  [/^\/api\/kaoyan\/assistant$/, '考研助教提问'],
  [/^\/api\/kaoyan\/log-faq$/, '考研预设问答'],
  [/^\/api\/feedback$/, '提交留言反馈'],
  [/^\/api\/user-feedback$/, '提交站点反馈'],
  [/^\/api\/kaoyan\/intent$/, '考研预约'],
  [/^\/api\/invite/, '邀请好友'],
  [/^\/api\/orders/, '提交订单'],
  [/^\/api\/sponsor/, '赞助支付'],
  [/^\/api\/coupon/, '使用优惠码'],
  [/^\/api\/market\/item/, '二手市场商品操作'],
  [/^\/api\/market\/order/, '二手市场订单操作'],
  [/^\/api\/admin\/ai\//, 'AI 服务配置/测试'],
  [/^\/api\/admin\/backup$/, '数据库备份'],
  [/^\/api\/admin\/ops\/check$/, '运维巡检'],
  [/^\/api\/admin\/notice$/, '发布站内公告'],
  [/^\/api\/admin\/send-bulk-email$/, '群发邮件'],
  [/^\/api\/admin\/sign\//, '管理员代签到'],
  [/^\/api\/admin\/users\//, '管理员变更用户'],
  [/^\/api\/admin\/sponsor-orders\//, '管理员核对赞助订单'],
  [/^\/api\/admin\/packages/, '管理员维护套餐'],
  [/^\/api\/admin\/coupons/, '管理员维护优惠码'],
  [/^\/api\/admin\/cards/, '管理员维护卡密'],
  [/^\/api\/admin\/reply-user$/, '管理员回复用户'],
  [/^\/api\/admin\/holiday$/, '管理员设置假期'],
  [/^\/api\/admin\/announcement$/, '管理员发布公告'],
  [/^\/api\/admin\//, '管理员操作']
];

let AuditLog = null;
let AiLog = null;
const auditRate = new Map(); // ip -> { windowStart, count }
let lastCapCheck = 0;

function initAudit(mongoose) {
  const auditSchema = new mongoose.Schema({
    ts: { type: Date, default: Date.now },
    level: { type: String, default: 'INFO' },
    severity: { type: Number, default: 6 },      // RFC 5424 0..7
    severityNumber: { type: Number, default: 9 }, // OTel 5..21
    category: { type: String, default: 'user' },  // user | admin | system | security
    action: { type: String, default: '' },        // 中文可读动作
    method: { type: String, default: '' },
    path: { type: String, default: '' },          // 仅路径，不含 query
    status: { type: Number, default: 0 },
    durationMs: { type: Number, default: 0 },
    actor: { type: String, default: '' },         // 学号 / 管理员 / 系统
    actorRole: { type: String, default: '' },     // user | admin | guest | system
    ip: { type: String, default: '' },
    location: { type: String, default: '' },
    message: { type: String, default: '' },
    detail: { type: String, default: '' }
  }, { versionKey: false, collection: 'auditlogs' });
  auditSchema.index({ ts: -1 });
  auditSchema.index({ level: 1, ts: -1 });
  auditSchema.index({ actor: 1, ts: -1 });
  auditSchema.index({ category: 1, ts: -1 });
  auditSchema.index({ ts: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

  const aiSchema = new mongoose.Schema({
    ts: { type: Date, default: Date.now },
    scene: { type: String, default: 'assistant' }, // assistant | faq | kaoyan | kaoyan-faq | draft | polish | auto-tag | test
    source: { type: String, default: 'ai' },       // faq | ai | fallback | admin
    question: { type: String, default: '' },
    answer: { type: String, default: '' },
    actor: { type: String, default: '' },
    actorRole: { type: String, default: '' },
    ip: { type: String, default: '' },
    model: { type: String, default: '' },
    durationMs: { type: Number, default: 0 },
    status: { type: String, default: 'ok' },       // ok | error | rate_limited
    meta: { type: String, default: '' }
  }, { versionKey: false, collection: 'ailogs' });
  aiSchema.index({ ts: -1 });
  aiSchema.index({ scene: 1, ts: -1 });
  aiSchema.index({ actor: 1, ts: -1 });
  aiSchema.index({ ts: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

  AuditLog = mongoose.models.AuditLog || mongoose.model('AuditLog', auditSchema);
  AiLog = mongoose.models.AiLog || mongoose.model('AiLog', aiSchema);
  return { AuditLog, AiLog };
}

function escRe(s) { return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// 脱敏：邮箱 / 手机号 / 长数字串令牌 / 密码字段；保留 AI 问答正文可读性
function redactText(s, maxLen = 3000) {
  let t = String(s == null ? '' : s).slice(0, maxLen);
  t = t.replace(/\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1***@$2');
  t = t.replace(/\b1[3-9]\d{9}\b/g, '1**********');
  t = t.replace(/(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*["']?[^"'\s,}]+/gi, '$1=***');
  t = t.replace(/\b(sk-|ghp_|cfat_|cfut_|eyJ)[A-Za-z0-9._-]{12,}\b/g, '***');
  return t;
}

function actionOf(path, method) {
  for (const [re, label] of ACTION_MAP) if (re.test(path)) {
    return method && method !== 'GET' ? label : label + '（查询）';
  }
  return `${method || 'GET'} ${String(path || '').slice(0, 80)}`;
}

function levelOf(status, path, method) {
  if (status >= 500) return 'ERROR';
  if (status === 429) return 'WARNING';
  if (status >= 400) return 'WARNING';
  if (path === '/api/login' && status === 200) return 'NOTICE';
  if (method !== 'GET' && /^\/api\/admin\//.test(path)) return 'NOTICE';
  if (method !== 'GET') return 'INFO';
  return 'DEBUG';
}

function capCheck() {
  const now = Date.now();
  if (now - lastCapCheck < 300000) return; // 每 5 分钟最多检查一次
  lastCapCheck = now;
  Promise.all([
    AuditLog && AuditLog.countDocuments().catch(() => 0),
    AiLog && AiLog.countDocuments().catch(() => 0)
  ]).then(([a, b]) => {
    const prune = async (Model, count, keep) => {
      if (!Model || count <= keep) return;
      const old = await Model.find({}, { _id: 1 }).sort({ ts: 1 }).limit(count - keep).lean().catch(() => []);
      if (old.length) await Model.deleteMany({ _id: { $in: old.map(x => x._id) } }).catch(() => {});
    };
    return Promise.all([prune(AuditLog, a, 20000), prune(AiLog, b, 20000)]);
  }).catch(() => {});
}

function logAudit(o = {}) {
  if (!AuditLog) return;
  const ip = String(o.ip || '').slice(0, 64);
  const level = LEVELS[o.level] ? o.level : 'INFO';
  // 高频 INFO/DEBUG 做 IP 限流；WARNING 以上全记，保证异常不丢
  if (level === 'INFO' || level === 'DEBUG') {
    const now = Date.now();
    let rec = auditRate.get(ip);
    if (!rec || now - rec.windowStart > 10000) { rec = { windowStart: now, count: 0 }; auditRate.set(ip, rec); }
    rec.count += 1;
    if (rec.count > 40) return;
  }
  const path = String(o.path || '').slice(0, 200);
  const method = String(o.method || '').slice(0, 12);
  const entry = {
    ts: o.ts || new Date(),
    level,
    severity: LEVELS[level].num,
    severityNumber: LEVELS[level].otel,
    category: ['user', 'admin', 'system', 'security'].includes(o.category) ? o.category : 'user',
    action: String(o.action || actionOf(path, method)).slice(0, 80),
    method, path,
    status: Number(o.status) || 0,
    durationMs: Number(o.durationMs) || 0,
    actor: String(o.actor || '').slice(0, 40),
    actorRole: String(o.actorRole || '').slice(0, 20),
    ip,
    location: String(o.location || '').slice(0, 80),
    message: redactText(o.message || '', 400),
    detail: redactText(o.detail || '', 800)
  };
  AuditLog.create(entry).catch(() => {});
  capCheck();
}

function logAi(o = {}) {
  if (!AiLog) return;
  const scene = ['assistant', 'faq', 'kaoyan', 'kaoyan-faq', 'draft', 'polish', 'auto-tag', 'test', 'study']
    .includes(o.scene) ? o.scene : 'assistant';
  AiLog.create({
    ts: o.ts || new Date(),
    scene,
    source: ['faq', 'ai', 'fallback', 'admin'].includes(o.source) ? o.source : 'ai',
    question: redactText(o.question || '', 2000),
    answer: redactText(o.answer || '', 4000),
    actor: String(o.actor || '').slice(0, 40),
    actorRole: String(o.actorRole || '').slice(0, 20),
    ip: String(o.ip || '').slice(0, 64),
    model: String(o.model || '').slice(0, 60),
    durationMs: Number(o.durationMs) || 0,
    status: ['ok', 'error', 'rate_limited'].includes(o.status) ? o.status : 'ok',
    meta: redactText(o.meta || '', 500)
  }).catch(() => {});
  capCheck();
}

function buildQuery({ level, category, actor, q, from, to } = {}) {
  const cond = [];
  if (level && level !== 'all' && LEVELS[level]) cond.push({ level });
  if (category && category !== 'all') cond.push({ category });
  if (actor) cond.push({ actor: new RegExp(escRe(actor), 'i') });
  if (from) { const d = new Date(from); if (!isNaN(d)) cond.push({ ts: { $gte: d } }); }
  if (to) { const d = new Date(to); if (!isNaN(d)) cond.push({ ts: { $lte: d } }); }
  if (q) {
    const r = new RegExp(escRe(String(q).slice(0, 100)), 'i');
    cond.push({ $or: [
      { action: r }, { message: r }, { detail: r }, { path: r }, { actor: r }, { ip: r }, { location: r }
    ] });
  }
  return cond.length ? { $and: cond } : {};
}

async function queryAudit(params = {}) {
  if (!AuditLog) return { total: 0, page: 1, logs: [] };
  const page = Math.max(1, parseInt(params.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(params.limit, 10) || 30));
  const query = buildQuery(params);
  const [total, logs] = await Promise.all([
    AuditLog.countDocuments(query),
    AuditLog.find(query).sort({ ts: -1 }).skip((page - 1) * limit).limit(limit).lean()
  ]);
  return { total, page, limit, logs };
}

async function queryAi(params = {}) {
  if (!AiLog) return { total: 0, page: 1, logs: [] };
  const page = Math.max(1, parseInt(params.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(params.limit, 10) || 30));
  const cond = [];
  if (params.scene && params.scene !== 'all') cond.push({ scene: params.scene });
  if (params.source && params.source !== 'all') cond.push({ source: params.source });
  if (params.actor) cond.push({ actor: new RegExp(escRe(params.actor), 'i') });
  if (params.q) {
    const r = new RegExp(escRe(String(params.q).slice(0, 100)), 'i');
    cond.push({ $or: [{ question: r }, { answer: r }, { actor: r }, { ip: r }, { meta: r }] });
  }
  const query = cond.length ? { $and: cond } : {};
  const [total, logs] = await Promise.all([
    AiLog.countDocuments(query),
    AiLog.find(query).sort({ ts: -1 }).skip((page - 1) * limit).limit(limit).lean()
  ]);
  return { total, page, limit, logs };
}

async function getStats() {
  if (!AuditLog || !AiLog) return {};
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const [todayAudit, errors, adminOps, activeUsers, todayAi, aiCalls, aiErrors, aiAvg] = await Promise.all([
    AuditLog.countDocuments({ ts: { $gte: since } }),
    AuditLog.countDocuments({ level: { $in: ['EMERGENCY', 'ALERT', 'CRITICAL', 'ERROR'] } }),
    AuditLog.countDocuments({ category: 'admin', ts: { $gte: since } }),
    AuditLog.distinct('actor', { ts: { $gte: since }, actor: { $ne: '' } }),
    AiLog.countDocuments({ ts: { $gte: since } }),
    AiLog.countDocuments({ ts: { $gte: since }, source: 'ai' }),
    AiLog.countDocuments({ ts: { $gte: since }, status: 'error' }),
    AiLog.aggregate([{ $match: { ts: { $gte: since } } }, { $group: { _id: null, avg: { $avg: '$durationMs' } } }])
  ]);
  return {
    since: since.toISOString(),
    audit24h: todayAudit,
    errors: errors,
    adminOps24h: adminOps,
    activeUsers24h: activeUsers.length,
    ai24h: todayAi,
    aiCalls24h: aiCalls,
    aiErrors24h: aiErrors,
    aiAvgMs: aiAvg[0] ? Math.round(aiAvg[0].avg) : 0
  };
}

function csvCell(v) {
  const s = String(v == null ? '' : v).replace(/\r?\n/g, ' ');
  return '"' + s.replace(/"/g, '""') + '"';
}

async function exportCsv(type, params = {}) {
  const rows = type === 'ai' ? (await queryAi({ ...params, page: 1, limit: 100 })).logs
    : (await queryAudit({ ...params, page: 1, limit: 100 })).logs;
  if (type === 'ai') {
    const head = ['时间', '场景', '来源', '用户', '角色', 'IP', '模型', '耗时ms', '状态', '提问', '回答'];
    return '\ufeff' + [head.map(csvCell).join(',')].concat(rows.map(r => [
      r.ts, r.scene, r.source, r.actor, r.actorRole, r.ip, r.model, r.durationMs, r.status, r.question, r.answer
    ].map(csvCell).join(','))).join('\r\n');
  }
  const head = ['时间', '等级', 'RFC5424', 'OTel', '分类', '动作', '用户', '角色', 'IP', '属地', '方法', '路径', '状态', '耗时ms', '摘要'];
  return '\ufeff' + [head.map(csvCell).join(',')].concat(rows.map(r => [
    r.ts, r.level, r.severity, r.severityNumber, r.category, r.action, r.actor, r.actorRole,
    r.ip, r.location, r.method, r.path, r.status, r.durationMs, r.message
  ].map(csvCell).join(','))).join('\r\n');
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of auditRate) if (now - v.windowStart > 60000) auditRate.delete(k);
}, 60000).unref();

module.exports = {
  LEVELS, initAudit, logAudit, logAi, actionOf, levelOf, redactText,
  queryAudit, queryAi, getStats, exportCsv
};

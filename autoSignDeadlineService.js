// 学期自动签到截止日：管理员预设 / 校历学期末 / 会员到期 / 用户按学期自设，取最早；提前 3 天提醒（幂等，三渠道）
// 用户自设只能「提前停」不能「延后停」；能否预设下学期取决于会员到期日是否覆盖该学期（升级后立即生效）。
const DAY = 24 * 3600 * 1000;
const LEAD_DAYS = 3;
const CONFIG_KEY = 'autosign_deadline_config';
const STATE_KEY = 'autosign_deadline_notice_state';
const TITLE = '自动签到即将到期';
const SUMMARY = '自动签到即将到期';
const REASON_LABEL = { admin: '管理员设定的学期截止日', semester: '学期结束', vip: '会员到期', user: '你自设的截止日', none: '未设定' };

function bjDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function formatDateCN(date) {
  const d = date instanceof Date ? date : new Date(date);
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: 'long', day: 'numeric' }).format(d);
}

function parseDayEnd(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(str || ''))) return null;
  const t = new Date(str + 'T23:59:59+08:00').getTime();
  return Number.isFinite(t) ? new Date(t) : null;
}

function semesterStart(s) { return new Date(s.start + 'T00:00:00+08:00'); }
function semesterEnd(s) { return new Date(s.end + 'T23:59:59+08:00'); }

/** 从已发布校历推断秋/春两季的月日模板；每年都是「第一学期（秋季）」和「第二学期（春季）」 */
function inferTemplates(membership) {
  const list = (membership && Array.isArray(membership.SEMESTERS)) ? membership.SEMESTERS : [];
  const fall = list.filter(s => /-1$/.test(s.id)).sort((a, b) => a.start.localeCompare(b.start)).pop();
  const spring = list.filter(s => /-2$/.test(s.id)).sort((a, b) => a.start.localeCompare(b.start)).pop();
  return {
    fall: { startMD: fall ? fall.start.slice(5) : '08-31', endMD: fall ? fall.end.slice(5) : '01-15' },
    spring: { startMD: spring ? spring.start.slice(5) : '02-22', endMD: spring ? spring.end.slice(5) : '07-02' }
  };
}

function generateSemester(year, term, tpl) {
  const y2 = year + 1;
  if (term === 1) {
    return {
      id: `${year}-${y2}-1`,
      name: `${year}-${y2} 学年第一学期（秋季）`,
      start: `${year}-${tpl.fall.startMD}`,
      end: `${y2}-${tpl.fall.endMD}`,
      source: 'estimated'
    };
  }
  return {
    id: `${year}-${y2}-2`,
    name: `${year}-${y2} 学年第二学期（春季）`,
    start: `${y2}-${tpl.spring.startMD}`,
    end: `${y2}-${tpl.spring.endMD}`,
    source: 'estimated'
  };
}

/**
 * 学期目录：已发布校历优先（source='calendar'），之后按秋/春两季规律自动推算未来学期（source='estimated'）。
 * 覆盖到会员到期日（或至少未来 2 年），不写死任何年份；每年新校历录入后自动覆盖推算值。
 */
function buildSemesterCatalog({ membership, now = new Date(), user = null, maxTerms = 10 } = {}) {
  const known = (membership && Array.isArray(membership.SEMESTERS)) ? membership.SEMESTERS : [];
  const tpl = inferTemplates(membership);
  const byId = new Map();
  for (const s of known) byId.set(s.id, { ...s, source: 'calendar' });
  const lastKnown = known.slice().sort((a, b) => a.start.localeCompare(b.start)).pop();
  const startYear = lastKnown ? Number(lastKnown.id.slice(0, 4)) : new Date(now).getUTCFullYear();
  const expire = user && user.isVip === true && user.vipExpireAt ? new Date(user.vipExpireAt) : null;
  const horizon = new Date(now.getTime() + 2 * 365 * DAY);
  const target = expire && expire.getTime() > horizon.getTime() ? expire : horizon;
  const targetYear = new Date(target.getTime() + 180 * DAY).getUTCFullYear();
  for (let y = startYear; y <= Math.min(targetYear, startYear + 6); y++) {
    for (const term of [1, 2]) {
      const g = generateSemester(y, term, tpl);
      if (!byId.has(g.id)) byId.set(g.id, g);
    }
  }
  const t = now.getTime();
  return Array.from(byId.values())
    .filter(s => semesterEnd(s).getTime() >= t - DAY)
    .sort((a, b) => a.start.localeCompare(b.start))
    .slice(0, maxTerms);
}

function findSemester(membership, id, now = new Date(), user = null) {
  return buildSemesterCatalog({ membership, now, user, maxTerms: 24 }).find(s => s.id === id) || null;
}

/** 严格处于 [start, end] 才是「当前学期」；寒暑假返回 null */
function currentSemester(membership, now = new Date(), user = null) {
  const t = now.getTime();
  return buildSemesterCatalog({ membership, now, user, maxTerms: 24 })
    .find(s => t >= semesterStart(s).getTime() && t <= semesterEnd(s).getTime()) || null;
}

/** 当前及未来的可预设学期（已发布校历 + 按春秋季推算） */
function presetSemesters(membership, now = new Date(), user = null) {
  return buildSemesterCatalog({ membership, now, user });
}

/** 管理员预设：按学期 id 存日期；兼容旧单日期 deadline（只在其所属学期生效，避免过期后永久拦截） */
async function getAdminConfig(SystemConfig, membership = null) {
  try {
    const doc = await SystemConfig.findOne({ key: CONFIG_KEY }).lean();
    const v = doc && doc.value && typeof doc.value === 'object' ? doc.value : {};
    const deadlines = {};
    if (v.deadlines && typeof v.deadlines === 'object') {
      for (const [id, val] of Object.entries(v.deadlines)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(val || ''))) deadlines[id] = String(val);
      }
    }
    // 兼容旧配置：把单个 deadline 映射到它所属的学期
    if (!Object.keys(deadlines).length && v.deadline && membership) {
      const d = parseDayEnd(v.deadline);
      if (d) {
        const s = buildSemesterCatalog({ membership, now: d, maxTerms: 24 })
          .find(x => d >= semesterStart(x) && d <= semesterEnd(x));
        if (s) deadlines[s.id] = String(v.deadline);
      }
    }
    return {
      enabled: v.enabled === true,
      deadlines,
      note: typeof v.note === 'string' ? v.note.slice(0, 200) : '',
      updatedAt: doc && doc.updatedAt ? doc.updatedAt : null
    };
  } catch (e) {
    return { enabled: false, deadlines: {}, note: '', updatedAt: null };
  }
}

function adminDeadlineForSemester(adminCfg, sem) {
  if (!adminCfg || !adminCfg.enabled || !sem) return null;
  const raw = adminCfg.deadlines && adminCfg.deadlines[sem.id];
  const d = parseDayEnd(raw);
  if (!d || d < semesterStart(sem) || d > semesterEnd(sem)) return null;
  return { date: d, reason: 'admin', label: REASON_LABEL.admin };
}

/** 会员在该学期是否有有效权益（到期日 > 学期开始日；无到期日视为历史长期有效） */
function memberCoversSemester(user, sem) {
  if (!user || user.isVip !== true || !sem) return false;
  if (!user.vipExpireAt) return true;
  return new Date(user.vipExpireAt).getTime() > semesterStart(sem).getTime();
}

/** 读取用户按学期自设的截止日（兼容旧单字段 autoSignCustomDeadline） */
function getUserTermDeadlines(user, membership) {
  const out = {};
  const map = user && user.autoSignTermDeadlines;
  if (map && typeof map === 'object') {
    for (const [id, val] of Object.entries(map)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(val || ''))) out[id] = String(val);
    }
  }
  if (user && user.autoSignCustomDeadline && membership) {
    const d = new Date(user.autoSignCustomDeadline);
    const s = buildSemesterCatalog({ membership, now: d, maxTerms: 24 })
      .find(x => d >= semesterStart(x) && d <= semesterEnd(x));
    if (s && !out[s.id]) out[s.id] = bjDateKey(d);
  }
  return out;
}

function userDeadlineForSemester(user, sem, membership) {
  if (!sem) return null;
  const raw = getUserTermDeadlines(user, membership)[sem.id];
  const d = parseDayEnd(raw);
  if (!d || d < semesterStart(sem) || d > semesterEnd(sem)) return null;
  return { date: d, reason: 'user', label: REASON_LABEL.user };
}

/** 某学期的系统上限 = 管理员该学期预设 / 校历学期末 / 会员到期，取最早 */
function systemDeadlineForSemester({ user, now = new Date(), adminCfg, membership, sem } = {}) {
  if (!sem) return null;
  const list = [];
  const adminD = adminDeadlineForSemester(adminCfg, sem);
  if (adminD) list.push(adminD);
  list.push({ date: semesterEnd(sem), reason: 'semester', label: REASON_LABEL.semester });
  if (user && user.isVip === true && user.vipExpireAt) {
    const d = new Date(user.vipExpireAt);
    if (d.getTime() > now.getTime()) list.push({ date: d, reason: 'vip', label: REASON_LABEL.vip });
  }
  list.sort((a, b) => a.date.getTime() - b.date.getTime());
  return list[0];
}

/** 兼容旧调用：校历学期末（仅当确实处于学期内） */
function semesterDeadline(membership, now = new Date()) {
  const sem = currentSemester(membership, now);
  return sem ? { date: semesterEnd(sem), reason: 'semester', label: REASON_LABEL.semester, semester: sem } : null;
}

/** 兼容旧调用：当前系统上限 */
function getSystemDeadline({ user, now = new Date(), adminCfg, membership } = {}) {
  const sem = currentSemester(membership, now, user);
  return sem ? systemDeadlineForSemester({ user, now, adminCfg, membership, sem }) : null;
}

/** 用户实际生效截止日 = 当前学期系统上限与用户该学期自设取最早（用户只能提前停、不能延后停） */
function effectiveDeadlineForUser({ user, now = new Date(), adminCfg, membership } = {}) {
  const sem = currentSemester(membership, now, user);
  if (!sem) return null; // 假期不拦截（校历侧）
  const list = [];
  const upper = systemDeadlineForSemester({ user, now, adminCfg, membership, sem });
  if (upper) list.push(upper);
  // 管理员预设 / 用户自设即使已过期也必须保留，否则截止日一过会自动恢复签到
  const adminD = adminDeadlineForSemester(adminCfg, sem);
  if (adminD) list.push(adminD);
  const custom = userDeadlineForSemester(user, sem, membership);
  if (custom) list.push(custom);
  if (!list.length) return null;
  list.sort((a, b) => a.date.getTime() - b.date.getTime());
  return list[0];
}

/**
 * 用户按学期自设截止日的安全兜底：
 * - 仅允许预设当前及未来学期（已发布校历优先，之后按秋/春两季自动推算）
 * - 日期须落在该学期区间内、晚于当前时间
 * - 会员到期日须覆盖该学期（upgrade 后立即生效）
 * - 不得晚于该学期系统上限（管理员预设 / 校历学期末 / 会员到期，取最早）
 * - 空值 = 清除该学期自设（始终允许）
 */
function validateUserTermDeadline({ semesterId, dateStr, now = new Date(), adminCfg, membership, user } = {}) {
  const sem = findSemester(membership, semesterId, now, user);
  if (!sem) return { ok: false, message: '学期不存在' };
  const presets = presetSemesters(membership, now, user);
  if (!presets.some(s => s.id === sem.id)) return { ok: false, message: '仅支持预设当前及未来的学期' };
  const raw = String(dateStr == null ? '' : dateStr).trim();
  if (!raw) return { ok: true, date: null, semesterId: sem.id, semester: sem };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { ok: false, message: '截止日格式应为 YYYY-MM-DD' };
  const d = parseDayEnd(raw);
  if (!d) return { ok: false, message: '截止日无效' };
  if (d < semesterStart(sem) || d > semesterEnd(sem)) {
    return { ok: false, message: `截止日须在 ${sem.name}（${sem.start} ~ ${sem.end}）内` };
  }
  if (d.getTime() <= now.getTime()) return { ok: false, message: '截止日须晚于当前时间' };
  if (!memberCoversSemester(user, sem)) {
    return { ok: false, message: `你的会员在 ${sem.name} 无有效权益，续费或升级后可预设` };
  }
  const upper = systemDeadlineForSemester({ user, now, adminCfg, membership, sem });
  if (!upper) return { ok: false, message: '该学期暂无有效自动签到权益' };
  if (d.getTime() > upper.date.getTime()) {
    return { ok: false, message: `截止日不能晚于「${upper.label}」（${formatDateCN(upper.date)}）` };
  }
  return { ok: true, date: d, semesterId: sem.id, semester: sem, upper };
}

/** 兼容旧签名 */
function validateUserDeadline({ semesterId, dateStr, now = new Date(), adminCfg, membership, user } = {}) {
  const sem = semesterId || (currentSemester(membership, now, user) || {}).id;
  return validateUserTermDeadline({ semesterId: sem, dateStr, now, adminCfg, membership, user });
}

/** 界面元数据：当前及未来各学期的可预设范围、会员权限、上限与已设值（全部动态生成） */
function describePresetTerms({ user, now = new Date(), adminCfg, membership } = {}) {
  const cur = currentSemester(membership, now, user);
  const tomorrowKey = bjDateKey(new Date(now.getTime() + DAY));
  const all = presetSemesters(membership, now, user).map(sem => {
    const upper = systemDeadlineForSemester({ user, now, adminCfg, membership, sem });
    const custom = userDeadlineForSemester(user, sem, membership);
    const covered = memberCoversSemester(user, sem);
    const canSet = covered && !!upper && upper.date.getTime() > now.getTime();
    let disabledReason = '';
    if (!covered) disabledReason = '会员在该学期无有效权益，续费或升级后可预设';
    else if (!upper || upper.date.getTime() <= now.getTime()) disabledReason = '该学期已截止';
    const minKey = bjDateKey(semesterStart(sem)) > tomorrowKey ? bjDateKey(semesterStart(sem)) : tomorrowKey;
    return {
      id: sem.id,
      name: sem.name,
      start: sem.start,
      end: sem.end,
      source: sem.source || 'calendar',
      sourceText: sem.source === 'estimated' ? '按春秋季推算，以学校校历通知为准' : '已发布校历',
      isCurrent: !!(cur && cur.id === sem.id),
      covered,
      canSet,
      disabledReason,
      customDateKey: custom ? bjDateKey(custom.date) : null,
      minDateKey: minKey,
      maxDateKey: upper ? bjDateKey(upper.date) : null,
      maxDateText: upper ? formatDateCN(upper.date) : null,
      maxLabel: upper ? upper.label : null
    };
  });
  // 会员不再覆盖的远期学期不再展示；至少保留 2 个（当前 + 下一，便于升级引导）；管理员端不过滤
  if (!user) return all;
  const stop = all.findIndex(t => !t.covered && !t.isCurrent);
  return stop < 0 ? all : all.slice(0, Math.max(2, stop));
}

/** 自动签到是否被截止日/暂停拦截 */
function checkAutoSignAllowed({ user, now = new Date(), adminCfg, membership, paused = false } = {}) {
  if (paused) return { allowed: false, reason: 'paused', label: '管理员暂停' };
  const deadline = effectiveDeadlineForUser({ user, now, adminCfg, membership });
  if (deadline && now.getTime() > deadline.date.getTime()) {
    return { allowed: false, reason: deadline.reason, label: deadline.label, date: deadline.date };
  }
  return { allowed: true, reason: deadline ? deadline.reason : 'none', date: deadline ? deadline.date : null };
}

function emailHtml(content) {
  return '<div style="max-width:520px;margin:0 auto;padding:22px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif;color:#1f2937;">'
    + '<h2 style="margin:0 0 16px;font-size:18px;color:#1a4be0;">AG 智能考勤 · ' + TITLE + '</h2>'
    + '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:18px;line-height:1.85;font-size:14px;">'
    + content.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')
    + '</div>'
    + '<p style="margin:18px 0 0;text-align:center;color:#94a3b8;font-size:12px;">此通知由 AG 智能考勤自动发送，无需回复</p>'
    + '</div>';
}

async function getState(SystemConfig) {
  const doc = await SystemConfig.findOne({ key: STATE_KEY }).lean().catch(() => null);
  return (doc && doc.value && typeof doc.value === 'object') ? doc.value : {};
}

async function saveState(SystemConfig, all) {
  await SystemConfig.updateOne({ key: STATE_KEY }, { $set: { key: STATE_KEY, value: all, updatedAt: new Date() } }, { upsert: true });
}

/**
 * 提前 3 天提醒「自动签到即将到期」：不是催续费广告，而是告知自动签到将停止 + 续费入口。
 * 幂等：按「截止日 + 学号」只发一次；站内通知必发，邮件/微信按用户通知偏好。
 */
async function runDeadlineNotice({
  mongoose, User, SystemConfig, membership, notifyPrefs, wxpusher,
  resendKey, getWxpusherConfig, dryRun = false, force = false
} = {}) {
  const now = new Date();
  const adminCfg = await getAdminConfig(SystemConfig, membership);
  const state = await getState(SystemConfig);
  const wxCfg = getWxpusherConfig ? await getWxpusherConfig() : {};
  const users = await User.find({
    isGuest: { $ne: true }, source: { $ne: 'market' }, studentId: { $not: /^guest_/ }, isTestAccount: { $ne: true }, role: 'user'
  }).select('studentId email emailVerified wxpusherUid notifyChannels notifyLevel notifyUpdatedAt notices isVip vipExpireAt vipTier autoSignCustomDeadline autoSignTermDeadlines')
    .lean();

  const stat = {
    totalUsers: users.length, due: 0, inApp: 0, email: 0, wechat: 0,
    skippedDone: 0, skippedNoChannel: 0, failed: 0, dryRun, adminCfg
  };

  for (const u of users) {
    const deadline = effectiveDeadlineForUser({ user: u, now, adminCfg, membership });
    if (!deadline) continue;
    const diff = deadline.date.getTime() - now.getTime();
    if (diff < 0 || (diff > LEAD_DAYS * DAY && !force)) continue;
    stat.due++;

    const sid = u.studentId;
    const tag = 'autosign-expire-' + bjDateKey(deadline.date);
    const sentSet = new Set((state[tag] && state[tag].users) || []);
    if (sentSet.has(sid)) { stat.skippedDone++; continue; }

    const prefs = notifyPrefs.resolveNotifySettings(u);
    const channels = prefs.channels || [];
    const content = '你的自动签到将于 ' + formatDateCN(deadline.date) + '（' + deadline.label + '）停止，手动签到不受影响。'
      + '如需继续使用，可在【会员】页续费，或在【自动签到】页查看设置。';
    const hasInApp = (u.notices || []).some(n => n.tag === tag);
    const canEmail = channels.includes('email') && !!u.email && !!u.emailVerified && !!resendKey;
    const canWechat = channels.includes('wechat') && !!u.wxpusherUid && !!wxCfg.appToken;
    if (hasInApp && !canEmail && !canWechat) { stat.skippedDone++; continue; }
    if (!hasInApp && !canEmail && !canWechat) stat.skippedNoChannel++;

    if (dryRun) {
      if (!hasInApp) stat.inApp++;
      if (canEmail) stat.email++;
      if (canWechat) stat.wechat++;
      continue;
    }

    if (!hasInApp) {
      try {
        await User.updateOne({ _id: u._id }, {
          $push: { notices: { $each: [{ title: TITLE, content, level: 'warning', tag, createdAt: new Date() }], $slice: -10 } }
        });
        stat.inApp++;
      } catch (e) { stat.failed++; }
    }

    if (canEmail) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        const r = await fetch('https://api.resend.com/emails', {
          method: 'POST', signal: ctrl.signal,
          headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: 'AG工作室 <noreply@agai.online>', to: u.email, subject: TITLE, html: emailHtml(content) })
        });
        clearTimeout(timer);
        if (r.ok) stat.email++; else stat.failed++;
      } catch (e) { stat.failed++; }
      await new Promise(r => setTimeout(r, 220));
    }

    if (canWechat) {
      try {
        const r = await wxpusher.sendToUid(wxCfg.appToken, u.wxpusherUid, SUMMARY, content);
        if (r && r.ok) stat.wechat++; else stat.failed++;
      } catch (e) { stat.failed++; }
      await new Promise(r => setTimeout(r, 220));
    }

    sentSet.add(sid);
    state[tag] = { users: Array.from(sentSet), sentAt: new Date().toISOString() };
  }

  if (!dryRun && Object.keys(state).length) {
    await saveState(SystemConfig, state).catch(e => console.error('保存到期提醒幂等状态失败:', e.message));
  }
  console.log('⏳ 自动签到到期提醒:', JSON.stringify(stat));
  return stat;
}

module.exports = {
  DAY, LEAD_DAYS, TITLE, SUMMARY, CONFIG_KEY, STATE_KEY, REASON_LABEL,
  bjDateKey, formatDateCN, parseDayEnd, semesterStart, semesterEnd,
  inferTemplates, generateSemester, buildSemesterCatalog,
  currentSemester, presetSemesters, findSemester, getAdminConfig, adminDeadlineForSemester,
  memberCoversSemester, getUserTermDeadlines, userDeadlineForSemester,
  systemDeadlineForSemester, semesterDeadline, getSystemDeadline,
  effectiveDeadlineForUser, validateUserTermDeadline, validateUserDeadline,
  describePresetTerms, checkAutoSignAllowed, runDeadlineNotice
};

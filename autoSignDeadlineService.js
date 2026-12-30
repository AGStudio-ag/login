// 学期自动签到截止日：管理员预设 / 校历学期末 / 会员到期，取最早；提前 3 天提醒（幂等，三渠道）
// 一期不开放用户自设截止日，下学期再加跨学期预设与用户自设。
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

async function getAdminConfig(SystemConfig) {
  try {
    const doc = await SystemConfig.findOne({ key: CONFIG_KEY }).lean();
    const v = doc && doc.value && typeof doc.value === 'object' ? doc.value : {};
    return {
      enabled: v.enabled === true,
      deadline: typeof v.deadline === 'string' ? v.deadline : '',
      note: typeof v.note === 'string' ? v.note.slice(0, 200) : '',
      updatedAt: doc && doc.updatedAt ? doc.updatedAt : null
    };
  } catch (e) {
    return { enabled: false, deadline: '', note: '', updatedAt: null };
  }
}

/** 校历学期末日（仅当当前确实处于某个学期内时生效，假期不拦截） */
function semesterDeadline(membership, now) {
  if (!membership || !membership.semesterForDate) return null;
  const s = membership.semesterForDate(now);
  if (!s) return null;
  const st = new Date(s.start + 'T00:00:00+08:00').getTime();
  const en = new Date(s.end + 'T23:59:59+08:00').getTime();
  if (now.getTime() < st || now.getTime() > en) return null;
  return { date: new Date(en), reason: 'semester', label: REASON_LABEL.semester, semester: s };
}

/** 系统上限 = 管理员预设、校历学期末、会员到期，取最早（不含用户自设） */
function getSystemDeadline({ user, now = new Date(), adminCfg, membership } = {}) {
  const list = [];
  if (adminCfg && adminCfg.enabled && adminCfg.deadline) {
    const d = parseDayEnd(adminCfg.deadline);
    if (d) list.push({ date: d, reason: 'admin', label: REASON_LABEL.admin });
  }
  const sem = semesterDeadline(membership, now);
  if (sem) list.push(sem);
  if (user && user.isVip === true && user.vipExpireAt) {
    const d = new Date(user.vipExpireAt);
    if (d.getTime() > now.getTime()) list.push({ date: d, reason: 'vip', label: REASON_LABEL.vip });
  }
  if (!list.length) return null;
  list.sort((a, b) => a.date.getTime() - b.date.getTime());
  return list[0];
}

/** 用户的实际自动签到截止日 = 系统上限与用户自设取最早（用户只能提前停、不能延后停） */
function effectiveDeadlineForUser({ user, now = new Date(), adminCfg, membership } = {}) {
  const list = [];
  const upper = getSystemDeadline({ user, now, adminCfg, membership });
  if (upper) list.push(upper);
  if (user && user.autoSignCustomDeadline) {
    const d = new Date(user.autoSignCustomDeadline);
    if (d.getTime() > now.getTime()) list.push({ date: d, reason: 'user', label: REASON_LABEL.user });
  }
  if (!list.length) return null;
  list.sort((a, b) => a.date.getTime() - b.date.getTime());
  return list[0];
}

/** 用户自设截止日的安全兜底：只能提前、不能延后，不能跨学期，不能填过去 */
function validateUserDeadline({ dateStr, now = new Date(), adminCfg, membership, user } = {}) {
  const raw = String(dateStr == null ? '' : dateStr).trim();
  if (!raw) return { ok: true, date: null }; // 空 = 清除自设
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { ok: false, message: '截止日格式应为 YYYY-MM-DD' };
  const d = parseDayEnd(raw);
  if (!d) return { ok: false, message: '截止日无效' };
  if (raw <= bjDateKey(now)) return { ok: false, message: '截止日须晚于今天' };
  if (!semesterDeadline(membership, now)) {
    return { ok: false, message: '假期期间暂不支持设置截止日，下学期开学后可设' };
  }
  const upper = getSystemDeadline({ user, now, adminCfg, membership });
  if (!upper) return { ok: false, message: '当前无有效自动签到权益，暂不能设置截止日' };
  if (d.getTime() > upper.date.getTime()) {
    return { ok: false, message: `截止日不能晚于「${upper.label}」（${formatDateCN(upper.date)}）` };
  }
  return { ok: true, date: d, upper };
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
  const adminCfg = await getAdminConfig(SystemConfig);
  const state = await getState(SystemConfig);
  const wxCfg = getWxpusherConfig ? await getWxpusherConfig() : {};
  const users = await User.find({
    isGuest: { $ne: true }, source: { $ne: 'market' }, studentId: { $not: /^guest_/ }, role: 'user'
  }).select('studentId email emailVerified wxpusherUid notifyChannels notifyLevel notifyUpdatedAt notices isVip vipExpireAt vipTier autoSignCustomDeadline')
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
  bjDateKey, formatDateCN, parseDayEnd, getAdminConfig, semesterDeadline,
  getSystemDeadline, effectiveDeadlineForUser, validateUserDeadline,
  checkAutoSignAllowed, runDeadlineNotice
};

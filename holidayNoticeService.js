// 假期自动签到关闭提醒（按校历自动触发，每学期每用户只发一次）
// 渠道：站内通知（登录即见）+ 用户通知偏好（邮件 / 微信 WxPusher）
const DAY = 24 * 3600 * 1000;
const LEAD_DAYS = 7; // 学期结束前 7 天进入提醒窗口
const SITE_URL = 'https://login.agai.online';
const STATE_KEY = 'holiday_notice_state';
const TITLE = '假期自动签到关闭提醒';
const SUMMARY = '假期将至，建议自行关闭自动签到';
const CONTENT = '假期将至，自动签到不会自动暂停。正常请假不会有影响，但期间仍会收到签到结果通知。'
  + '如需避免打扰，请登录 ' + SITE_URL + ' ，在【自动签到】页面自行关闭。';

function bjTime(s, endOfDay = false) {
  return new Date(s + (endOfDay ? 'T23:59:59+08:00' : 'T00:00:00+08:00')).getTime();
}

/** 按校历计算当前是否处于假期提醒窗口 */
function getHolidayWindow(semesters, now = new Date()) {
  const list = Array.isArray(semesters) ? semesters : [];
  const t = now.getTime();
  for (let i = 0; i < list.length; i++) {
    const cur = list[i];
    const next = list[i + 1];
    const start = bjTime(cur.end) - LEAD_DAYS * DAY;
    const end = next ? bjTime(next.start) - 1000 : bjTime(cur.end) + 60 * DAY;
    if (t >= start && t <= end) {
      return {
        holidayId: cur.id + '-holiday',
        semester: cur.name,
        semesterEnd: cur.end,
        nextSemesterStart: next ? next.start : null,
        windowStart: new Date(start).toISOString(),
        windowEnd: new Date(end).toISOString(),
        daysToEnd: Math.max(0, Math.ceil((bjTime(cur.end, true) - t) / DAY))
      };
    }
  }
  return null;
}

function emailHtml(content) {
  return '<div style="max-width:520px;margin:0 auto;padding:22px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif;color:#1f2937;">'
    + '<h2 style="margin:0 0 16px;font-size:18px;color:#1a4be0;">AG 智能考勤 · ' + TITLE + '</h2>'
    + '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:18px;line-height:1.85;font-size:14px;">'
    + content.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')
      .replace(SITE_URL, '<a href="' + SITE_URL + '" style="color:#1a4be0;font-weight:600;">' + SITE_URL + '</a>')
    + '</div>'
    + '<p style="margin:18px 0 0;text-align:center;color:#94a3b8;font-size:12px;">此通知由 AG 智能考勤自动发送，无需回复</p>'
    + '</div>';
}

async function getState(SystemConfig, holidayId) {
  const doc = await SystemConfig.findOne({ key: STATE_KEY }).lean().catch(() => null);
  const all = (doc && doc.value && typeof doc.value === 'object') ? doc.value : {};
  return { all, cur: all[holidayId] || { sentAt: null, users: [] } };
}

async function saveState(SystemConfig, all, holidayId, cur) {
  all[holidayId] = cur;
  await SystemConfig.updateOne({ key: STATE_KEY }, { $set: { key: STATE_KEY, value: all, updatedAt: new Date() } }, { upsert: true });
}

/**
 * 执行一次假期提醒。幂等：每学期每个用户只发一次站内/邮件/微信。
 * 返回统计信息，绝不抛异常影响主服务。
 */
async function runHolidayNotice({
  mongoose, User, SystemConfig, membership, notifyPrefs, wxpusher,
  resendKey, getWxpusherConfig, dryRun = false, force = false
} = {}) {
  const now = new Date();
  const window = getHolidayWindow(membership.SEMESTERS, now);
  if (!window && !force) return { skipped: 'not_in_window', now: now.toISOString() };
  // 手动提前发送时，沿用所属学期的 holidayId，避免到校历窗口时重复发同一批用户
  const sem = window ? null : (membership.semesterForDate(now) || membership.SEMESTERS[membership.SEMESTERS.length - 1]);
  const holidayId = window ? window.holidayId : (sem ? sem.id + '-holiday' : 'manual-' + now.toISOString().slice(0, 10));
  const { all, cur } = await getState(SystemConfig, holidayId);
  const sentSet = new Set(cur.users || []);
  const wxCfg = getWxpusherConfig ? await getWxpusherConfig() : {};

  const users = await User.find({
    isGuest: { $ne: true },
    source: { $ne: 'market' },
    studentId: { $not: /^guest_/ },
    isTestAccount: { $ne: true },
    role: 'user'
  }).select('studentId email emailVerified wxpusherUid notifyChannels notifyLevel notifyUpdatedAt notices').lean();

  const stat = {
    holidayId, window: window || (sem ? { holidayId, semester: sem.name, semesterEnd: sem.end, manual: true } : null), dryRun, totalUsers: users.length,
    inApp: 0, email: 0, wechat: 0, skippedDone: 0, skippedNoChannel: 0, failed: 0
  };

  for (const u of users) {
    const sid = u.studentId;
    if (sentSet.has(sid)) { stat.skippedDone++; continue; }
    const prefs = notifyPrefs.resolveNotifySettings(u);
    const channels = prefs.channels || [];
    const hasInApp = (u.notices || []).some(n => n.tag === holidayId);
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

    // 1) 站内通知：登录即见，不消耗邮件额度
    if (!hasInApp) {
      try {
        await User.updateOne({ _id: u._id }, {
          $push: { notices: { $each: [{ title: TITLE, content: CONTENT, level: 'warning', tag: holidayId, createdAt: new Date() }], $slice: -10 } }
        });
        stat.inApp++;
      } catch (e) { stat.failed++; }
    }

    // 2) 邮件（按用户通知偏好）
    if (canEmail) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        const r = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          signal: ctrl.signal,
          headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: 'AG工作室 <noreply@agai.online>',
            to: u.email,
            subject: TITLE,
            html: emailHtml(CONTENT)
          })
        });
        clearTimeout(timer);
        if (r.ok) stat.email++; else stat.failed++;
      } catch (e) { stat.failed++; }
      await new Promise(r => setTimeout(r, 220));
    }

    // 3) 微信 WxPusher（按用户通知偏好）
    if (canWechat) {
      try {
        const r = await wxpusher.sendToUid(wxCfg.appToken, u.wxpusherUid, SUMMARY, CONTENT);
        if (r && r.ok) stat.wechat++; else stat.failed++;
      } catch (e) { stat.failed++; }
      await new Promise(r => setTimeout(r, 220));
    }

    sentSet.add(sid);
  }

  if (!dryRun) {
    cur.users = Array.from(sentSet);
    cur.sentAt = new Date().toISOString();
    cur.stat = { inApp: stat.inApp, email: stat.email, wechat: stat.wechat };
    await saveState(SystemConfig, all, holidayId, cur);
  }
  console.log('📅 假期自动签到提醒:', JSON.stringify(stat));
  return stat;
}

module.exports = { getHolidayWindow, runHolidayNotice, TITLE, CONTENT, SUMMARY, LEAD_DAYS };

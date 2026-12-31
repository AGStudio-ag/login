// 学习中心（一期）：课表 + 作业/考试 DDL + 每日站内提醒（只保存用户自己录入的数据，不对接/模拟学习通）
const mongoose = require('mongoose');

const DAY_LABELS = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const KIND_LABELS = { homework: '作业', exam: '考试', other: '其他' };
const MAX_COURSES = 60;
const MAX_DEADLINES = 200;

const studyCourseSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 60 },
  teacher: { type: String, default: '', trim: true, maxlength: 40 },
  location: { type: String, default: '', trim: true, maxlength: 60 },
  dayOfWeek: { type: Number, min: 1, max: 7, required: true },
  startTime: { type: String, default: '08:00' },
  endTime: { type: String, default: '09:40' },
  startWeek: { type: Number, default: 1, min: 1, max: 30 },
  endWeek: { type: Number, default: 18, min: 1, max: 30 },
  note: { type: String, default: '', maxlength: 200 },
  // 数据来源标记（手动 / 粘贴 / 学习通 / 教务 / Excel / CSV）与导入批次（用于撤销）
  source: { type: String, enum: ['manual', 'paste', 'chaoxing', 'academic', 'excel', 'csv', 'txt'], default: 'manual' },
  importBatchId: { type: mongoose.Schema.Types.ObjectId, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});
studyCourseSchema.index({ userId: 1, dayOfWeek: 1, startTime: 1 });

const studyDeadlineSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title: { type: String, required: true, trim: true, maxlength: 100 },
  kind: { type: String, enum: ['homework', 'exam', 'other'], default: 'homework' },
  course: { type: String, default: '', trim: true, maxlength: 60 },
  dueAt: { type: Date, required: true },
  note: { type: String, default: '', maxlength: 300 },
  done: { type: Boolean, default: false },
  doneAt: { type: Date, default: null },
  source: { type: String, enum: ['manual', 'paste', 'chaoxing', 'academic', 'excel', 'csv', 'txt'], default: 'manual' },
  importBatchId: { type: mongoose.Schema.Types.ObjectId, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});
studyDeadlineSchema.index({ userId: 1, dueAt: 1 });

const StudyCourse = mongoose.model('StudyCourse', studyCourseSchema);
const StudyDeadline = mongoose.model('StudyDeadline', studyDeadlineSchema);

// 二期：学习计划（按天）+ 番茄钟自习记录
const studyPlanSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  date: { type: String, required: true }, // YYYY-MM-DD（北京时间）
  title: { type: String, required: true, trim: true, maxlength: 80 },
  startTime: { type: String, default: '' },
  endTime: { type: String, default: '' },
  done: { type: Boolean, default: false },
  doneAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});
studyPlanSchema.index({ userId: 1, date: 1, startTime: 1 });

const studySessionSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  date: { type: String, required: true }, // YYYY-MM-DD（北京时间）
  minutes: { type: Number, required: true, min: 1, max: 300 },
  label: { type: String, default: '', trim: true, maxlength: 40 },
  startedAt: { type: Date, default: null },
  endedAt: { type: Date, default: Date.now },
  createdAt: { type: Date, default: Date.now }
});
studySessionSchema.index({ userId: 1, date: 1 });

const StudyPlan = mongoose.model('StudyPlan', studyPlanSchema);
const StudySession = mongoose.model('StudySession', studySessionSchema);

// 三期：错题本（含 AI 讲思路结果）
const studyMistakeSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  course: { type: String, default: '', trim: true, maxlength: 60 },
  question: { type: String, required: true, maxlength: 2000 },
  myAnswer: { type: String, default: '', maxlength: 1000 },
  correctAnswer: { type: String, default: '', maxlength: 1000 },
  analysis: { type: String, default: '', maxlength: 4000 },
  mastered: { type: Boolean, default: false },
  masteredAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});
studyMistakeSchema.index({ userId: 1, mastered: 1, createdAt: -1 });

const StudyMistake = mongoose.model('StudyMistake', studyMistakeSchema);

// 统一导入中心：导入批次（记录新增 id 与更新前快照，支持整批撤销）
const studyImportBatchSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  source: { type: String, default: 'paste' },
  note: { type: String, default: '', maxlength: 120 },
  createdCourseIds: [{ type: mongoose.Schema.Types.ObjectId }],
  createdDeadlineIds: [{ type: mongoose.Schema.Types.ObjectId }],
  updatedCourses: [{ id: mongoose.Schema.Types.ObjectId, before: mongoose.Schema.Types.Mixed }],
  updatedDeadlines: [{ id: mongoose.Schema.Types.ObjectId, before: mongoose.Schema.Types.Mixed }],
  counts: mongoose.Schema.Types.Mixed,
  undone: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now }
});
const StudyImportBatch = mongoose.model('StudyImportBatch', studyImportBatchSchema);

function pad2(n) { return String(n).padStart(2, '0'); }

function bjDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** 北京时间星期几：1=周一 ... 7=周日 */
function bjDayOfWeek(date = new Date()) {
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'short' }).format(date);
  const map = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  return map[wd] || 1;
}

/** 'HH:MM' 或 'H:MM' → 'HH:MM'，非法返回 '' */
function parseTime(str) {
  const m = String(str || '').trim().match(/^(\d{1,2})[:：](\d{2})$/);
  if (!m) return '';
  const h = Number(m[1]), min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return '';
  return pad2(h) + ':' + pad2(min);
}

function addMinutes(hhmm, mins) {
  const [h, m] = hhmm.split(':').map(Number);
  let total = h * 60 + m + mins;
  if (total > 23 * 60 + 59) total = 23 * 60 + 59;
  return pad2(Math.floor(total / 60)) + ':' + pad2(total % 60);
}

/** 周几：周一/星期一/礼拜一/一/1 ... 周日/周天/星期日/7 */
function parseDayOfWeek(str) {
  let s = String(str || '').trim();
  if (/^[1-7]$/.test(s)) return Number(s);
  s = s.replace(/^(周|星期|礼拜)/, '');
  const map = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 7, '天': 7 };
  return map[s] || 0;
}

/** 解析截止时间：带时区后缀（Z 或 ±HH:MM）按绝对时间；否则按北京时间（Asia/Shanghai）理解 */
function parseDueAt(input) {
  const s = String(input == null ? '' : input).trim();
  if (!s) return null;
  // 已经带时区的 ISO 字符串（如 2027-01-06T15:59:00.000Z）→ 直接按绝对时间解析，不能再当北京时间
  if (/T\d{1,2}:\d{2}/.test(s) && /(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const d = new Date(s);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  let m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})/);
  if (m) {
    const d = new Date(`${m[1]}T${pad2(m[2])}:${m[3]}:00+08:00`);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  m = s.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (m) {
    const d = new Date(`${m[1]}T23:59:00+08:00`);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d : null;
}

/** 当前学期与周次（按校历；假期返回下一学期、周次 0） */
function weekInfo(membership, now = new Date()) {
  const sem = membership && membership.semesterForDate ? membership.semesterForDate(now) : null;
  if (!sem) return { semester: null, week: 0, totalWeeks: 0, inSemester: false };
  const start = new Date(sem.start + 'T00:00:00+08:00').getTime();
  const end = new Date(sem.end + 'T23:59:59+08:00').getTime();
  const t = now.getTime();
  const inSemester = t >= start && t <= end;
  const week = t < start ? 0 : Math.min(30, Math.floor((t - start) / (7 * 86400000)) + 1);
  const totalWeeks = Math.ceil((end - start + 1) / (7 * 86400000));
  return {
    semester: { id: sem.id, name: sem.name, start: sem.start, end: sem.end },
    week, totalWeeks, inSemester
  };
}

function courseInWeek(course, week) {
  if (!week) return true;
  return Number(course.startWeek || 1) <= week && Number(course.endWeek || 18) >= week;
}

/** 宽松解析（OCR 文本常见：无逗号空格分隔）：必须含「周几 + HH:MM」 */
function parseLooseCourseLine(line) {
  const raw = String(line || '').replace(/[｜|]/g, ' ').replace(/\s+/g, ' ').trim();
  const dayMatch = raw.match(/(?:周|星期|礼拜)\s*([一二三四五六日天1-7])/);
  if (!dayMatch) return null;
  const dayMap = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 7, '天': 7 };
  const day = /^[1-7]$/.test(dayMatch[1]) ? Number(dayMatch[1]) : dayMap[dayMatch[1]];
  if (!day) return null;
  const rangeMatch = raw.match(/(\d{1,2})[:：](\d{2})\s*[-~至到]\s*(\d{1,2})[:：](\d{2})/);
  const singleMatch = rangeMatch ? null : raw.match(/(\d{1,2})[:：](\d{2})/);
  const start = rangeMatch ? parseTime(rangeMatch[1] + ':' + rangeMatch[2]) : (singleMatch ? parseTime(singleMatch[1] + ':' + singleMatch[2]) : '');
  if (!start) return null;
  const end = rangeMatch ? parseTime(rangeMatch[3] + ':' + rangeMatch[4]) : addMinutes(start, 100);
  let startWeek = 1, endWeek = 18;
  let rest = raw
    .replace(dayMatch[0], ' ')
    .replace(rangeMatch ? rangeMatch[0] : singleMatch[0], ' ')
    .replace(/(\d{1,2})\s*[-~]\s*(\d{1,2})\s*周/g, (m, a, b) => {
      const x = Number(a), y = Number(b);
      if (x >= 1 && y >= x && y <= 30) { startWeek = x; endWeek = y; }
      return ' ';
    })
    .replace(/第?\s*\d{1,2}\s*[-~]\s*\d{1,2}\s*节/g, ' ')
    .replace(/\s+/g, ' ').trim();
  rest = rest.replace(/^[0-9.、\-·\[\]【】()（）]+/, '').trim();
  if (!rest) return null;
  const tokens = rest.split(/\s+/).filter(t => t && !/^\d{1,2}[:：]\d{2}$/.test(t));
  const name = (tokens.shift() || '').slice(0, 60);
  if (!name) return null;
  let location = '', teacher = '';
  for (const tk of tokens) {
    if (!location && /[A-Za-z0-9]|楼|室|馆|场|教|机|中心|校区/.test(tk)) location = tk;
    else if (!teacher) teacher = tk;
  }
  return {
    name, dayOfWeek: day, startTime: start, endTime: end || addMinutes(start, 100),
    location: location.slice(0, 60), teacher: teacher.slice(0, 40), startWeek, endWeek
  };
}

/**
 * 批量粘贴课表：每行一门课，逗号/制表符/竖线分隔
 * 格式：课程名, 周几, 开始时间, 结束时间, 地点, 教师, 周次范围（后 5 项可缺省，时间缺省按 08:00-09:40 / 开始+100分钟）
 * 也兼容 OCR/空格分隔的宽松格式：高等数学 周一 08:00-09:40 教A101；无法确认的行会进入 errors 由用户修改。
 */
function parseCoursesText(text) {
  const out = { items: [], errors: [] };
  const lines = String(text || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    const parts = line.split(/[,\t，|]/).map(x => x.trim()).filter(Boolean);
    if (parts.length < 2) {
      const loose = parseLooseCourseLine(line);
      if (loose) { out.items.push(loose); return; }
      out.errors.push({ line: lineNo, text: line, reason: '无法识别：至少需要「课程名, 周几, 开始时间」' });
      return;
    }
    const name = parts[0].slice(0, 60);
    let day = 0, start = '', end = '', location = '', teacher = '', startWeek = 1, endWeek = 18;
    const rest = [];
    for (let i = 1; i < parts.length; i++) {
      const p = parts[i];
      if (!day) { const d = parseDayOfWeek(p); if (d) { day = d; continue; } }
      const t = parseTime(p);
      if (t) { if (!start) start = t; else if (!end) end = t; continue; }
      const r = p.match(/^(\d{1,2})\s*[-~至]\s*(\d{1,2})\s*周?$/);
      if (r) {
        const a = Number(r[1]), b = Number(r[2]);
        if (a >= 1 && b >= a && b <= 30) { startWeek = a; endWeek = b; continue; }
      }
      rest.push(p);
    }
    if (!day || !start) {
      const loose = parseLooseCourseLine(line);
      if (loose) { out.items.push(loose); return; }
      out.errors.push({ line: lineNo, text: line, reason: !day ? '缺少周几（如 周一）' : '缺少开始时间（如 08:00）' });
      return;
    }
    if (!end) end = addMinutes(start, 100);
    location = (rest[0] || '').slice(0, 60);
    teacher = (rest[1] || '').slice(0, 40);
    out.items.push({ name, dayOfWeek: day, startTime: start, endTime: end, location, teacher, startWeek, endWeek });
  });
  return out;
}

/**
 * 批量粘贴 DDL：每行「YYYY-MM-DD HH:mm 标题 #课程 @类型」，时间可只写日期（默认 23:59）
 */
function parseDeadlinesText(text) {
  const out = { items: [], errors: [] };
  const lines = String(text || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    const m = line.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2}))?\s+(.+)$/);
    if (!m) { out.errors.push({ line: lineNo, text: line, reason: '格式：YYYY-MM-DD HH:mm 标题 [#课程] [@exam]' }); return; }
    const due = parseDueAt(m[2] ? `${m[1]} ${m[2]}:${m[3]}` : m[1]);
    if (!due) { out.errors.push({ line: lineNo, text: line, reason: '截止时间无效' }); return; }
    let rest = m[4];
    let course = '';
    let kind = 'homework';
    rest = rest.replace(/#([^\s#]+)/g, (_, c) => { if (!course) course = c.slice(0, 60); return ''; });
    rest = rest.replace(/@(homework|exam|other)\b/gi, (_, k) => { kind = k.toLowerCase(); return ''; });
    const title = rest.replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!title) { out.errors.push({ line: lineNo, text: line, reason: '缺少标题' }); return; }
    out.items.push({ title, dueAt: due.toISOString(), kind, course });
  });
  return out;
}

function fmtDue(dueAt, now = new Date()) {
  const d = new Date(dueAt);
  const diff = d.getTime() - now.getTime();
  const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  const dayKey = bjDateKey(d);
  const todayKey = bjDateKey(now);
  const tomorrowKey = bjDateKey(new Date(now.getTime() + 24 * 3600 * 1000));
  if (diff < 0) return '已逾期';
  if (dayKey === todayKey) return '今天 ' + time;
  if (dayKey === tomorrowKey) return '明天 ' + time;
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric' }).format(d) + ' ' + time;
}

/**
 * 每日 09:40 站内提醒：今天有课 或 24h 内有未完成 DDL / 已逾期。
 * 只写站内通知（不邮件/微信），按「日期 + 用户」幂等。
 */
async function runDailyStudyNotice({ User, membership, now = new Date(), dryRun = false } = {}) {
  const day = bjDayOfWeek(now);
  const wi = weekInfo(membership, now);
  const tag = 'study-daily-' + bjDateKey(now);
  const soon = new Date(now.getTime() + 24 * 3600 * 1000);
  const [courseUserIds, deadlineUserIds] = await Promise.all([
    StudyCourse.distinct('userId'),
    StudyDeadline.distinct('userId', { done: false, dueAt: { $lte: soon } })
  ]);
  const ids = Array.from(new Set([...courseUserIds, ...deadlineUserIds].map(String)));
  if (!ids.length) return { tag, users: 0, sent: 0, dryRun };
  const users = await User.find({
    _id: { $in: ids }, role: 'user', isGuest: { $ne: true }, isTestAccount: { $ne: true }, isActive: { $ne: false }
  }).select('studentId notices').lean();

  let sent = 0;
  for (const u of users) {
    if ((u.notices || []).some(n => n.tag === tag)) continue;
    const courses = await StudyCourse.find({ userId: u._id, dayOfWeek: day }).lean();
    const todayCourses = courses.filter(c => courseInWeek(c, wi.week)).sort((a, b) => a.startTime.localeCompare(b.startTime));
    const deadlines = await StudyDeadline.find({ userId: u._id, done: false, dueAt: { $lte: soon } }).sort({ dueAt: 1 }).limit(5).lean();
    if (!todayCourses.length && !deadlines.length) continue;

    const parts = [];
    if (todayCourses.length) {
      parts.push('今日课程：' + todayCourses.map(c => `${c.name} ${c.startTime}${c.location ? ' ' + c.location : ''}`).join('、'));
    }
    if (deadlines.length) {
      parts.push('待办：' + deadlines.map(d => `${d.title}（${fmtDue(d.dueAt, now)}）`).join('、'));
    }
    const content = parts.join('；').slice(0, 400) + '。';
    if (dryRun) { sent++; continue; }
    await User.updateOne({ _id: u._id }, {
      $push: { notices: { $each: [{ title: '学习提醒 · 今日课程与待办', content, level: 'info', tag, createdAt: new Date() }], $slice: -10 } }
    });
    sent++;
  }
  return { tag, users: users.length, sent, dryRun };
}

/** 本周周一~周日的日期 key（北京时间） */
function bjWeekRange(now = new Date()) {
  const day = bjDayOfWeek(now);
  const todayStart = new Date(bjDateKey(now) + 'T00:00:00+08:00').getTime();
  const monday = new Date(todayStart - (day - 1) * 86400000);
  const sunday = new Date(monday.getTime() + 6 * 86400000);
  return { from: bjDateKey(monday), to: bjDateKey(sunday), today: bjDateKey(now) };
}

function isValidDateKey(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(str || ''))) return false;
  const d = new Date(str + 'T00:00:00+08:00');
  return Number.isFinite(d.getTime()) && bjDateKey(d) === str;
}

/** 自习/番茄钟统计（今日 + 本周），数据量小用 find 后内存汇总 */
async function focusSummary(userId, now = new Date()) {
  const { from, to, today } = bjWeekRange(now);
  const sessions = await StudySession.find({ userId, date: { $gte: from, $lte: to } })
    .select('date minutes').lean();
  let todayMinutes = 0, todayCount = 0, weekMinutes = 0;
  for (const s of sessions) {
    const m = Number(s.minutes) || 0;
    weekMinutes += m;
    if (s.date === today) { todayMinutes += m; todayCount++; }
  }
  return { todayMinutes, todayCount, weekMinutes, today, weekFrom: from, weekTo: to };
}

/* ============================================================
   统一导入中心（阶段一）：格式识别 / 归一化 / 去重 key / ICS 导出
   ============================================================ */
const IMPORT_SOURCES = ['manual', 'paste', 'chaoxing', 'academic', 'excel', 'csv', 'txt'];

function bjDateTimeKey(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).format(date);
}

function courseDedupeKey(c) {
  return [String(c.name || '').trim(), Number(c.dayOfWeek) || 0, String(c.startTime || '')].join('|');
}
function deadlineDedupeKey(d) {
  const t = d.dueAt instanceof Date ? d.dueAt : new Date(d.dueAt);
  // 用 UTC ISO 到分钟作为 key，避免 Intl 格式差异与时区歧义
  return [String(d.title || '').trim(), Number.isFinite(t.getTime()) ? t.toISOString().slice(0, 16) : ''].join('|');
}

/** 规范化课程（来自前端回传或解析结果） */
function normalizeCourseItem(raw, source = 'paste') {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim().slice(0, 60);
  const day = Number(raw.dayOfWeek);
  const start = parseTime(raw.startTime);
  if (!name || !(day >= 1 && day <= 7) || !start) return null;
  const end = parseTime(raw.endTime) || addMinutes(start, 100);
  const sw = Math.min(30, Math.max(1, Number(raw.startWeek) || 1));
  const ew = Math.min(30, Math.max(sw, Number(raw.endWeek) || 18));
  return {
    name, dayOfWeek: day, startTime: start, endTime: end,
    location: String(raw.location || '').trim().slice(0, 60),
    teacher: String(raw.teacher || '').trim().slice(0, 40),
    startWeek: sw, endWeek: ew,
    note: String(raw.note || '').trim().slice(0, 200),
    source: IMPORT_SOURCES.includes(source) ? source : 'paste'
  };
}

function normalizeDeadlineItem(raw, source = 'paste') {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title || '').trim().slice(0, 100);
  const due = parseDueAt(raw.dueAt);
  if (!title || !due) return null;
  const kind = ['homework', 'exam', 'other'].includes(raw.kind) ? raw.kind : 'homework';
  return {
    title, kind, dueAt: due.toISOString(),
    course: String(raw.course || '').trim().slice(0, 60),
    note: String(raw.note || '').trim().slice(0, 300),
    source: IMPORT_SOURCES.includes(source) ? source : 'paste'
  };
}

/** 自动识别粘贴文本：每行先试「YYYY-MM-DD ... 标题」→ DDL；否则试课程表（逗号/宽松格式） */
function parseImportText(text) {
  const out = { courses: [], deadlines: [], errors: [] };
  const lines = String(text || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    // 跳过表头行（不含周几、不以日期开头）
    if (/^(课程|课程名|课程名称|course|标题|title|作业|考试|截止|deadline|时间|time)/i.test(line)
      && !/(周[一二三四五六日天1-7]|星期)/.test(line) && !/^\d{4}-\d{2}-\d{2}/.test(line)) return;
    if (/^\d{4}-\d{2}-\d{2}/.test(line)) {
      const r = parseDeadlinesText(line);
      if (r.items.length) { out.deadlines.push(r.items[0]); return; }
      out.errors.push({ line: lineNo, text: line, reason: r.errors[0] ? r.errors[0].reason : '截止时间格式无效' });
      return;
    }
    // 兼容 CSV 列顺序：标题,日期时间,课程（日期不在行首，且不是「周几 + 时间」的课程行）
    const inlineDate = line.match(/(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
    if (inlineDate) {
      const dueStr = inlineDate[1] + (inlineDate[2] ? ' ' + pad2(inlineDate[2]) + ':' + inlineDate[3] : '');
      const rest = line.replace(inlineDate[0], ' ').replace(/[,，]/g, ' ').replace(/\s+/g, ' ').trim();
      if (rest) {
        const r = parseDeadlinesText(dueStr + ' ' + rest);
        if (r.items.length) { out.deadlines.push(r.items[0]); return; }
      }
    }
    const c = parseCoursesText(line);
    if (c.items.length) { out.courses.push(c.items[0]); return; }
    out.errors.push({ line: lineNo, text: line, reason: c.errors[0] ? c.errors[0].reason : '无法识别' });
  });
  return out;
}

// ===== ICS 导出（课程重复事件 + 待办/考试）=====
function icsEsc(s) {
  return String(s == null ? '' : s)
    .replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}
/** 按 UTF-8 字节 <= 73 折行，续行以空格开头（RFC 5545） */
function icsFold(line) {
  const buf = Buffer.from(line, 'utf8');
  if (buf.length <= 73) return line;
  const parts = [];
  let start = 0, limit = 73;
  while (start < buf.length) {
    let end = Math.min(start + limit, buf.length);
    while (end < buf.length && (buf[end] & 0xc0) === 0x80) end--;
    parts.push(buf.slice(start, end).toString('utf8'));
    start = end;
    limit = 72; // 续行首字符是空格，占 1 字节
  }
  return parts.join('\r\n ');
}
function icsLocal(date) {
  const dp = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(date).reduce((a, p) => { a[p.type] = p.value; return a; }, {});
  return `${dp.year}${dp.month}${dp.day}T${dp.hour}${dp.minute}${dp.second}`;
}
function icsUtcStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function buildIcs({ courses = [], deadlines = [], membership, now = new Date() } = {}) {
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//AG Campus//Study Center//ZH', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:AG Campus 学习日历', 'X-WR-TIMEZONE:Asia/Shanghai',
    'BEGIN:VTIMEZONE', 'TZID:Asia/Shanghai',
    'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0800', 'TZOFFSETTO:+0800', 'TZNAME:CST', 'END:STANDARD',
    'END:VTIMEZONE'
  ];
  const stamp = icsUtcStamp(now);

  // 课程锚点：当前/即将开始的学期（校历）；找不到则用本周周一
  const sem = membership && membership.semesterForDate ? membership.semesterForDate(now) : null;
  const anchorKey = sem ? sem.start : bjDateKey(now);
  const anchor = new Date(anchorKey + 'T00:00:00+08:00');
  const anchorDow = bjDayOfWeek(anchor);
  const monday0 = new Date(anchor.getTime() - (anchorDow - 1) * 86400000);

  for (const c of courses) {
    const sw = Math.max(1, Number(c.startWeek) || 1);
    const ew = Math.max(sw, Number(c.endWeek) || 18);
    const count = ew - sw + 1;
    const day = Math.min(7, Math.max(1, Number(c.dayOfWeek) || 1));
    const firstDate = new Date(monday0.getTime() + (sw - 1) * 7 * 86400000 + (day - 1) * 86400000);
    const [sh, sm] = String(c.startTime || '08:00').split(':').map(Number);
    const [eh, em] = String(c.endTime || '09:40').split(':').map(Number);
    const dtStart = new Date(firstDate.getTime() + (sh * 60 + sm) * 60000);
    const dtEnd = new Date(firstDate.getTime() + (eh * 60 + em) * 60000);
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:ag-course-${c._id || c.name}-${c.dayOfWeek}-${c.startTime}@agai.online`);
    lines.push(`DTSTAMP:${stamp}`);
    lines.push(`DTSTART;TZID=Asia/Shanghai:${icsLocal(dtStart)}`);
    lines.push(`DTEND;TZID=Asia/Shanghai:${icsLocal(dtEnd)}`);
    lines.push(`RRULE:FREQ=WEEKLY;COUNT=${count}`);
    lines.push(icsFold(`SUMMARY:${icsEsc('上课：' + c.name)}`));
    if (c.location) lines.push(icsFold(`LOCATION:${icsEsc(c.location)}`));
    lines.push(icsFold(`DESCRIPTION:${icsEsc(`${c.teacher ? '教师：' + c.teacher + '；' : ''}第 ${sw}-${ew} 周`)}`));
    lines.push('BEGIN:VALARM', 'TRIGGER:-PT20M', 'ACTION:DISPLAY');
    lines.push(icsFold(`DESCRIPTION:${icsEsc(c.name + ' 即将上课')}`));
    lines.push('END:VALARM', 'END:VEVENT');
  }

  const kindText = { homework: '作业', exam: '考试', other: '待办' };
  for (const d of deadlines) {
    if (d.done) continue;
    const due = new Date(d.dueAt);
    if (!Number.isFinite(due.getTime())) continue;
    const start = new Date(due.getTime() - 30 * 60000);
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:ag-deadline-${d._id || d.title}-${due.getTime()}@agai.online`);
    lines.push(`DTSTAMP:${stamp}`);
    lines.push(`DTSTART;TZID=Asia/Shanghai:${icsLocal(start)}`);
    lines.push(`DTEND;TZID=Asia/Shanghai:${icsLocal(due)}`);
    lines.push(icsFold(`SUMMARY:${icsEsc(`[${kindText[d.kind] || '待办'}] ${d.title}`)}`));
    if (d.course) lines.push(icsFold(`DESCRIPTION:${icsEsc(`课程：${d.course}${d.note ? '；' + d.note : ''}`)}`));
    lines.push('BEGIN:VALARM', 'TRIGGER:-PT30M', 'ACTION:DISPLAY');
    lines.push(icsFold(`DESCRIPTION:${icsEsc((kindText[d.kind] || '待办') + '截止提醒')}`));
    lines.push('END:VALARM', 'END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

module.exports = {
  StudyCourse, StudyDeadline, StudyPlan, StudySession, StudyMistake, StudyImportBatch,
  DAY_LABELS, KIND_LABELS, MAX_COURSES, MAX_DEADLINES, MAX_MISTAKES: 200,
  bjDateKey, bjDayOfWeek, parseTime, addMinutes, parseDayOfWeek, parseDueAt,
  weekInfo, courseInWeek, parseCoursesText, parseDeadlinesText, fmtDue, runDailyStudyNotice,
  bjWeekRange, isValidDateKey, focusSummary,
  IMPORT_SOURCES, bjDateTimeKey, courseDedupeKey, deadlineDedupeKey,
  normalizeCourseItem, normalizeDeadlineItem, parseImportText, buildIcs
};

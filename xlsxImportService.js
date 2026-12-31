/**
 * XLSX 导入解析（AG Campus Step 1）
 * 只解析用户上传的表格文件（≤2MB .xlsx），不访问任何外部服务。
 * 支持：模板表头自动识别（课程表 / 作业考试表）、多工作表自动挑选、合并单元格向下填充、
 *      Excel 日期序列号/文本日期、时间/节次/周次/星期转换、网格式课表回退识别。
 */
const XLSX = require('./vendor/xlsx.full.min.js');
const studyService = require('./studyService');

const MAX_XLSX_BYTES = 2 * 1024 * 1024;
const MAX_SHEETS = 10;
const MAX_ROWS = 2000;
const MAX_COURSES = 200;
const MAX_DEADLINES = 500;

function pad2(n) { return String(n).padStart(2, '0'); }

/** 表头归一化：小写、去空白与常见标点括号 */
function normHeader(s) {
  return String(s == null ? '' : s).toLowerCase()
    .replace(/\u3000/g, ' ')
    .replace(/[\s()（）\[\]【】{}：:·.\-—_/\\、，,]/g, '')
    .trim();
}
function normText(s) {
  return String(s == null ? '' : s).replace(/\u3000/g, ' ').replace(/\s+/g, ' ').trim();
}

const FIELD_SYNONYMS = {
  course: {
    name: ['课程名称', '课程名', '课程', '科目', '教学班', '课程/教学班', '科目名称', 'course', 'coursename', 'subject', '课程全称'],
    dayOfWeek: ['星期', '周几', '星期几', '星期周几', 'weekday', 'day', 'dayofweek', '上课星期'],
    startTime: ['开始时间', '上课时间', '开始上课时间', 'starttime', 'start', '起始时间'],
    endTime: ['结束时间', '下课时间', 'endtime', 'end', '结束'],
    time: ['时间', '时段', '上课时段', '节次', '上课节次', '节', 'time', 'period', '时间段', '节次时间'],
    location: ['地点', '教室', '上课地点', '上课教室', '场地', 'location', 'room', 'classroom', '上课场地'],
    teacher: ['教师', '老师', '任课教师', '授课教师', '主讲教师', 'teacher', 'instructor'],
    weeks: ['周次', '起止周', '上课周次', '周数', '周次范围', 'weeks', 'week', '起止周次'],
    startWeek: ['起始周', '开始周', 'startweek'],
    endWeek: ['结束周', '结课周', 'endweek']
  },
  deadline: {
    title: ['标题', '作业名称', '作业', '任务名称', '任务', '考试名称', '名称', '题目', 'title', 'task', 'assignment', 'exam', 'name'],
    dueAt: ['截止时间', '截止日期', '截止', 'ddl', 'deadline', 'duedate', '提交截止时间', '提交截止', '结束时间', '考试时间', '时间', '日期', 'date'],
    kind: ['类型', '类别', '分类', 'kind', 'type'],
    course: ['课程', '课程名称', '所属课程', '科目', 'course'],
    note: ['备注', '说明', '详情', 'note', 'description', '要求']
  }
};
const WEIGHTS = {
  course: { name: 5, dayOfWeek: 4, startTime: 4, endTime: 2, time: 4, location: 2, teacher: 2, weeks: 3, startWeek: 2, endWeek: 2 },
  deadline: { title: 5, dueAt: 5, kind: 2, course: 2, note: 1 }
};
function buildSynMap(dict) {
  const m = new Map();
  for (const [field, list] of Object.entries(dict)) {
    for (const s of list) {
      const k = normHeader(s);
      if (k && !m.has(k)) m.set(k, field);
    }
  }
  return m;
}
const SYN_MAPS = { course: buildSynMap(FIELD_SYNONYMS.course), deadline: buildSynMap(FIELD_SYNONYMS.deadline) };

function matchField(cell, synMap) {
  const k = normHeader(cell);
  if (!k) return null;
  if (synMap.has(k)) return synMap.get(k);
  let hit = null;
  for (const [alias, field] of synMap.entries()) {
    if (alias.length >= 2 && k.includes(alias)) {
      if (!hit || alias.length > hit.len) hit = { field, len: alias.length };
    }
  }
  return hit ? hit.field : null;
}

function cellStr(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '';
  return String(v).trim();
}
function cellText(v) { return normText(cellStr(v)); }

/* ---------- 工作表 → 二维数组（可填充合并单元格） ---------- */
function sheetToGrid(ws, fillMerges) {
  if (!ws || !ws['!ref']) return { grid: [], merges: [] };
  const grid = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '', blankrows: true });
  const merges = (ws['!merges'] || []).map(m => ({ r1: m.s.r, c1: m.s.c, r2: m.e.r, c2: m.e.c }));
  if (fillMerges) {
    for (const m of merges) {
      while (grid.length <= m.r2) grid.push([]);
      const top = grid[m.r1] && grid[m.r1][m.c1] !== undefined ? grid[m.r1][m.c1] : '';
      if (top === '' || top == null) continue;
      for (let r = m.r1; r <= m.r2; r++) {
        if (!grid[r]) grid[r] = [];
        for (let c = m.c1; c <= m.c2; c++) {
          if (grid[r][c] === undefined || grid[r][c] === '') grid[r][c] = top;
        }
      }
    }
  }
  return { grid, merges };
}
function rowIsEmpty(row) {
  return !row || !row.some(c => cellStr(c) !== '');
}

/* ---------- 时间 / 节次 / 周次 / 日期 转换 ---------- */
const DEFAULT_PERIODS = {
  1: ['08:00', '08:45'], 2: ['08:55', '09:40'], 3: ['10:00', '10:45'], 4: ['10:55', '11:40'],
  5: ['14:00', '14:45'], 6: ['14:55', '15:40'], 7: ['16:00', '16:45'], 8: ['16:55', '17:40'],
  9: ['19:00', '19:45'], 10: ['19:55', '20:40'], 11: ['20:50', '21:35'], 12: ['21:45', '22:30']
};
function timeFromFraction(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v >= 1) return '';
  const mins = Math.round(v * 1440);
  if (mins >= 1440) return '';
  return pad2(Math.floor(mins / 60)) + ':' + pad2(mins % 60);
}
function parseTimeCell(v) {
  if (typeof v === 'number') return timeFromFraction(v);
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  const m = s.match(/(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (m) {
    const h = Number(m[1]), mi = Number(m[2]);
    if (h >= 0 && h <= 23 && mi >= 0 && mi <= 59) return pad2(h) + ':' + pad2(mi);
  }
  return '';
}
function periodRange(text) {
  const s = String(text == null ? '' : text);
  const m = s.match(/第?\s*(\d{1,2})\s*[-~至到]\s*(\d{1,2})\s*节/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    const pa = DEFAULT_PERIODS[a], pb = DEFAULT_PERIODS[b];
    if (pa && pb) return { start: pa[0], end: pb[1], byPeriod: true };
  }
  const single = s.match(/第?\s*(\d{1,2})\s*节/);
  if (single) {
    const p = DEFAULT_PERIODS[Number(single[1])];
    if (p) return { start: p[0], end: p[1], byPeriod: true };
  }
  return null;
}
function parseTimeRangeCell(v) {
  if (typeof v === 'number') {
    const t = timeFromFraction(v);
    return t ? { start: t, end: studyService.addMinutes(t, 100), byPeriod: false } : null;
  }
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  const m = s.match(/(\d{1,2})\s*[:：]\s*(\d{2})\s*[-~至到—–]\s*(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (m) {
    const h1 = Number(m[1]), h2 = Number(m[3]), mi1 = Number(m[2]), mi2 = Number(m[4]);
    if (h1 <= 23 && h2 <= 23 && mi1 <= 59 && mi2 <= 59) {
      return { start: pad2(h1) + ':' + pad2(mi1), end: pad2(h2) + ':' + pad2(mi2), byPeriod: false };
    }
  }
  const p = periodRange(s);
  if (p) return p;
  const t = parseTimeCell(v);
  return t ? { start: t, end: studyService.addMinutes(t, 100), byPeriod: false } : null;
}
function parseWeeks(text) {
  const s = String(text == null ? '' : text);
  if (!s || /[,，]/.test(s) || /单周|双周/.test(s)) return null;
  const m = s.match(/(?<!\d)(\d{1,2})\s*[-~至到]\s*(\d{1,2})\s*周?(?!\d)/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    if (a >= 1 && b >= a && b <= 30) return { startWeek: a, endWeek: b };
  }
  const single = s.match(/第?\s*(\d{1,2})\s*周/);
  if (single) {
    const a = Number(single[1]);
    if (a >= 1 && a <= 30) return { startWeek: a, endWeek: a };
  }
  return null;
}
function excelSerialToDateTime(v) {
  let p;
  try { p = XLSX.SSF.parse_date_code(v); } catch (e) { p = null; }
  if (!p || !p.y || !p.m || !p.d) return '';
  if (p.H === 0 && p.M === 0 && (p.S || 0) < 30) return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)} ${pad2(p.H)}:${pad2(p.M)}`;
}
function toDueString(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'number') {
    if (v > 20000 && v < 80000) return excelSerialToDateTime(v);
    return '';
  }
  const s = String(v).trim();
  if (!s) return '';
  if (studyService.parseDueAt(s)) return s;
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const d = excelSerialToDateTime(Number(s));
    if (d) return d;
  }
  return '';
}
function normalizeKind(raw, title, sheetName) {
  const s = String(raw || '');
  if (/考试|期末|期中|测验|exam|test/i.test(s)) return 'exam';
  if (/作业|任务|实验|练习|homework|assignment|task/i.test(s)) return 'homework';
  if (/其他|其它|other/i.test(s)) return 'other';
  const t = String(title || '') + ' ' + String(sheetName || '');
  if (/考试|期末|期中|exam/i.test(t)) return 'exam';
  if (/作业|实验报告|练习|homework|assignment/i.test(t)) return 'homework';
  return 'homework';
}

/* ---------- 模板表头识别 ---------- */
function detectTemplate(grid, type) {
  const synMap = SYN_MAPS[type];
  const weights = WEIGHTS[type];
  let best = null;
  const maxR = Math.min(grid.length, 12);
  for (let r = 0; r < maxR; r++) {
    const row = grid[r] || [];
    const map = {};
    row.forEach((cell, ci) => {
      const f = matchField(cell, synMap);
      if (f && map[f] === undefined) map[f] = ci;
    });
    const ok = type === 'course'
      ? (map.name !== undefined && map.dayOfWeek !== undefined && (map.startTime !== undefined || map.time !== undefined))
      : (map.title !== undefined && map.dueAt !== undefined);
    if (!ok) continue;
    const score = Object.keys(map).reduce((sum, f) => sum + (weights[f] || 1), 0);
    if (!best || score > best.score) best = { row: r, map, score };
  }
  return best;
}

function parseTemplateSheet(ws, sheetName, plan, fileName) {
  const { grid } = sheetToGrid(ws, true);
  const headerRow = plan.row;
  const map = plan.map;
  const headerCells = grid[headerRow] || [];
  const headerMap = {};
  for (const [field, ci] of Object.entries(map)) headerMap[field] = cellStr(headerCells[ci]);
  const courses = [];
  const deadlines = [];
  const errors = [];
  const warnings = new Set();
  let usedPeriod = false;
  const type = plan.type;

  for (let r = headerRow + 1; r < grid.length; r++) {
    const row = grid[r] || [];
    if (rowIsEmpty(row)) continue;
    const rowNo = r + 1; // Excel 行号（1-based）
    const rowPreview = row.map(cellStr).filter(Boolean).join(' | ').slice(0, 160);

    if (type === 'course') {
      if (courses.length >= MAX_COURSES) throw new Error(`课程数量超过 ${MAX_COURSES} 门，请拆分表格后分批导入`);
      const name = cellText(row[map.name]).slice(0, 60);
      if (!name) { errors.push({ line: rowNo, text: rowPreview, reason: '缺少课程名称' }); continue; }
      const day = studyService.parseDayOfWeek(cellText(row[map.dayOfWeek]));
      if (!day) { errors.push({ line: rowNo, text: rowPreview, reason: '无法识别星期（应为 周一 / 星期一 / Mon 等）' }); continue; }
      let times = null;
      if (map.time !== undefined) times = parseTimeRangeCell(row[map.time]);
      let start = map.startTime !== undefined ? parseTimeCell(row[map.startTime]) : '';
      let end = map.endTime !== undefined ? parseTimeCell(row[map.endTime]) : '';
      if (!start && times) start = times.start;
      if (!end && times) end = times.end;
      if (!end && map.startTime !== undefined) {
        const tr = parseTimeRangeCell(row[map.startTime]);
        if (tr) end = tr.end;
      }
      if (start && !end && map.endTime === undefined && map.time === undefined) {
        end = studyService.addMinutes(start, 100);
      }
      if (!start) { errors.push({ line: rowNo, text: rowPreview, reason: '缺少上课时间（应为 08:00 或 08:00-09:40 或 1-2节）' }); continue; }
      if (!end) end = studyService.addMinutes(start, 100);
      if (times && times.byPeriod) usedPeriod = true;
      let startWeek = 1, endWeek = 18;
      if (map.weeks !== undefined) {
        const rawWeeks = cellStr(row[map.weeks]);
        if (rawWeeks) {
          const w = parseWeeks(rawWeeks);
          if (w) { startWeek = w.startWeek; endWeek = w.endWeek; }
          else warnings.add(`第 ${rowNo} 行周次「${rawWeeks.slice(0, 20)}」无法识别，已按 1-18 周处理`);
        }
      }
      if (map.startWeek !== undefined) {
        const sw = Number(cellStr(row[map.startWeek]));
        if (sw >= 1 && sw <= 30) startWeek = sw;
      }
      if (map.endWeek !== undefined) {
        const ew = Number(cellStr(row[map.endWeek]));
        if (ew >= startWeek && ew <= 30) endWeek = ew;
      }
      if (endWeek < startWeek) endWeek = startWeek;
      const location = map.location !== undefined ? cellText(row[map.location]).slice(0, 60) : '';
      const teacher = map.teacher !== undefined ? cellText(row[map.teacher]).slice(0, 40) : '';
      courses.push({
        name: normText(name), dayOfWeek: day, startTime: start, endTime: end,
        location, teacher, startWeek, endWeek
      });
    } else {
      if (deadlines.length >= MAX_DEADLINES) throw new Error(`待办/考试数量超过 ${MAX_DEADLINES} 条，请拆分表格后分批导入`);
      const title = cellText(row[map.title]).slice(0, 100);
      if (!title) { errors.push({ line: rowNo, text: rowPreview, reason: '缺少标题' }); continue; }
      const dueRaw = row[map.dueAt];
      const dueStr = toDueString(dueRaw);
      if (!dueStr || !studyService.parseDueAt(dueStr)) {
        errors.push({ line: rowNo, text: rowPreview, reason: '无法识别截止时间/日期（请用日期格式或 2027-01-05 23:59）' });
        continue;
      }
      const kindRaw = map.kind !== undefined ? cellStr(row[map.kind]) : '';
      const kind = normalizeKind(kindRaw, title, sheetName);
      const course = map.course !== undefined ? cellText(row[map.course]).slice(0, 60) : '';
      const note = map.note !== undefined ? cellText(row[map.note]).slice(0, 300) : '';
      deadlines.push({ title: normText(title), dueAt: dueStr, kind, course, note });
    }
  }
  if (usedPeriod) warnings.add('节次已按默认作息换算为时间，请核对后导入');
  if (!courses.length && !deadlines.length && !errors.length) {
    throw new Error(`工作表「${sheetName}」表头下方没有可导入的数据`);
  }
  return {
    sheetType: type, headerRow: headerRow + 1, headerMap,
    courses: type === 'course' ? courses : [],
    deadlines: type === 'deadline' ? deadlines : [],
    errors, warnings: [...warnings]
  };
}

/* ---------- 网格式课表回退（列=周一~周日，行=节次/时间） ---------- */
function parseGridDay(v) {
  const s = cellStr(v);
  if (!s) return 0;
  if (/^(周|星期|礼拜)\s*[一二三四五六日天1-7]$/.test(s)) return studyService.parseDayOfWeek(s);
  if (/^(mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday|sun|sunday)$/i.test(s)) {
    return studyService.parseDayOfWeek(s.toLowerCase());
  }
  return 0;
}
function detectGridHeader(grid) {
  const maxR = Math.min(grid.length, 14);
  for (let r = 0; r < maxR; r++) {
    const row = grid[r] || [];
    const dayCols = {};
    row.forEach((cell, ci) => {
      const d = parseGridDay(cell);
      if (d && dayCols[d] === undefined) dayCols[d] = ci;
    });
    if (Object.keys(dayCols).length >= 2) return { row: r, dayCols };
  }
  return null;
}
function buildMergeLookup(merges) {
  const map = new Map();
  for (const m of merges) {
    const rows = Math.min(m.r2, 2200);
    for (let r = m.r1; r <= rows; r++) {
      for (let c = m.c1; c <= m.c2; c++) map.set(r + ',' + c, m);
    }
  }
  return map;
}
function parseGridCell(text) {
  const raw = String(text || '').replace(/\r/g, '');
  const lines = raw.split(/\n|[；;]/).map(x => x.trim()).filter(Boolean);
  if (!lines.length) return null;
  let first = lines[0];
  let weeks = null;
  const wm = first.match(/^[\[【(（]?\s*(\d{1,2}\s*[-~至]\s*\d{1,2})\s*周\s*[\]】)）]?\s*/);
  if (wm) { weeks = parseWeeks(wm[1] + '周'); first = first.slice(wm[0].length).trim(); }
  let name = first, location = '', teacher = '';
  const pm = name.match(/^(.+?)[（(]([^（）()]+)[)）]$/);
  if (pm) {
    name = pm[1].trim();
    const inner = pm[2].trim();
    if (/[A-Za-z0-9]|楼|室|馆|场|教|机|中心|校区/.test(inner)) location = inner; else teacher = inner;
  }
  if (!location && !teacher && /\s/.test(name)) {
    const toks = name.split(/\s+/).filter(Boolean);
    if (toks.length >= 2) {
      const last = toks[toks.length - 1];
      if (/[A-Za-z0-9]|楼|室|馆|场|教|机|中心|校区/.test(last)) { location = last.replace(/^[@＠]\s*/, ''); toks.pop(); }
      else if (toks.length >= 3 && /老师|教授|讲师/.test(last)) { teacher = toks.pop(); }
      name = toks.join(' ');
    }
  }
  for (const line of lines.slice(1)) {
    if (!location && /[A-Za-z0-9]|楼|室|馆|场|教|机|中心|校区|^[@＠]/.test(line)) {
      location = line.replace(/^[@＠]\s*/, ''); continue;
    }
    if (!teacher) { teacher = line; continue; }
    if (!location) location = line;
  }
  if (!name) return null;
  return { name, location, teacher, weeks };
}
function parseGridTimetable(ws, sheetName, fileName) {
  const { grid, merges } = sheetToGrid(ws, false);
  const header = detectGridHeader(grid);
  if (!header) return null;
  const dayCols = header.dayCols;
  const usedCols = new Set(Object.values(dayCols));
  const minDay = Math.min(...usedCols);
  const headerText = (grid[header.row] || []).map(cellStr);
  let timeCol = -1;
  for (let c = 0; c < minDay; c++) {
    if (usedCols.has(c)) continue;
    if (/时间|节次|节|时段|time|period/i.test(headerText[c] || '')) { timeCol = c; break; }
  }
  if (timeCol < 0) {
    for (let c = 0; c < (grid[header.row] || []).length; c++) {
      if (usedCols.has(c)) continue;
      let hits = 0;
      for (let r = header.row + 1; r < Math.min(grid.length, header.row + 12); r++) {
        if (parseTimeRangeCell((grid[r] || [])[c])) hits++;
      }
      if (hits >= 2) { timeCol = c; break; }
    }
  }
  if (timeCol < 0) return null;
  const rowTimes = {};
  for (let r = header.row + 1; r < grid.length; r++) {
    const t = parseTimeRangeCell((grid[r] || [])[timeCol]);
    if (t) rowTimes[r] = t;
  }
  if (!Object.keys(rowTimes).length) return null;
  const mergeLookup = buildMergeLookup(merges);
  const warnings = new Set(['按网格式课表识别：时间/周次为推断结果，请核对后再导入']);
  let usedPeriod = false;
  const weekHint = parseWeeks(fileName || '') || parseWeeks(sheetName || '');
  const courses = [];
  for (let r = header.row + 1; r < grid.length; r++) {
    if (courses.length >= MAX_COURSES) throw new Error(`课程数量超过 ${MAX_COURSES} 门，请拆分表格后分批导入`);
    const row = grid[r] || [];
    for (const [dayStr, c] of Object.entries(dayCols)) {
      const day = Number(dayStr);
      const text = cellStr(row[c]);
      if (!text) continue;
      const mk = mergeLookup.get(r + ',' + c);
      if (mk && r !== mk.r1) continue; // 合并单元格只在首行处理一次
      const rt = rowTimes[r];
      if (!rt) continue;
      if (rt.byPeriod) usedPeriod = true;
      let endT = rt.end;
      if (mk && mk.r2 > r) {
        let lastR = r;
        for (let rr = r; rr <= mk.r2; rr++) if (rowTimes[rr]) lastR = rr;
        if (rowTimes[lastR]) endT = rowTimes[lastR].end;
      }
      const parsed = parseGridCell(text);
      if (!parsed || !parsed.name) continue;
      const w = parsed.weeks || weekHint;
      courses.push({
        name: normText(parsed.name).slice(0, 60), dayOfWeek: day,
        startTime: rt.start, endTime: endT || studyService.addMinutes(rt.start, 100),
        location: normText(parsed.location).slice(0, 60), teacher: normText(parsed.teacher).slice(0, 40),
        startWeek: w ? w.startWeek : 1, endWeek: w ? w.endWeek : 16
      });
    }
  }
  if (!courses.length) return null;
  if (usedPeriod) warnings.add('节次已按默认作息换算为时间，请核对后导入');
  return {
    sheetType: 'course-grid', headerRow: header.row + 1, headerMap: {},
    courses, deadlines: [], errors: [], warnings: [...warnings]
  };
}

/* ---------- 主入口 ---------- */
function readWorkbook(buffer) {
  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer', sheetRows: MAX_ROWS + 12 });
  } catch (e) {
    throw new Error('无法解析该文件，请确认是有效的 .xlsx 文件');
  }
  const names = wb.SheetNames || [];
  if (!names.length) throw new Error('Excel 文件里没有工作表');
  if (names.length > MAX_SHEETS) throw new Error(`工作表数量过多（最多 ${MAX_SHEETS} 个）`);
  return wb;
}

function analyzeSheet(ws) {
  const { grid } = sheetToGrid(ws, true);
  if (grid.length > MAX_ROWS + 2) return { error: 'rows-too-many' };
  const cb = detectTemplate(grid, 'course');
  const db = detectTemplate(grid, 'deadline');
  if (cb && (!db || cb.score >= db.score)) return { type: 'course', score: cb.score, plan: { type: 'course', row: cb.row, map: cb.map } };
  if (db) return { type: 'deadline', score: db.score, plan: { type: 'deadline', row: db.row, map: db.map } };
  const gh = detectGridHeader(grid);
  if (gh) return { type: 'course-grid', score: 1, plan: { type: 'course-grid' } };
  return null;
}

/**
 * @param {Buffer} buffer .xlsx 文件内容
 * @param {{ sheetName?: string, fileName?: string }} opts
 * @returns {{ fileName, sheetName, sheetType, headerRow, headerMap, sheets, courses, deadlines, errors, warnings }}
 */
function parseXlsxBuffer(buffer, { sheetName = '', fileName = '' } = {}) {
  if (buffer instanceof Uint8Array && !Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('文件内容为空');
  if (buffer.length > MAX_XLSX_BYTES) throw new Error('文件请不要超过 2MB');
  if (!(buffer[0] === 0x50 && buffer[1] === 0x4B && buffer[2] === 0x03 && buffer[3] === 0x04)) {
    throw new Error('文件格式不支持：目前仅支持 .xlsx（.xls / .xlsm 请在 Excel 里另存为 .xlsx 后上传）');
  }
  if (fileName && !/\.xlsx$/i.test(String(fileName))) {
    throw new Error('目前仅支持 .xlsx 文件，请另存为 .xlsx 后重新上传');
  }
  const wb = readWorkbook(buffer);
  const names = wb.SheetNames;

  const analyses = new Map();
  const summaries = [];
  for (const name of names) {
    const a = analyzeSheet(wb.Sheets[name]);
    analyses.set(name, a);
    if (a && a.error === 'rows-too-many') throw new Error(`工作表「${name}」超过 ${MAX_ROWS} 行，请拆分后导入`);
    summaries.push({
      name,
      type: a ? a.type : 'unknown',
      score: a ? a.score : 0,
      headerRow: a && a.plan && a.plan.row != null ? a.plan.row + 1 : null
    });
  }

  let target = String(sheetName || '').trim();
  if (target && !wb.Sheets[target]) throw new Error('指定的工作表不存在，请刷新后重选');
  if (!target) {
    let best = null;
    for (const s of summaries) {
      if (s.type === 'unknown') continue;
      if (!best || s.score > best.score) best = s;
    }
    if (!best) {
      throw new Error('未识别到课程表或作业/考试表头：请确保表格包含「课程名称 + 星期 + 时间」或「标题 + 截止时间」列');
    }
    target = best.name;
  }
  const plan = analyses.get(target);
  if (!plan || plan.error) {
    throw new Error(`工作表「${target}」未识别到可导入的表头（需要「课程名称 + 星期 + 时间」或「标题 + 截止时间」）`);
  }
  let parsed;
  if (plan.plan.type === 'course' || plan.plan.type === 'deadline') {
    parsed = parseTemplateSheet(wb.Sheets[target], target, plan.plan, fileName);
  } else {
    parsed = parseGridTimetable(wb.Sheets[target], target, fileName);
    if (!parsed) throw new Error(`工作表「${target}」未能解析出课程，请检查网格表头（周一~周日）与节次/时间列`);
  }
  return Object.assign({
    fileName: String(fileName || '').slice(0, 120),
    sheetName: target,
    sheets: summaries
  }, parsed);
}

module.exports = {
  MAX_XLSX_BYTES, MAX_SHEETS, MAX_ROWS,
  parseXlsxBuffer,
  // 导出内部辅助供单测
  parseWeeks, parseTimeRangeCell, parseTemplateSheet, detectGridHeader, parseGridCell, toDueString
};

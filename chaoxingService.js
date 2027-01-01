'use strict';
/**
 * 学习通（超星）只读同步服务
 *
 * 设计边界：
 * - 仅用于「手机号 + 密码」单次登录，拉取课程任务/作业截止时间，不落库任何凭据；
 * - 只调用只读接口，绝不代签到、不代提交作业、不修改学习通任何数据；
 * - 输出直接喂给现有 /api/study/import/preview 的 courses / deadlines 参数，复用去重、学期确认、撤销等管道；
 * - 学习通不提供课表上课时间地点，因此 courses 恒为空数组，只产出 deadlines。
 */
const crypto = require('crypto');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const LOGIN_PAGE = 'https://passport2.chaoxing.com/login?fid=&newversion=true&refer=http%3A%2F%2Fi.chaoxing.com';
const LOGIN_API = 'https://passport2.chaoxing.com/fanyalogin';
const PLAN_API = 'https://stat2-ans.chaoxing.com/stat2/learning/plan/recommended-course-list';
const PLAN_REFERER = 'https://stat2-ans.chaoxing.com/stat2-vue/studyPlanAssistant';
const COURSES_PAGE = 'https://mooc1.chaoxing.com/visit/courses';
const MIDDLE_PAGE = 'https://mooc1.chaoxing.com/visit/stucoursemiddle';
const ALL_WORK_BASE = 'https://mooc1.chaoxing.com/mooc-ans/work/getAllWork';
const MOOC_REFERER = 'https://mooc1.chaoxing.com/';
const AES_KEY = 'u2oh6Vu^HWe4_AES';
const TIMEOUT_MS = 15000;

class ChaoxingError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    // 401 只保留给 AG 自身鉴权失败；学习通等第三方业务失败一律降到 400，
    // 否则前端统一 401 处理会把用户误踢回登录页
    this.status = status === 401 ? 400 : status;
  }
}

function aesEncrypt(text) {
  const key = Buffer.from(AES_KEY, 'utf8');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, key);
  return Buffer.concat([cipher.update(String(text || ''), 'utf8'), cipher.final()]).toString('base64');
}

function createCookieJar() {
  const jar = new Map();
  return {
    absorb(res) {
      const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const raw of list) {
        const pair = String(raw || '').split(';')[0].trim();
        const pos = pair.indexOf('=');
        if (pos > 0) jar.set(pair.slice(0, pos).trim(), pair.slice(pos + 1).trim());
      }
    },
    header() {
      return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
  };
}

async function fetchWithTimeout(url, options = {}) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    const name = e && e.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new ChaoxingError('CHAOXING_TIMEOUT', '学习通响应超时，请稍后重试或改用手动导入', 504);
    }
    throw new ChaoxingError('CHAOXING_NETWORK', '暂时连不上学习通，请稍后重试或改用手动导入', 502);
  }
}

function hiddenValue(html, id) {
  const re = new RegExp(`<input[^>]*id=["']${id}["'][^>]*>`, 'i');
  const tag = html.match(re);
  if (!tag) return '';
  const v = tag[0].match(/value=["']([^"']*)["']/i);
  return v ? v[1] : '';
}

function classifyLoginError(msg) {
  const s = String(msg || '');
  if (/验证码|verify|vcode|图形/i.test(s)) return ['CAPTCHA_REQUIRED', '学习通要求验证码，请稍后再试或改用手动导入'];
  if (/双因子|二次|two.?factor|独立密码/i.test(s)) return ['TWO_FACTOR_REQUIRED', '学习通开启了二次验证，请改用手动导入'];
  if (/密码|账号|手机号|用户|不存在|错误/i.test(s)) return ['INVALID_CREDENTIALS', '学习通手机号或密码不正确（请确认是学习通绑定的手机号与登录密码，不是学号或统一身份认证密码）'];
  if (/频繁|多次|锁定|风控/i.test(s)) return ['LOGIN_RATE_LIMIT', '学习通登录过于频繁，请稍后再试'];
  return ['LOGIN_FAILED', '学习通登录失败，请稍后重试或改用手动导入'];
}

/** 单次登录：返回会话 Cookie 字符串；密码只存在于本次请求内存中 */
async function loginOnce(phone, password) {
  const jar = createCookieJar();
  const pageRes = await fetchWithTimeout(LOGIN_PAGE, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' }
  });
  jar.absorb(pageRes);
  if (!pageRes.ok) throw new ChaoxingError('LOGIN_PAGE_FAILED', '学习通登录页暂时不可用，请稍后重试', 502);
  const html = await pageRes.text();

  const fields = {
    fid: hiddenValue(html, 'fid') || '-1',
    refer: hiddenValue(html, 'refer') || 'http%3A%2F%2Fi.chaoxing.com',
    t: hiddenValue(html, 't') || 'true',
    forbidotherlogin: hiddenValue(html, 'forbidotherlogin') || '0',
    validate: hiddenValue(html, 'validate'),
    doubleFactorLogin: hiddenValue(html, 'doubleFactorLogin') || '0',
    independentId: hiddenValue(html, 'independentId') || '0',
    independentNameId: hiddenValue(html, 'independentNameId') || '0'
  };
  const body = new URLSearchParams({
    fid: fields.fid,
    uname: aesEncrypt(phone),
    password: aesEncrypt(password),
    refer: fields.refer,
    t: fields.t,
    forbidotherlogin: fields.forbidotherlogin,
    validate: fields.validate,
    doubleFactorLogin: fields.doubleFactorLogin,
    independentId: fields.independentId,
    independentNameId: fields.independentNameId
  });
  const loginRes = await fetchWithTimeout(LOGIN_API, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'Origin': 'https://passport2.chaoxing.com',
      'Referer': LOGIN_PAGE,
      'X-Requested-With': 'XMLHttpRequest',
      'Cookie': jar.header()
    },
    body: body.toString()
  });
  jar.absorb(loginRes);
  let data = null;
  try { data = await loginRes.json(); } catch (e) { data = null; }
  if (!data || !data.status) {
    const [code, message] = classifyLoginError(data && (data.msg2 || data.msg));
    throw new ChaoxingError(code, message, 400);
  }
  if (data.containTwoFactorLogin) {
    throw new ChaoxingError('TWO_FACTOR_REQUIRED', '学习通开启了二次验证，请改用手动导入', 400);
  }
  const cookie = jar.header();
  if (!cookie) throw new ChaoxingError('LOGIN_NO_COOKIE', '学习通登录状态异常，请重试', 502);
  return cookie;
}

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
}

function stripTags(s) {
  return decodeHtmlEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parseTaskIdsFromUrl(url) {
  const u = String(url || '');
  const courseId = (u.match(/[?&](?:courseid|courseId)=(\d+)/i) || [])[1] || '';
  const clazzId = (u.match(/[?&](?:clazzid|classid)=(\d+)/i) || [])[1] || '';
  const cpi = (u.match(/[?&]cpi=(\d+)/i) || [])[1] || '';
  const workId = (u.match(/[?&]workId=(\d+)/i) || [])[1] || '';
  return { courseId, clazzId, cpi, workId };
}

function absoluteCxUrl(url) {
  const u = decodeHtmlEntities(String(url || '').trim());
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith('/')) return 'https://mooc1.chaoxing.com' + u;
  return 'https://mooc1.chaoxing.com/' + u;
}

/** 解析「学习规划」聚合接口：返回临期任务、课程概要、标准 deadlines */
function parseRecommendedPortal(payload) {
  let raw = payload;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/^@+/, '').trim();
    try { raw = JSON.parse(cleaned); } catch (e) { throw new ChaoxingError('PARSE_FAILED', '学习通返回的数据格式异常', 502); }
  }
  if (!raw || typeof raw !== 'object' || raw.code !== 0 || !raw.data) {
    const msg = String((raw && (raw.msg || raw.message)) || '');
    if (/未登录|登录|失效/i.test(msg)) throw new ChaoxingError('SESSION_EXPIRED', '学习通登录已失效，请重新授权', 400);
    throw new ChaoxingError('PLAN_FAILED', '学习通任务读取失败，请稍后重试或改用手动导入', 502);
  }
  const tasks = [];
  const deadlines = [];
  const seen = new Set();
  for (const t of (Array.isArray(raw.data.allNearTasks) ? raw.data.allNearTasks : [])) {
    if (!t || typeof t !== 'object') continue;
    const title = String(t.name || '').trim().slice(0, 100);
    const course = String(t.courseName || '').trim().slice(0, 60);
    let ms = Number(t.endTime);
    if (!title || !Number.isFinite(ms) || ms <= 0) continue;
    // 兼容秒级 / 毫秒级时间戳；过滤异常年份，避免产生 1970 年逾期任务
    if (ms < 1e12) ms *= 1000;
    const due = new Date(ms);
    const y = due.getUTCFullYear();
    if (!Number.isFinite(due.getTime()) || y < 2000 || y > 2100) continue;
    const kind = /考试|测验|期末|期中|exam|quiz/i.test(title) ? 'exam' : 'homework';
    const deepLink = absoluteCxUrl(t.url);
    const ids = parseTaskIdsFromUrl(t.url);
    const key = [title, course, due.toISOString().slice(0, 16), kind].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    tasks.push({ title, course, dueAt: due.toISOString(), kind, status: '待做', source: 'plan', deepLink, ...ids });
    deadlines.push({ title, course, dueAt: due.toISOString(), kind, note: '来源：学习通临期任务' });
  }
  const planCourses = (Array.isArray(raw.data.courseList) ? raw.data.courseList : []).map(c => ({
    name: String(c.courseName || '').trim().slice(0, 60),
    clazzId: String(c.clazzId || ''),
    className: String(c.className || '').trim().slice(0, 60),
    progress: Number(c.learningProgressPer) || 0,
    nearTaskNum: Number(c.nearTaskNum) || 0,
    weakKnowledgePointsNum: Number(c.weakKnowledgePointsNum) || 0
  })).filter(c => c.name);
  return { tasks, planCourses, deadlines, cacheGenerateTime: raw.data.cacheGenerateTime || null };
}

function parseRecommendedTasks(payload) {
  return parseRecommendedPortal(payload).deadlines;
}

/** 从 /visit/courses 页面抠课程链接与三 id */
function extractCourseLinks(html) {
  const out = [];
  const seen = new Set();
  const anchorRe = /<a\b[^>]*>/gi;
  let m;
  while ((m = anchorRe.exec(String(html || ''))) !== null) {
    const tag = m[0];
    if (!/courseName/i.test(tag)) continue;
    const href = decodeHtmlEntities((tag.match(/href=["']([^"']+)["']/i) || [])[1] || '');
    if (!/stucoursemiddle/i.test(href)) continue;
    const ids = parseTaskIdsFromUrl(href);
    if (!ids.courseId || !ids.clazzId) continue;
    const titleAttr = decodeHtmlEntities((tag.match(/title=["']([^"']+)["']/i) || [])[1] || '');
    const name = stripTags(String(html).slice(m.index + tag.length, m.index + tag.length + 200)).slice(0, 60);
    const courseName = (titleAttr || name || '未命名课程').trim().slice(0, 60);
    const key = [ids.courseId, ids.clazzId, ids.cpi].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: courseName, courseId: ids.courseId, clazzId: ids.clazzId, cpi: ids.cpi, vc: (href.match(/[?&]vc=(\d+)/i) || [])[1] || '1', homeUrl: absoluteCxUrl(href) });
  }
  return out;
}

/** 从课程中间页抠 getAllWork 查询串 */
function extractAllWorkUrl(html) {
  const text = decodeHtmlEntities(String(html || ''));
  const m = text.match(/(?:https?:\/\/mooc1\.chaoxing\.com)?\/(?:mooc-ans\/)?work\/getAllWork\?[^"'\s<>]+/i);
  if (!m) return '';
  let url = absoluteCxUrl(m[0].replace(/&amp;/g, '&'));
  if (!/[?&]start=/.test(url)) url += '&start=0';
  if (!/[?&]size=/.test(url)) url += '&size=50';
  return url;
}

/** 解析 getAllWork 返回的作业列表 HTML；结构变化 tolerant，缺字段不整批失败 */
function parseAllWork(html, course) {
  const text = String(html || '');
  if (/^<!doctype|<html/i.test(text.trim().slice(0, 200)) && !/titTxt/i.test(text)) {
    throw new ChaoxingError('SESSION_EXPIRED', '学习通登录已失效，请重新授权', 400);
  }
  const parts = text.split(/(<div[^>]*class=["'][^"']*titTxt[^"']*["'][^>]*>)/i);
  const out = [];
  const seen = new Set();
  for (let i = 1; i < parts.length; i += 2) {
    const block = String(parts[i] || '') + String(parts[i + 1] || '');
    const workId = (block.match(/\bdata=["'](\d+)["']/i) || [])[1] || '';
    const workAnswerId = (block.match(/\bdata2=["'](\d+)["']/i) || [])[1] || '';
    const title = stripTags((block.match(/\btitle=["']([^"']+)["']/i) || [])[1] || (block.match(/<strong[^>]*>([\s\S]*?)<\/strong>/i) || [])[1] || '').slice(0, 100);
    if (!title || !workId) continue;
    if (seen.has(workId)) continue;
    seen.add(workId);
    const status = stripTags((block.match(/<strong[^>]*>([\s\S]*?)<\/strong>/i) || [])[1] || '未知').slice(0, 12);
    const timeMatches = [...block.matchAll(/(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?)/g)].map(x => x[1].replace(/\//g, '-'));
    const dueRaw = timeMatches.length ? timeMatches[timeMatches.length - 1] : '';
    let dueAt = '';
    if (dueRaw) {
      // 学习通可能返回 HH:MM 或 HH:MM:SS，只在缺秒时补 :00
      const hasSec = /:\d{2}:\d{2}$/.test(dueRaw);
      const d = new Date(dueRaw.replace(' ', 'T') + (hasSec ? '' : ':00') + '+08:00');
      if (Number.isFinite(d.getTime())) dueAt = d.toISOString();
    }
    const kind = /考试|测验|期末|期中|exam|quiz/i.test(title) ? 'exam' : 'homework';
    const deepLink = course.courseId && course.clazzId
      ? `https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?courseId=${encodeURIComponent(course.courseId)}&classId=${encodeURIComponent(course.clazzId)}&cpi=${encodeURIComponent(course.cpi || '1')}&workId=${encodeURIComponent(workId)}`
      : course.homeUrl || '';
    out.push({
      title, course: course.name, dueAt, kind, status,
      source: 'allwork', workId, workAnswerId, deepLink,
      courseId: course.courseId, clazzId: course.clazzId, cpi: course.cpi
    });
  }
  return out;
}

async function moocFetch(url, cookie) {
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': UA,
      'Referer': MOOC_REFERER,
      'Accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'Cookie': cookie
    }
  });
  const finalUrl = res.url || '';
  if (/passport2\.chaoxing\.com|login/i.test(finalUrl) && !/visit\/|mooc-ans\//i.test(finalUrl)) {
    throw new ChaoxingError('SESSION_EXPIRED', '学习通登录已失效，请重新授权', 400);
  }
  const text = await res.text();
  if (!res.ok) throw new ChaoxingError('MOOC_HTTP', '学习通课程数据读取失败，请稍后重试', 502);
  if (/^<!doctype|<html/i.test(text.trim().slice(0, 300)) && /扫码登录|用户登录|手机号登录|passport2/i.test(text.slice(0, 3000))) {
    throw new ChaoxingError('SESSION_EXPIRED', '学习通登录已失效，请重新授权', 400);
  }
  return text;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

/** 只读门户聚合：临期任务 + 逐课全量作业/考试（默认最多 10 门课，避免超时） */
async function fetchPortal(cookie, { fullScan = true, maxCourses = 10 } = {}) {
  const planRes = await fetchWithTimeout(PLAN_API, {
    headers: {
      'User-Agent': UA,
      'Referer': PLAN_REFERER,
      'Accept': 'application/json, text/plain, */*',
      'Cookie': cookie
    }
  });
  if (!planRes.ok) throw new ChaoxingError('PLAN_HTTP', '学习通任务读取失败，请稍后重试或改用手动导入', 502);
  const planText = await planRes.text();
  if (/^<!doctype|<html|扫码登录|用户登录/i.test(planText.trim().slice(0, 400))) {
    throw new ChaoxingError('SESSION_EXPIRED', '学习通登录已失效，请重新授权', 400);
  }
  const plan = parseRecommendedPortal(planText);
  const warnings = [];
  const courses = [];
  const tasks = [...plan.tasks];
  const seenTasks = new Set(tasks.map(t => [t.course, t.title, t.dueAt.slice(0, 16), t.kind].join('|')));

  if (fullScan) {
    let scanned = 0;
    try {
      const courseHtml = await moocFetch(COURSES_PAGE, cookie);
      const links = extractCourseLinks(courseHtml);
      for (const c of links.slice(0, maxCourses)) {
        scanned++;
        try {
          const midHtml = await moocFetch(`${MIDDLE_PAGE}?courseid=${encodeURIComponent(c.courseId)}&clazzid=${encodeURIComponent(c.clazzId)}&vc=${encodeURIComponent(c.vc)}&cpi=${encodeURIComponent(c.cpi)}`, cookie);
          const workUrl = extractAllWorkUrl(midHtml);
          if (!workUrl) { courses.push({ ...c, taskCount: 0 }); continue; }
          await sleep(250);
          const workHtml = await moocFetch(workUrl, cookie);
          const items = parseAllWork(workHtml, c);
          courses.push({ ...c, taskCount: items.length });
          for (const it of items) {
            const key = [it.course, it.title, it.dueAt.slice(0, 16), it.kind].join('|');
            if (seenTasks.has(key)) continue;
            seenTasks.add(key);
            tasks.push(it);
          }
        } catch (e) {
          if (e && e.code === 'SESSION_EXPIRED') throw e;
          warnings.push(`课程「${c.name}」作业读取失败，已跳过`);
        }
        await sleep(250);
      }
      if (links.length > maxCourses) warnings.push(`课程较多，本次只扫描了前 ${maxCourses} 门（共 ${links.length} 门）`);
      if (!links.length) warnings.push('未从课程中心解析到课程列表，当前仅展示学习规划中的临期任务');
    } catch (e) {
      if (e && e.code === 'SESSION_EXPIRED') throw e;
      warnings.push('课程中心暂不可用，当前仅展示学习规划中的临期任务');
    }
  }
  for (const pc of plan.planCourses) {
    if (!courses.some(c => c.name === pc.name)) {
      courses.push({ name: pc.name, taskCount: pc.nearTaskNum, progress: pc.progress, homeUrl: '' });
    } else {
      const found = courses.find(c => c.name === pc.name);
      found.progress = pc.progress;
      found.nearTaskNum = pc.nearTaskNum;
    }
  }
  const deadlines = [];
  const seenDl = new Set();
  for (const t of tasks) {
    if (!t.dueAt) continue;
    const key = [t.title, t.course, t.dueAt.slice(0, 16), t.kind].join('|');
    if (seenDl.has(key)) continue;
    seenDl.add(key);
    deadlines.push({ title: t.title, course: t.course, dueAt: t.dueAt, kind: t.kind, note: '来源：学习通' });
  }
  tasks.sort((a, b) => (a.dueAt || '9999').localeCompare(b.dueAt || '9999'));
  warnings.push('学习通不含上课时间地点，课表仍需从教务系统导出或截图识别；考试与需验证码任务请在「去学习通完成」中打开官方页面操作。');
  return {
    courses, tasks, deadlines, warnings,
    stats: { courses: courses.length, scannedCourses: scanned || 0, tasks: tasks.length, pending: tasks.filter(t => /待做|待提交|未完成|未提交|进行中/.test(String(t.status || ''))).length },
    cacheGenerateTime: plan.cacheGenerateTime
  };
}

async function fetchCoursesAndTasks(cookie) {
  const portal = await fetchPortal(cookie, { fullScan: false });
  return {
    courses: [],
    deadlines: portal.deadlines,
    warnings: portal.warnings
  };
}

/** 对外入口（旧路由兼容）：单次登录 + 只读临期拉取；不保存手机号、密码与 Cookie */
async function syncReadOnly({ phone, password }) {
  const p = String(phone || '').trim();
  const pwd = String(password || '');
  if (!/^1[3-9]\d{9}$/.test(p)) throw new ChaoxingError('INVALID_PHONE', '请输入 11 位学习通绑定手机号', 400);
  if (!pwd || pwd.length > 64) throw new ChaoxingError('INVALID_PASSWORD', '请输入学习通密码', 400);
  const cookie = await loginOnce(p, pwd);
  const result = await fetchCoursesAndTasks(cookie);
  return { ...result, fetchedAt: new Date().toISOString() };
}

/** 门户入口：单次登录或复用加密会话，返回全量只读门户数据；不保存密码 */
async function syncPortal({ phone, password, cookie, fullScan = true }) {
  let sess = String(cookie || '');
  if (!sess) {
    const p = String(phone || '').trim();
    const pwd = String(password || '');
    if (!/^1[3-9]\d{9}$/.test(p)) throw new ChaoxingError('INVALID_PHONE', '请输入 11 位学习通绑定手机号', 400);
    if (!pwd || pwd.length > 64) throw new ChaoxingError('INVALID_PASSWORD', '请输入学习通密码', 400);
    sess = await loginOnce(p, pwd);
  }
  const result = await fetchPortal(sess, { fullScan });
  return { ...result, cookie: sess, fetchedAt: new Date().toISOString() };
}

module.exports = {
  aesEncrypt,
  classifyLoginError,
  parseRecommendedTasks,
  parseRecommendedPortal,
  extractCourseLinks,
  extractAllWorkUrl,
  parseAllWork,
  syncReadOnly,
  syncPortal,
  ChaoxingError
};

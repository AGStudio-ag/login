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

/** 解析学习通「学习规划」临期任务聚合接口，输出标准 deadline 列表 */
function parseRecommendedTasks(payload) {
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
  const tasks = Array.isArray(raw.data.allNearTasks) ? raw.data.allNearTasks : [];
  const out = [];
  const seen = new Set();
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const title = String(t.name || '').trim().slice(0, 100);
    const course = String(t.courseName || '').trim().slice(0, 60);
    const ms = Number(t.endTime);
    if (!title || !Number.isFinite(ms) || ms <= 0) continue;
    const due = new Date(ms);
    if (!Number.isFinite(due.getTime())) continue;
    const kind = /考试|测验|期末|期中|exam|quiz/i.test(title) ? 'exam' : 'homework';
    const key = [title, course, due.toISOString().slice(0, 16), kind].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ title, course, dueAt: due.toISOString(), kind, note: '来源：学习通临期任务' });
  }
  return out;
}

async function fetchCoursesAndTasks(cookie) {
  const res = await fetchWithTimeout(PLAN_API, {
    headers: {
      'User-Agent': UA,
      'Referer': PLAN_REFERER,
      'Accept': 'application/json, text/plain, */*',
      'Cookie': cookie
    }
  });
  if (!res.ok) throw new ChaoxingError('PLAN_HTTP', '学习通任务读取失败，请稍后重试或改用手动导入', 502);
  const text = await res.text();
  if (/^<!doctype|<html|扫码登录|用户登录/i.test(text.trim().slice(0, 400))) {
    throw new ChaoxingError('SESSION_EXPIRED', '学习通登录已失效，请重新授权', 400);
  }
  const deadlines = parseRecommendedTasks(text);
  return {
    courses: [],
    deadlines,
    warnings: ['学习通同步仅包含「学习规划」中的临期任务（官方约每 4 小时刷新），不含上课时间地点；完整课表请从教务系统导出或手动导入。']
  };
}

/** 对外入口：单次登录 + 只读拉取；不保存手机号、密码与 Cookie */
async function syncReadOnly({ phone, password }) {
  const p = String(phone || '').trim();
  const pwd = String(password || '');
  if (!/^1[3-9]\d{9}$/.test(p)) throw new ChaoxingError('INVALID_PHONE', '请输入 11 位学习通绑定手机号', 400);
  if (!pwd || pwd.length > 64) throw new ChaoxingError('INVALID_PASSWORD', '请输入学习通密码', 400);
  const cookie = await loginOnce(p, pwd);
  const result = await fetchCoursesAndTasks(cookie);
  return { ...result, fetchedAt: new Date().toISOString() };
}

module.exports = {
  aesEncrypt,
  classifyLoginError,
  parseRecommendedTasks,
  syncReadOnly,
  ChaoxingError
};

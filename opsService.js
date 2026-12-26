// 超级管理终端 · 运维服务（服务健康 / 日志中心 / 逻辑备份 / 每日巡检）
// 只读宿主机采集结果，备份使用现有 mongoose 连接逻辑导出，不依赖 mongodump。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OPS_DIR = process.env.AG_OPS_DIR || path.join(__dirname, 'uploads', 'ops');
const BACKUP_DIR = process.env.AG_BACKUP_DIR || path.join(__dirname, 'uploads', 'backups');
const BACKUP_KEEP = 7;
const BACKUP_NAME_RE = /^ag-backup-\d{8}-\d{6}\.json\.gz$/;
let backupRunning = false;

function readJson(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return null; }
}

function listBackups() {
  try {
    if (!fs.existsSync(BACKUP_DIR)) return [];
    return fs.readdirSync(BACKUP_DIR)
      .filter(f => BACKUP_NAME_RE.test(f))
      .map(f => {
        const st = fs.statSync(path.join(BACKUP_DIR, f));
        return { name: f, sizeMB: +(st.size / 1048576).toFixed(2), createdAt: st.mtime.toISOString() };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch { return []; }
}

function getServiceHealth(mongoose) {
  const host = readJson(path.join(OPS_DIR, 'health.json'));
  const files = listBackups();
  const dbState = mongoose.connection.readyState;
  const ageSeconds = host && host.collectedAt
    ? Math.round((Date.now() - new Date(host.collectedAt).getTime()) / 1000)
    : null;
  return {
    collectedAt: host ? host.collectedAt : null,
    ageSeconds,
    instance: host ? host.instance : null,
    host: host ? host.host : null,
    nginx: host ? host.nginx : null,
    containers: host && Array.isArray(host.containers) ? host.containers : [],
    endpoints: host && Array.isArray(host.endpoints) ? host.endpoints : [],
    aiUsage: (host && host.aiUsage) || null,
    database: { connected: dbState === 1, state: dbState, name: mongoose.connection.name },
    backups: { count: files.length, latest: files[0] || null, files },
    billing: {
      verified: true,
      shape: (host && host.instance && host.instance.shape) || '未知',
      status: 'PAID',
      observed: 'SGD 6.94 / Dec 1–26（约 SGD 1.79/天，月预测 SGD 7.75 ≈ ¥290/月）',
      budget: '月度预算 SGD 1，已用 651.58%（预算仅告警，不封顶不自动停机）',
      warning: '已核实为付费实例 VM.Standard.E5.Flex：OCI Cost Analysis 显示 12/1–12/26 消费 SGD 6.94，月预算 SGD 1 已超 651%，月预测 SGD 7.75（约 ¥290/月）。若由试用额度抵扣，到期后即开始真实扣费；建议迁至 OCI 永久免费 A1.Flex（4 OCPU / 24 GB）。'
    }
  };
}

function getLogs({ level = '', q = '', limit = 100 } = {}) {
  const data = readJson(path.join(OPS_DIR, 'logs.json')) || { collectedAt: null, lines: [] };
  let lines = Array.isArray(data.lines) ? data.lines : [];
  if (level && level !== 'all') lines = lines.filter(x => x.level === level);
  if (q) {
    const s = String(q).toLowerCase();
    lines = lines.filter(x => String(x.text || '').toLowerCase().includes(s)
      || String(x.source || '').toLowerCase().includes(s));
  }
  const cap = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
  return { collectedAt: data.collectedAt, total: lines.length, lines: lines.slice(0, cap) };
}

function getBackupPath(name) {
  if (!BACKUP_NAME_RE.test(String(name || ''))) return null;
  const full = path.join(BACKUP_DIR, name);
  return fs.existsSync(full) ? full : null;
}

async function createBackup(mongoose) {
  if (backupRunning) throw new Error('备份正在进行中，请稍候');
  backupRunning = true;
  try {
    const db = mongoose.connection.db;
    if (!db) throw new Error('数据库未连接');
    const list = await db.listCollections({}, { nameOnly: true }).toArray();
    const payload = { createdAt: new Date().toISOString(), database: db.databaseName, collections: {} };
    let totalDocs = 0;
    for (const c of list) {
      if (String(c.name).startsWith('system.')) continue;
      const docs = await db.collection(c.name).find({}).toArray();
      payload.collections[c.name] = docs;
      totalDocs += docs.length;
    }
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 6 });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
    const name = `ag-backup-${stamp.slice(0, 8)}-${stamp.slice(8, 14)}.json.gz`;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.writeFileSync(path.join(BACKUP_DIR, name), gz);
    const excess = listBackups().slice(BACKUP_KEEP);
    for (const f of excess) {
      try { fs.unlinkSync(path.join(BACKUP_DIR, f.name)); } catch {}
    }
    return {
      name, sizeMB: +(gz.length / 1048576).toFixed(2),
      collections: Object.keys(payload.collections).length,
      docs: totalDocs,
      pruned: excess.length
    };
  } finally { backupRunning = false; }
}

async function runDailyOpsCheck(mongoose, notifyFn) {
  const h = getServiceHealth(mongoose);
  const issues = [];
  for (const c of h.containers) {
    if (!c.running || /unhealthy/i.test(String(c.status))) issues.push(`容器 ${c.name} 异常：${c.status}`);
  }
  if (h.containers.length < 5) issues.push(`运行容器数量不足：${h.containers.length}/5`);
  for (const e of h.endpoints) {
    if (!e.ok) issues.push(`端点 ${e.name} 返回 ${e.statusCode || '超时'}`);
  }
  if (h.nginx !== 'active') issues.push(`Nginx 状态：${h.nginx}`);
  if (h.host && h.host.diskUsedPct >= 85) issues.push(`磁盘使用率 ${h.host.diskUsedPct}%`);
  if (!h.database.connected) issues.push('MongoDB 连接断开');
  if (h.ageSeconds == null || h.ageSeconds > 900) issues.push('宿主机采集数据超过 15 分钟未更新');
  if (!h.backups.latest || Date.now() - new Date(h.backups.latest.createdAt).getTime() > 48 * 3600 * 1000) {
    issues.push('超过 48 小时没有数据库备份');
  }
  if (issues.length && typeof notifyFn === 'function') {
    try {
      await notifyFn('⚠️ 运维巡检发现异常',
        `<p>${issues.map(x => String(x).replace(/</g, '&lt;')).join('<br>')}</p>`,
        '⚠️ 运维巡检发现异常：\n' + issues.join('\n'), { email: false });
    } catch (e) { console.error('运维巡检推送失败:', e.message); }
  }
  const result = { checkedAt: new Date().toISOString(), issues, ok: issues.length === 0 };
  console.log(result.ok ? '✅ 运维巡检正常' : '⚠️ 运维巡检异常: ' + issues.join(' | '));
  return result;
}

module.exports = { getServiceHealth, getLogs, listBackups, createBackup, getBackupPath, runDailyOpsCheck };

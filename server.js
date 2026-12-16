const express = require('express');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { pool, initDb } = require('./src/db');
const { loadUser } = require('./src/auth');
const { getUploadDir } = require('./src/paths');
const expressLayouts = require('express-ejs-layouts');

// 系统版本号（来自 package.json，供品牌/主题页与侧边栏展示）
const appVersion = (() => {
  try { return require('./package.json').version || '1.0.0'; } catch (e) { return '1.0.0'; }
})();

const app = express();
const PORT = process.env.PORT || 3000;
const isProd = process.env.NODE_ENV === 'production';

// 不暴露框架指纹
app.disable('x-powered-by');

// ====== C2+C3: 生产环境强制要求环境变量 ======
if (isProd) {
  if (!process.env.DATABASE_URL || process.env.DATABASE_URL.includes('changeme123')) {
    console.error('[FATAL] 生产环境必须设置 DATABASE_URL 且不能使用默认密码');
    process.exit(1);
  }
  if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET === 'case-manager-session-secret') {
    console.error('[FATAL] 生产环境必须设置 SESSION_SECRET 环境变量');
    process.exit(1);
  }
}

// ====== G1: 反向代理信任（生产环境需 Nginx/Caddy 转发 HTTPS） ======
// 必须放在限流/会话之前，否则所有请求都来自代理 IP，导致限流误伤与 secure cookie 失效
if (isProd) app.set('trust proxy', 1);

// ====== G1: 健康检查（无需登录，供 Docker/K8s 探活）======
// 仅限内网/回环访问：容器 healthcheck 走 localhost；公网请求（经反代，req.ip=真实客户端 IP）一律 404，避免泄露版本信息
function isPrivateIp(ip) {
  if (!ip) return false;
  const v = String(ip).replace(/^::ffff:/i, '');
  if (v === '::1' || v === 'localhost') return true;
  if (/^127\./.test(v)) return true;
  if (/^10\./.test(v)) return true;
  if (/^192\.168\./.test(v)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(v)) return true;
  if (/^f[cd][0-9a-f]*:/i.test(v)) return true; // IPv6 ULA fc00::/7
  if (/^fe[89ab][0-9a-f]*:/i.test(v)) return true; // IPv6 link-local
  return false;
}
app.get('/healthz', async (req, res) => {
  if (!isPrivateIp(req.ip)) return res.status(404).json({ error: 'Not Found' });
  try {
    const dbVer = (await pool.query('SELECT version() AS v')).rows[0].v;
    const lo = await new Promise((resolve) => {
      execFile('which', ['libreoffice'], (err) => resolve(!err));
    });
    res.json({
      ok: true,
      uptime: process.uptime(),
      node: process.version,
      db: String(dbVer).split(' on ')[0] || 'postgres',
      libreoffice: lo,
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    });
  } catch (e) {
    res.status(503).json({ ok: false, error: '数据库不可用' });
  }
});

const uploadDir = getUploadDir();
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

// ====== H5: 安全响应头 ======
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "blob:"],
      imgSrc: ["'self'", "data:", "blob:"],
      frameSrc: ["'self'", "blob:"],
      fontSrc: ["'self'", "data:"],
      connectSrc: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'same-origin' },
}));

// ====== H3: 全局限流 ======
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 400,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '请求过于频繁，请稍后再试' },
  // 静态资源与上传文件不计数（页面加载会请求大量 CSS/JS/图标）
  skip: (req) => req.method === 'GET' && (
    req.path.startsWith('/css/') || req.path.startsWith('/js/') ||
    req.path.startsWith('/vendor/') || req.path.startsWith('/uploads/') ||
    req.path.startsWith('/icons/') || req.path === '/sw.js' ||
    req.path === '/manifest.json' ||
    req.path.startsWith('/favicon') || req.path === '/favicon.ico'
  ),
});
app.use(globalLimiter);

// ====== 登录限流（更严格） ======
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: '登录尝试次数过多，请15分钟后再试',
  skipSuccessfulRequests: true,
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('layout', 'layout');
app.use(expressLayouts);

// ====== H4: XSS 防护 — EJS 安全 JSON 输出辅助函数 ======
app.locals.safeJson = (data) => {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
};

// ====== 日期格式化工具（中文风格） ======
function _pad(n) { return n < 10 ? '0' + n : '' + n; }
function _fmtDateCN(v) {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d.getTime())) return '';
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
}
function _fmtDateTimeCN(v) {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d.getTime())) return '';
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + _pad(d.getHours()) + ':' + _pad(d.getMinutes());
}
app.locals.fmtDate = _fmtDateCN;
app.locals.fmtDateTime = _fmtDateTimeCN;

app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.json({ limit: '2mb' }));

// ====== H6: 安全 Cookie ======
app.use(session({
  store: new pgSession({
    pool,
    tableName: 'user_sessions',
    createTableIfMissing: true,
  }),
  name: isProd ? '__Host-sessionid' : 'case-session',
  secret: process.env.SESSION_SECRET || 'case-manager-session-secret',
  resave: false,
  saveUninitialized: false,
  // H7: 会话空闲超时（滑动窗口）：连续 24 小时无操作自动过期
  rolling: true,
  cookie: {
    httpOnly: true,
    sameSite: 'strict',
    maxAge: 24 * 60 * 60 * 1000,
    secure: isProd,
  },
}));

// ====== CSRF 保护 ======
app.use((req, res, next) => {
  if (req.method === 'GET') {
    if (!req.session.csrfToken) {
      req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    }
    res.locals.csrfToken = req.session.csrfToken;
  }
  next();
});

function csrfProtect(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }
  const token = req.body._csrf || req.headers['x-csrf-token'] || req.query._csrf;
  if (!token || token !== req.session.csrfToken) {
    if (req.path.startsWith('/api/')) {
      return res.status(403).json({ error: 'CSRF 令牌无效' });
    }
    return res.status(403).render('error', {
      title: '安全验证失败',
      message: 'CSRF 令牌无效，请刷新页面重试。',
      user: req.session.user || null,
    });
  }
  next();
}

// 对所有 POST 请求启用 CSRF（排除公开路由）
app.use((req, res, next) => {
  if (req.method !== 'POST') return next();
  const publicPaths = ['/sign/', '/login'];
  if (publicPaths.some(p => req.path.startsWith(p))) return next();
  csrfProtect(req, res, next);
});

app.use(loadUser);

/* ---- 全局注入 settings ---- */
app.use(async (req, res, next) => {
  try {
    const rows = (await pool.query(`SELECT key, value FROM app_settings`)).rows;
    const settings = {};
    for (const r of rows) settings[r.key] = r.value;
    res.locals.settings = settings;
    // 系统版本号 / 运维信息：随 settings 一起供所有页面使用
    res.locals.app_version = appVersion;
    res.locals.ops_name = settings.ops_name || '';
    res.locals.ops_phone = settings.ops_phone || '';
    res.locals.app_updated_at = settings.app_updated_at || '';
    next();
  } catch (e) { next(e); }
});

app.locals.MAX_MB = require('./src/util').MAX_MB;

// PWA 清单动态生成：启动页名称/主题色跟随系统设置
app.get('/manifest.json', async (req, res) => {
  try {
    const rows = (await pool.query(`SELECT key, value FROM app_settings`)).rows;
    const s = {};
    for (const r of rows) s[r.key] = r.value;
    const name = s.company_name || '案件管理系统';
    const theme = s.theme_primary || '#3b82f6';
    const manifest = {
      name: name,
      short_name: name.length > 12 ? name.slice(0, 12) : name,
      description: '法律服务公司案件管理系统：案件、当事人、附件、电子合同一站式管理',
      lang: 'zh-CN',
      start_url: '/dashboard',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait',
      background_color: theme,
      theme_color: theme,
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
      ]
    };
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    return res.json(manifest);
  } catch (e) {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    return res.json({ name: '案件管理系统', short_name: '案件管理', description: '法律服务公司案件管理系统', lang: 'zh-CN', start_url: '/dashboard', scope: '/', display: 'standalone', orientation: 'portrait', background_color: '#3b82f6', theme_color: '#3b82f6', icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ] });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

// Service Worker 禁止缓存，确保新版本及时生效
app.get('/sw.js', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache');
  next();
});

// 上传文件静态访问：默认需登录（案件附件不可被外部直链读取）；/uploads/logo/* 公开（登录页、导航栏 Logo）
const _uploadDir = getUploadDir();
app.use('/uploads', (req, res, next) => {
  const fp = path.join(_uploadDir, req.path);
  if (!fp.startsWith(path.resolve(_uploadDir))) return res.status(403).end();
  const p = req.path.replace(/\\/g, '/');
  const isLogo = p === '/logo' || p.startsWith('/logo/');
  const isDemo = process.env.DEMO === '1' && !isProd;
  if (!isLogo && !isDemo && !(req.session && req.session.userId)) {
    // 不暴露文件是否存在
    return res.status(404).json({ error: 'Not Found' });
  }
  // 文件不存在时直接 404，避免 static next() 落入后续路由被 requireLogin 302（泄露路由结构）
  let _stat = null;
  try { _stat = fs.statSync(fp); } catch (_) { /* not found */ }
  if (!_stat || !_stat.isFile()) return res.status(404).json({ error: 'Not Found' });
  express.static(_uploadDir)(req, res, next);
});

// 前端框架资源
app.use('/vendor/bootstrap', express.static(path.join(__dirname, 'node_modules', 'bootstrap', 'dist')));
app.use('/vendor/bootstrap-icons', express.static(path.join(__dirname, 'node_modules', 'bootstrap-icons', 'font')));
app.use('/vendor/chart.js', express.static(path.join(__dirname, 'node_modules', 'chart.js', 'dist')));
app.use('/vendor/pdfjs', express.static(path.join(__dirname, 'node_modules', 'pdfjs-dist', 'legacy', 'build')));

app.use('/', require('./src/auth').createAuthRouter(loginLimiter));
app.use('/', require('./routes/public'));
app.use('/api', require('./routes/api'));
app.use('/', require('./routes/pages'));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: '接口不存在' });
  res.status(404).render('error', { title: '页面不存在', message: '您访问的页面不存在。', user: req.session.user || null });
});

// ====== M4: 安全错误处理 ======
app.use((err, req, res, next) => {
  console.error('[ERROR]', err.message);
  if (isProd) console.error(err.stack);
  if (req.path.startsWith('/api/')) {
    const code = err.code === 'LIMIT_FILE_SIZE' ? 413 : (err.statusCode || 500);
    const msg = err.code === 'LIMIT_FILE_SIZE' ? '文件超过大小限制' : (isProd ? '服务器内部错误' : err.message);
    return res.status(code).json({ error: msg });
  }
  res.status(500).render('error', {
    title: '服务器错误',
    message: isProd ? '服务器出现错误，请稍后再试。' : (err.message || '服务器内部错误'),
    user: req.session.user || null,
  });
});

async function start() {
  await initDb();
  // 记录当前系统版本号与最近一次部署/重启时间（供品牌与主题页、侧边栏展示）
  try {
    await pool.query(
      `INSERT INTO app_settings (key, value) VALUES ($1, $2), ($3, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      ['app_version', appVersion, 'app_updated_at']
    );
  } catch (e) { console.error('[app] 写入系统版本时间失败:', e.message); }
  await require('./src/paths').loadPaths();
  await require('./src/permissions').loadPermissions();
  // 附件按案件文件夹存储：启动时执行一次性迁移
  try {
    const r = await require('./src/storage').migrateFilesToCaseFolders();
    if (r.migrated) console.log(`[storage] 已将 ${r.moved} 个历史文件迁移到案件编号文件夹`);
  } catch (e) {
    console.error('[storage] 文件迁移失败:', e.message);
  }
  // 发票识别队列在内存中，容器重启会丢失：把重启前卡在「识别中」的附件重新入队
  try {
    const { recognizeInvoiceAttachment, enqueueInvoiceTask } = require('./src/ocr');
    const stuck = await pool.query(`SELECT id, stored_name, mime_type FROM attachments WHERE invoice_status = 'pending'`);
    for (const att of stuck.rows) {
      enqueueInvoiceTask(() => recognizeInvoiceAttachment(att));
    }
    if (stuck.rows.length) console.log(`[invoice] 已将重启前 ${stuck.rows.length} 个「识别中」附件重新入队`);
  } catch (e) {
    console.error('[invoice] 恢复 pending 任务失败:', e.message);
  }
  const server = app.listen(PORT, () => {
    console.log(`[app] 案件管理系统已启动，端口 ${PORT} [${isProd ? '生产' : '开发'}模式]`);
  });
  require('./src/backup').startBackupScheduler();
  require('./src/audit').startAuditCleanupScheduler();
  require('./src/wecom').startReminderScheduler();

  // ====== G2: 优雅停机（Docker stop / Ctrl+C 时先停服务再关连接池） ======
  const shutdown = async (signal) => {
    console.log(`[app] 收到 ${signal}，正在优雅停机...`);
    const force = setTimeout(() => { console.error('[app] 强制退出'); process.exit(1); }, 10000);
    force.unref();
    server.close(async () => {
      try { await pool.end(); } catch {}
      clearTimeout(force);
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start().catch((e) => {
  console.error('[app] 启动失败:', e);
  process.exit(1);
});

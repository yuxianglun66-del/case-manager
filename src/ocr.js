/* 本地 OCR 文字提取：图片/扫描 PDF 用 tesseract，文字版 PDF 用 pdftotext
   依赖（Dockerfile 安装）：tesseract-ocr tesseract-ocr-chi-sim poppler-utils */
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);
const { getUploadDir } = require('./paths');

const OCR_MAX_MB = parseInt(process.env.OCR_MAX_MB || '15', 10);
const OCR_MAX_PAGES = 5; // 扫描 PDF 最多识别前 5 页，防超时
const OCR_ALLOWED_EXT = ['.jpg', '.jpeg', '.png', '.bmp', '.webp', '.gif', '.pdf'];
/* 发票识别并发数：默认 2，可用 INVOICE_CONCURRENCY 环境变量调整（上限 8）。
   每个 tesseract 进程限单线程（OMP_THREAD_LIMIT=1）避免多线程互抢核，
   但单进程识别高峰仍可占 0.5-1GB 内存 —— 并发过高会被 OOM 杀掉 node
   （容器重启 → pending 恢复重入队 → 再 OOM，永远卡「识别中」）。
   小内存服务器保持 2，内存充裕（≥8G）可设 4-8。 */
const OCR_CONCURRENCY = Math.max(1, Math.min(
  parseInt(process.env.INVOICE_CONCURRENCY || '2', 10) || 2,
  8
));

// 临时存放目录（识别完即删，不进案件附件库）
function ocrTmpDir() {
  const dir = path.join(getUploadDir(), 'ocr-tmp');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const ocrStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, ocrTmpDir()),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `ocr-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
  },
});

const ocrUpload = multer({
  storage: ocrStorage,
  limits: { fileSize: OCR_MAX_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!OCR_ALLOWED_EXT.includes(ext)) {
      return cb(new Error(`提取文字仅支持图片（jpg/png/bmp/webp/gif）和 PDF，不支持：${ext || '(无扩展名)'}`));
    }
    cb(null, true);
  },
});

// 带 timeout 的命令执行（tesseract 限单线程：多张并发时每进程 1 核，避免线程互抢反而变慢）
async function run(cmd, args, timeoutMs) {
  return execFileP(cmd, args, {
    timeout: timeoutMs || 120000,
    maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, OMP_THREAD_LIMIT: '1' },
  });
}

// 文字版 PDF：pdftotext 直接抽文字层
async function pdfTextLayer(pdfPath) {
  try {
    const { stdout } = await run('pdftotext', ['-layout', pdfPath, '-'], 60000);
    return (stdout || '').trim();
  } catch (e) { return ''; }
}

// 扫描 PDF：pdftoppm 转图（前 N 页）→ 一次 tesseract 调用识别全部页（文件列表模式，模型只加载一次）
async function ocrScannedPdf(pdfPath) {
  const prefix = path.join(ocrTmpDir(), `pg-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await run('pdftoppm', ['-png', '-r', '150', '-f', '1', '-l', String(OCR_MAX_PAGES), pdfPath, prefix], 120000);
    const pages = fs.readdirSync(ocrTmpDir())
      .filter(f => f.startsWith(path.basename(prefix)) && f.endsWith('.png'))
      .sort();
    if (!pages.length) return '';
    // tesseract 支持传入图片路径列表文件，一次识别全部（省去每页重新加载模型）
    const listPath = prefix + '-list.txt';
    fs.writeFileSync(listPath, pages.map(pg => path.join(ocrTmpDir(), pg)).join('\n'));
    try {
      const { stdout } = await run('tesseract', [listPath, 'stdout', '-l', 'chi_sim+eng'], 120000 * pages.length);
      return (stdout || '').trim();
    } finally { try { fs.unlinkSync(listPath); } catch {} }
  } catch (e) {
    throw new Error('PDF 转换失败，请确认文件为有效 PDF');
  } finally {
    if (typeof pages !== 'undefined') for (const pg of pages) { try { fs.unlinkSync(path.join(ocrTmpDir(), pg)); } catch {} }
  }
}

// 图片：tesseract 直接识别
async function ocrImage(imgPath) {
  const { stdout } = await run('tesseract', [imgPath, 'stdout', '-l', 'chi_sim+eng'], 120000);
  return (stdout || '').trim();
}

/* 提取入口：返回 { text, pages } 
   PDF 先试文字层，有效字数过少（<20 字）判定为扫描件转 OCR */
async function extractText(filePath, ext) {
  if (ext === '.pdf') {
    const layered = await pdfTextLayer(filePath);
    if (layered.length >= 20) return { text: layered, pages: 0, ocr: false };
    const text = await ocrScannedPdf(filePath);
    return { text, pages: OCR_MAX_PAGES, ocr: true };
  }
  return { text: await ocrImage(filePath), pages: 1, ocr: true };
}

// ============ 发票识别（附件后排队任务）============
const { extractInvoice } = require('./invoice');
const { pool } = require('./db');

/* 并发识别池：N 个 worker 同时消费一个共享队列（替代旧串行链），
   N 默认 min(4, CPU核数)（OCR_CONCURRENCY）。发票识别为 CPU 密集，
   每进程已限单线程，N 个并发 = 用满 N 核。 */
const invoiceQueue = [];
let activeWorkers = 0;
function pumpInvoiceQueue() {
  while (activeWorkers < OCR_CONCURRENCY && invoiceQueue.length) {
    const fn = invoiceQueue.shift();
    activeWorkers++;
    Promise.resolve()
      .then(fn)
      .catch(err => console.error('[INVOICE] task failed:', err.message))
      .finally(() => { activeWorkers--; pumpInvoiceQueue(); });
  }
}
function enqueueInvoiceTask(fn) {
  invoiceQueue.push(fn);
  pumpInvoiceQueue();
}

/* 附件是否值得识别（仅图片和 PDF；发票多为这两种） */
function isRecognizableMime(mime) {
  return !!mime && (/^image\//.test(mime) || mime === 'application/pdf');
}

/* 识别单个附件并写库；返回更新后的行（或 null=不可识别） */
async function recognizeInvoiceAttachment(att) {
  if (!isRecognizableMime(att.mime_type)) return null;
  const ext = path.extname(att.stored_name || '').toLowerCase();
  // stored_name 是相对 uploads 的相对路径（含案件子目录）
  const abs = path.join(getUploadDir(), att.stored_name);
  await pool.query(
    `UPDATE attachments SET invoice_status = 'pending', invoice_error = NULL WHERE id = $1`,
    [att.id]
  );
  try {
    if (!fs.existsSync(abs)) throw new Error('附件文件不存在');
    const { text } = await extractText(abs, ext || '.pdf');
    const inv = extractInvoice(text || '');
    // OCR 原文落库：供手动修正弹窗查看原文 + 一键重新提取（text 可能很大，裁剪到 20k 内）
    const ocrText = String(text || '').slice(0, 20000);
    if (inv.invoice_no || inv.invoice_amount != null || inv.invoice_date) {
      await pool.query(
        `UPDATE attachments SET invoice_no = $2, invoice_amount = $3, invoice_date = $4,
           invoice_status = 'done', invoice_error = NULL, invoice_ocr_text = $5 WHERE id = $1`,
        [att.id, inv.invoice_no, inv.invoice_amount, inv.invoice_date, ocrText]
      );
    } else {
      await pool.query(
        `UPDATE attachments SET invoice_status = 'none', invoice_error = '未识别出发票信息', invoice_ocr_text = $2 WHERE id = $1`,
        [att.id, ocrText]
      );
    }
  } catch (e) {
    await pool.query(
      `UPDATE attachments SET invoice_status = 'failed', invoice_error = $2 WHERE id = $1`,
      [att.id, String(e.message || e).slice(0, 500)]
    );
  }
  const { rows } = await pool.query(`SELECT * FROM attachments WHERE id = $1`, [att.id]);
  return rows[0] || null;
}

module.exports = { ocrUpload, extractText, recognizeInvoiceAttachment, enqueueInvoiceTask, isRecognizableMime, OCR_MAX_MB, OCR_MAX_PAGES, OCR_ALLOWED_EXT, OCR_CONCURRENCY };
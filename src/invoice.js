/* 发票要素提取：从 OCR/文字层文本中解析 发票/票据号码、金额、日期。
   兼容：增值税发票（数电票/老票）+ 医疗门诊/住院收费票据（财政票据）。
   纯正则实现，识别不出的字段返回 null（由调用方标记 none / 待人工修正）。 */

/* ---------- 号码 ----------
   优先级：数电票 20 位 → 老版发票 8 位 → 票据号码(医疗/财政票据) →
   发票号码 8-20 位兜底 → 票号。匹配前全文去空格，容忍 OCR 断行。 */
const NO_PATTERNS = [
  /发票号码\s*[:：]?\s*([0-9]{20})/,
  /发票号码\s*[:：]?\s*([0-9]{8})/,
  /票据号码\s*[:：]?\s*([0-9]{6,20})/,
  /发票号码\s*[:：]?\s*([0-9]{8,20})/,
  /票\s*号\s*[:：]?\s*([0-9]{8,20})/,
];

/* ---------- 金额 ----------
   医疗票据常见「合计金额（小写）￥123.45」「金额合计」「医疗费总额」；
   增值税票是「价税合计」。OCR 常丢 ￥ 符号，需有纯数字兜底。 */
const AMOUNT_LINE_RE = /价税合计|合计金额|金额合计|费用合计|医疗费总额|实收金额|合\s*计|小\s*写/;
// ￥/¥ 带千分位小数
const CNY_RE = /[￥¥]\s*([0-9]{1,12}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/;
// 纯数字金额（必须有角分，防把「数量 2」「日期」当金额）
const NUM_RE = /([0-9]{1,12}(?:,[0-9]{3})*\.[0-9]{2})/g;
const CNY_GLOBAL_RE = /[￥¥]\s*([0-9]{1,12}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/g;

function toNum(s) { return parseFloat(String(s).replace(/,/g, '')); }

function parseAmount(text) {
  const lines = String(text).split(/\r?\n/);
  // 1) 合计/小写所在行：优先 ￥ 金额，其次行内最后一个「带角分」的数字
  for (const line of lines) {
    if (AMOUNT_LINE_RE.test(line)) {
      const m = line.match(CNY_RE);
      if (m) return toNum(m[1]);
      let last = null;
      for (const n of line.matchAll(NUM_RE)) last = n[1];
      if (last) return toNum(last);
    }
  }
  // 2）全文 ￥ 金额取最大（价税/合计通常 ≥ 税额、单价）
  let best = null;
  for (const m of String(text).matchAll(CNY_GLOBAL_RE)) {
    const v = toNum(m[1]);
    if (v > 0 && (best === null || v > best)) best = v;
  }
  if (best !== null) return best;
  // 3）全文带角分数字取最大（￥ 被整个 OCR 吃掉的最后兜底）
  best = null;
  for (const m of String(text).matchAll(NUM_RE)) {
    const v = toNum(m[1]);
    if (v > 0 && (best === null || v > best)) best = v;
  }
  return best;
}

/* ---------- 日期 ---------- */
const DATE_RES = [
  /([0-9]{4})\s*年\s*([0-9]{1,2})\s*月\s*([0-9]{1,2})\s*日/,
  /(?:开票日期|收费日期|日期)\s*[:：]?\s*([0-9]{4})[-/.]([0-9]{1,2})[-/.]([0-9]{1,2})/,
  /([0-9]{4})[-/.]([0-9]{1,2})[-/.]([0-9]{1,2})/,
  // 紧凑 8 位（20230824），需日期类标签锚定，防误抓票据号码
  /(?:开票日期|收费日期|日期)\s*[:：]?\s*([0-9]{4})([0-9]{2})([0-9]{2})/,
];

function parseDate(text) {
  const s = String(text);
  for (const re of DATE_RES) {
    const m = s.match(re);
    if (m) {
      const y = parseInt(m[1], 10), mo = parseInt(m[2], 10), d = parseInt(m[3], 10);
      if (y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }
  }
  return null;
}

function parseInvoiceNo(text) {
  const s = String(text).replace(/[ \u00a0]/g, '');
  for (const re of NO_PATTERNS) {
    const m = s.match(re);
    if (m) return m[1];
  }
  return null;
}

/* 提取入口：OCR 文本 → { invoice_no, invoice_amount, invoice_date }（解析不出的为 null） */
function extractInvoice(text) {
  const t = String(text || '');
  if (!t) return { invoice_no: null, invoice_amount: null, invoice_date: null };
  return {
    invoice_no: parseInvoiceNo(t),
    invoice_amount: parseAmount(t),
    invoice_date: parseDate(t),
  };
}

module.exports = { extractInvoice };

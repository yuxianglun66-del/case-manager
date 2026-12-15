/* 发票要素提取：从 OCR/文字层文本中解析 发票号码、开票日期、价税合计。
   纯正则实现，识别不出的字段返回 null（由调用方标记 none / 待人工修正）。 */

// 金额：兼容 "￥8,543.20" "¥8543.2" "8543.20元" "（小写）¥8,543.20"
const AMOUNT_RE = /[（(]?\s*(?:小写[）)]?\s*)?[￥¥]\s*([0-9]{1,12}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/;
// 大写金额兜底（价税合计大写）——只在有小写金额时不用
const CN_AMOUNT_RE = /价税合计[^\n]{0,30}?[（(]大写[）)][^\n]{0,10}?([壹贰叁肆伍陆柒捌玖拾佰仟万億亿角分整零]+)/;

// 日期：2026年01月02日 / 2026-01-02 / 2026/1/2 / 2026.01.02
const DATE_RES = [
  /([0-9]{4})\s*年\s*([0-9]{1,2})\s*月\s*([0-9]{1,2})\s*日/,
  /([0-9]{4})[-/.]([0-9]{1,2})[-/.]([0-9]{1,2})/,
];

// 数电票（全电发票）：发票号码 20 位数字
const NO20_RE = /(?:发\s*票\s*号\s*码|发票号码)\s*[:：]?\s*([0-9]{20})/;
// 老版发票号码 8 位（需先定位"发票号码"标签，避免误抓别处数字）
const NO8_RE = /发\s*票\s*号\s*码\s*[:：]?\s*([0-9]{8})/;
// 电子普票/专票 PDF 里 "发票号码: 14432xxxx" 或换行排布
const NO_LABEL_LINE_RE = /发\s*票\s*号\s*码\s*[:：]?\s*([0-9]{8,20})/;

// 机动车销售统一发票等："发票号码"可能写作 "票据号码"/"票号"
const NO_LOOSE_RE = /票\s*号\s*码?\s*[:：]?\s*([0-9]{8,20})/;

function parseAmount(text) {
  // 优先"价税合计"所在行的（小写）金额，防误抓税额/单价
  const lines = String(text).split(/\r?\n/);
  for (const line of lines) {
    if (/价税合计|合\s*计/.test(line)) {
      const m = line.match(AMOUNT_RE);
      if (m) return parseFloat(m[1].replace(/,/g, ''));
    }
  }
  // 全文找 ￥/¥ 符号金额（取最大值——价税合计通常 ≥ 税额、单价）
  let best = null;
  for (const m of String(text).matchAll(/[￥¥]\s*([0-9]{1,12}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/g)) {
    const v = parseFloat(m[1].replace(/,/g, ''));
    if (v > 0 && (best === null || v > best)) best = v;
  }
  if (best !== null) return best;
  // 大写金额（无法转数字精确值，不解析；仅当全文无小写金额时放弃）
  return null;
}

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
  for (const re of [NO20_RE, NO8_RE, NO_LABEL_LINE_RE, NO_LOOSE_RE]) {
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

/* 发票要素提取：从 OCR/文字层文本中解析 发票/票据号码、金额、日期。
   兼容：数电票/老版增值税发票 + 医疗/财政票据（山东医疗票等）。
   重点容忍 OCR 噪声：号码混入错字（佣/田/闐…）、￥ 丢失、全角标点（．·、，）、空格打断。
   纯正则实现，识别不出的字段返回 null（由调用方标记 none / 待人工修正）。 */

/* ---------- 号码 ----------
   优先级：数电票严格20位 → 数电票OCR混字容错(剔除汉字字母后15-20位) →
   老票8位 → 财政票据「10位号码+6位含字母校验码」→ 票据号码 → 发票号码8-20 → 票号
   匹配前全文去空白，容忍 OCR 断行。 */
const NO_PATTERNS = [
  { re: /发票号码\s*[:：]?\s*([0-9]{20})/, min: 20, max: 20 },
  // 数电票 OCR 混字容错：数字常被认成各种汉字/字母（爱/鸟/蛇/田/佣/闐…，错字枚举不完），
  // 捕获「发票号码」标签后到中文句号/分号前的一段，剔除所有非数字后须 15-20 位。
  // 相比旧版逐字枚举错字，此法对任意错字都能还原完整 20 位号码。
  { re: /发票号码\s*[:：.．]?\s*([^\n。；]{12,40})/, clean: true, min: 15, max: 20 },
  { re: /发票号码\s*[:：]?\s*([0-9]{8})/, min: 8, max: 8 },
  // 财政票据：号码与校验码常被 OCR 挤在一起，如「170338671405b718」；
  // 校验码 6 位必须含字母（防把数电票 20 位拦腰截断），且后 6 位不能还是纯数字
  { re: /(?<![0-9])([0-9]{10})(?=[0-9a-z]{0,3}[a-z])[0-9a-z]{6}(?![0-9]{6})/, min: 10, max: 10 },
  { re: /票据号码\s*[:：]?\s*([0-9]{6,20})/, min: 6, max: 20 },
  { re: /发票号码\s*[:：]?\s*([0-9]{8,20})/, min: 8, max: 20 },
  { re: /票\s*号\s*[:：]?\s*([0-9]{8,20})/, min: 8, max: 20 },
];

function parseInvoiceNo(text) {
  const s = String(text).replace(/\s|\u00a0/g, '');
  for (const p of NO_PATTERNS) {
    const m = s.match(p.re);
    if (!m) continue;
    const no = p.clean ? (m[1].match(/[0-9]/g) || []).join('') : m[1];
    if (no.length >= p.min && no.length <= p.max) return no;
  }
  return null;
}

/* ---------- 金额 ----------
   增值税票「价税合计（大写）（小写）￥x」；医疗票「金额合计（大写）…（小写）x」常无 ￥。
   策略：①合计/小写标签后找 ￥ ②全文 ￥ 取最大（价税合计≥行金额/税额）
        ③全文带小数点数字取最大（医疗票；排除「预缴金额」上下文） */
const AMOUNT_LABEL_RE = /价税合计|合计金额|金额合计|费用合计|医疗费总额|实收金额|小\s*写|合\s*计/g;

/* 清洗金额片段：L/I≈1、O≈0、全角标点归一；千分位逗号剔除、其余逗号当小数点。
   无小数点且 ≥4 位按末两位角分（OCR 丢小数点），3 位无法判断返回 null。 */
function cleanAmount(raw) {
  let s = String(raw).replace(/\s/g, '')
    .replace(/[LlI]/g, '1').replace(/[Oo]/g, '0')
    .replace(/[，、．·]/g, ',')
    .replace(/[^0-9,.]/g, '');
  if (!s) return null;
  s = s.replace(/,/g, (m, off) => (/^[0-9]{3}(?:[.,]|$)/.test(s.slice(off + 1)) ? '' : '.'));
  if (s.includes('.')) {
    const v = parseFloat(s);
    return isFinite(v) && v > 0 ? v : null;
  }
  if (s.length >= 4) { const v = parseFloat(s.slice(0, -2) + '.' + s.slice(-2)); return isFinite(v) ? v : null; }
  if (s.length <= 2) { const v = parseFloat(s); return isFinite(v) && v > 0 ? v : null; }
  return null;
}

/* 从 ￥ 符号位置解析金额：截取其后至多 18 字符数字类片段，
   去空格后锚定解析第一个完整金额（后续同行的其他金额不影响）。 */
function yenAmountAt(line, yenIdx) {
  let seg = '';
  for (let i = yenIdx + 1; i < line.length && seg.length < 18; i++) {
    const ch = line[i];
    if (/[0-9LlI\s,，.．·、]/.test(ch)) seg += ch; else break;
  }
  const m = seg.replace(/\s/g, '')
    .match(/^([0-9LlI]{1,12}(?:[,，][0-9]{3})*(?:[．·、.，][0-9LlI]{1,2})?)/);
  return m ? cleanAmount(m[1]) : null;
}

/* 带小数点的裸数字（无 ￥）：支持千分位与全角点号；
   结尾禁止「点+数字」（防把日期 2026.05.24 拆成 2026.05） */
const BARE_RE = /(?<![0-9.,．·，、])([0-9]{1,9}\s*[,，]\s*[0-9]{3}\s*[．·、.，]\s*[0-9]{1,2}|[0-9]{1,9}\s*[．·、.]\s*[0-9]{1,2})(?![0-9])(?![.．·、][0-9])/g;

function parseAmount(text) {
  const lines = String(text).split(/\r?\n/);
  // ① 合计/小写标签附近（30 字符内）的第一个 ￥ 金额
  for (const line of lines) {
    for (const m of line.matchAll(AMOUNT_LABEL_RE)) {
      const from = m.index + m[0].length;
      const yi = line.slice(from, from + 30).search(/[￥¥]/);
      if (yi === -1) continue;
      const v = yenAmountAt(line, from + yi);
      if (v !== null) return v;
    }
  }
  // ② 全文 ￥ 金额取最大
  let best = null;
  for (const line of lines) {
    for (const mm of line.matchAll(/[￥¥]/g)) {
      const v = yenAmountAt(line, mm.index);
      if (v !== null && (best === null || v > best)) best = v;
    }
  }
  if (best !== null) return best;
  // ③ 全文带小数点数字取最大（医疗票据无 ￥；排除「预缴金额」上下文）
  for (const line of lines) {
    for (const bm of line.matchAll(BARE_RE)) {
      const before = line.slice(Math.max(0, bm.index - 12), bm.index);
      if (/[预預]\s*[缴繳]/.test(before)) continue;
      const v = cleanAmount(bm[1]);
      if (v !== null && (best === null || v > best)) best = v;
    }
  }
  return best;
}

/* ---------- 日期 ----------
   数电票「2026年03月25日」（囗/口 代替 日）；医疗票「开票日期：2026一08一11」
   （一 代替 -）+「就诊日期：20260811」紧凑 8 位；OCR 常把「日」认成「曰」。 */
const DATE_RES = [
  /([0-9]{4})\s*年\s*([0-9]{1,2})\s*月\s*([0-9]{1,2})\s*[日囗口]/g,
  /(?:开票日期|收费日期|就诊日期|开票期|[曰日]期)\s*[:：]?\s*([0-9]{4})\s*([-/.一])\s*([0-9]{1,2})\s*\2\s*([0-9]{1,2})(?![0-9])/g,
  /(?:开票日期|收费日期|就诊日期|开票期|[曰日]期)\s*[:：]?\s*([0-9]{4})([0-9]{2})([0-9]{2})(?![0-9])/g,
  /(?<![0-9])([0-9]{4})\s*([-/.一])\s*([0-9]{1,2})\s*\2\s*([0-9]{1,2})(?![0-9])/g,
];

function parseDate(text) {
  const s = String(text).replace(/\s|\u00a0/g, '');
  for (const re of DATE_RES) {
    for (const m of s.matchAll(re)) {
      const nums = m.slice(1).filter(g => g !== undefined && isFinite(+g)).map(Number);
      if (nums.length < 3) continue;
      const [y, mo, d] = nums;
      if (y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }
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

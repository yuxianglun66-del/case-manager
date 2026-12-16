const express = require('express');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { pool } = require('../src/db');
const { requireLogin, requirePermission, canViewCase } = require('../src/auth');
const { hasPermission, BUILTIN_ROLES, roleExists, createRole, updateRole, deleteRole, getRoleLabel } = require('../src/permissions');
const { upload, feeUpload, libraryUpload, validateUploadedFiles, contentTypeFor, isInlineSafe, getCaseForPermission, generateCaseNo, caseFolder } = require('../src/util');
const { ocrUpload, extractText, recognizeInvoiceAttachment, enqueueInvoiceTask, isRecognizableMime } = require('../src/ocr');
const { extractInvoice } = require('../src/invoice');
const { convertOfficeToPdf, convertOfficeToPdfCached } = require('../src/convert');
const { embedCjkFont, stampTextFields } = require('../src/pdf-utils');

function _p(n) { return n < 10 ? '0' + n : '' + n; }
function fmtDate(v) { if (!v) return ''; const d = new Date(v); if (isNaN(d.getTime())) return ''; return d.getFullYear() + '年' + (d.getMonth()+1) + '月' + d.getDate() + '日'; }
function fmtDateTime(v) { if (!v) return ''; const d = new Date(v); if (isNaN(d.getTime())) return ''; return d.getFullYear() + '年' + (d.getMonth()+1) + '月' + d.getDate() + '日 ' + _p(d.getHours()) + ':' + _p(d.getMinutes()); }
const archiver = require('archiver');
const { audit } = require('../src/audit');
const { pushEvent } = require('../src/wecom');

const router = express.Router();
router.use(requireLogin);

const { getUploadDir } = require('../src/paths');

// 删除存储文件：兼容新（案件文件夹相对路径）与旧（contracts/signed/ 前缀）两种存储位置
function removeStoredFile(p) {
  if (!p) return;
  for (const fp of [path.join(getUploadDir(), p), path.join(getUploadDir(), 'contracts', 'signed', p)]) {
    if (fs.existsSync(fp)) { try { fs.unlinkSync(fp); } catch {} }
  }
}

// JSONB 字段可能是字符串也可能是已解析对象，统一解析为数组
function parseJsonArray(v, fallback = []) {
  if (v == null) return fallback;
  if (Array.isArray(v)) return v;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v) || fallback; } catch (e) { return fallback; }
}

// 解析表单提交的当事人数组（可为 JSON 字符串）
function parseParties(v) {
  const arr = parseJsonArray(v, []);
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((p) => p && (p.name || '').trim())
    .map((p) => {
      const out = {
        id: p.id ? parseInt(p.id, 10) : null,
        name: (p.name || '').trim(),
        role: (p.role || '').trim() || '其他',
      };
      // 扩展字段：调用方未携带 → 保持 undefined（update 端跳过该列，不清空已有数据）；
      // 携带但为空 → null（允许显式清空）。编辑案件表单只提交 4 个基础字段，不能再覆盖扩展字段。
      if ('gender' in p) out.gender = (p.gender || '').trim() || null;
      if ('age' in p) out.age = p.age ? parseInt(p.age, 10) : null;
      if ('id_card' in p) out.id_card = (p.id_card || '').trim() || null;
      if ('phone' in p) out.phone = (p.phone || '').trim() || null;
      if ('address' in p) out.address = (p.address || '').trim() || null;
      if ('contact_person' in p) out.contact_person = (p.contact_person || '').trim() || null;
      if ('contact_phone' in p) out.contact_phone = (p.contact_phone || '').trim() || null;
      if ('injury_info' in p) out.injury_info = (p.injury_info || '').trim() || null;
      if ('hospital_dept' in p) out.hospital_dept = (p.hospital_dept || '').trim() || null;
      if ('remark' in p) out.remark = (p.remark || '').trim() || null;
      return out;
    });
}

// 全文搜索：案号/标题/客户 + 自定义字段（备注/地点等）+ 当事人 + 历史备注
function kwCond(params) {
  const p = params.length;
  return `(c.case_no ILIKE $${p} OR c.title ILIKE $${p} OR c.client_name ILIKE $${p}
    OR c.status_note ILIKE $${p} OR c.next_action ILIKE $${p}
    OR EXISTS (SELECT 1 FROM case_field_values fv WHERE fv.case_id = c.id AND fv.value ILIKE $${p})
    OR EXISTS (SELECT 1 FROM case_parties pp WHERE pp.case_id = c.id AND pp.name ILIKE $${p})
    OR EXISTS (SELECT 1 FROM case_history h WHERE h.case_id = c.id AND h.note ILIKE $${p}))`;
}

// G4: 密码强度：至少 8 位，且必须同时包含字母和数字
function validatePasswordStrength(pw) {
  if (!pw || pw.length < 8) return '密码至少 8 位';
  if (!/[a-zA-Z]/.test(pw) || !/[0-9]/.test(pw)) return '密码必须同时包含字母和数字';
  return null;
}

/* 二次确认：校验 req.body.confirm_password 是否为当前操作者的登录密码（删除案件等高危操作用） */
async function verifyConfirmPassword(req) {
  const confirmPw = req.body.confirm_password || '';
  if (!confirmPw) return { ok: false, status: 400, msg: '删除案件需输入您的登录密码确认', require_confirm: true };
  const me = (await pool.query(`SELECT password_hash FROM users WHERE id = $1`, [req.session.user.id])).rows[0];
  if (!me || !(await bcrypt.compare(confirmPw, me.password_hash))) return { ok: false, status: 403, msg: '确认密码错误' };
  return { ok: true };
}

function needCase(req, res, next) {
  getCaseForPermission(req)
    .then((c) => {
      if (!c) return res.status(404).json({ error: '案件不存在' });
      if (!canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权操作他人的案件' });
      req.caseRow = c;
      next();
    })
    .catch(next);
}

async function addHistory(client, caseId, action, operatorId, opts = {}) {
  await client.query(
    `INSERT INTO case_history (case_id, action, status_id, note, operator_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [caseId, action, opts.statusId || null, opts.note || null, operatorId]
  );
}

/* ---------- 案件创建 ---------- */
router.post('/cases/create', requirePermission('cases.create'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const user = req.session.user;
    const title = (req.body.title || '').trim();
    const typeId = parseInt(req.body.case_type_id, 10);
    const assigneeId = hasPermission(user, 'cases.assign') ? (parseInt(req.body.assignee_id, 10) || user.id) : user.id;
    const statusId = parseInt(req.body.status_id, 10) || null;
    const nextAction = (req.body.next_action || '').trim() || null;
    const reminderAt = req.body.reminder_at ? new Date(req.body.reminder_at) : null;
    const signStaffId = parseInt(req.body.sign_staff_id, 10) || null;
    const signDate = (req.body.sign_date || '').trim() || null;
    const parties = parseParties(req.body.parties);
    let clientName = (req.body.client_name || '').trim();
    if (!clientName && parties.length > 0) clientName = parties[0].name || '';

    if (!title || !typeId) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '请填写案件名称并选择案件类型' });
    }

    const type = (await client.query(`SELECT * FROM case_types WHERE id = $1 AND active = TRUE`, [typeId])).rows[0];
    if (!type) { await client.query('ROLLBACK'); return res.status(400).json({ error: '案件类型不存在' }); }

    const fields = (await client.query(
      `SELECT * FROM case_fields WHERE case_type_id = $1 AND active = TRUE ORDER BY sort`, [typeId]
    )).rows;
    for (const f of fields) {
      if (f.required && !(req.body[`field_${f.id}`] || '').trim()) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `请填写必填项「${f.label}」` });
      }
    }

    const caseNo = await generateCaseNo(client, typeId, type.code);
    const feeAgreement = (req.body.fee_agreement || '').trim() || null;
    const feeDetails = (req.body.fee_details || '').trim() || null;
    const ins = await client.query(
      `INSERT INTO cases (case_no, case_type_id, title, client_name, assignee_id, status_id, status_at, created_by, next_action, reminder_at, fee_agreement, fee_details, sign_staff_id, sign_date)
       VALUES ($1,$2,$3,$4,$5,$6, now(), $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
      [caseNo, typeId, title, clientName || null, assigneeId, statusId, user.id, nextAction, reminderAt, feeAgreement, feeDetails, signStaffId, signDate]
    );
    const caseId = ins.rows[0].id;

    for (const f of fields) {
      const val = (req.body[`field_${f.id}`] || '').trim();
      if (val !== '') {
        await client.query(
          `INSERT INTO case_field_values (case_id, field_id, value) VALUES ($1,$2,$3)`,
          [caseId, f.id, val]
        );
      }
    }

    for (let i = 0; i < parties.length; i++) {
      const p = parties[i];
      await client.query(
        `INSERT INTO case_parties (case_id, name, role, gender, age, id_card, phone, address, contact_person, contact_phone, injury_info, hospital_dept, remark, sort)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [caseId, p.name, p.role, p.gender || null, p.age ? parseInt(p.age) : null, p.id_card || null, p.phone || null, p.address || null, p.contact_person || null, p.contact_phone || null, p.injury_info || null, p.hospital_dept || null, p.remark || null, i]
      );
    }

    await addHistory(client, caseId, 'created', user.id, { statusId, note: '创建案件' });
    await client.query('COMMIT');
    await audit(req, '创建案件', { entity_type: 'case', entity_id: caseId, detail: '案号 ' + caseNo + '「' + title + '」', after: { case_no: caseNo, title, client_name: clientName || null, assignee_id: assigneeId, status_id: statusId, sign_staff_id: signStaffId, sign_date: signDate } });
    pushEvent('case_assigned', assigneeId, '📋 您有新案件：' + caseNo + ' ' + title + '\n\n👤 操作人：' + req.session.user.username + '\n⏰ 时间：' + fmtDateTime(new Date()), { link: '/cases/' + caseId });
    res.json({ ok: true, id: caseId, case_no: caseNo });
  } catch (e) { await client.query('ROLLBACK'); next(e); }
  finally { client.release(); }
});

/* ---------- 复制案件（同一当事人多种类型案件快捷录入）----------
   复制：基础信息(title/client_name/签单信息/费用协议备注) + 全部当事人 + 专项字段值(仅保留属于新类型的)
   不复制：进度状态/历史/提醒/附件/费用流水/合同签署（新案件从头开始）
   复制后跳编辑页：改案件类型、填新类型专项信息 */
router.post('/cases/:id/duplicate', requirePermission('cases.create'), needCase, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const user = req.session.user;
    const src = req.caseRow;

    // 目标类型：请求体指定（复制后改类型录入）则校验，否则沿用原类型
    let typeId = parseInt(req.body.case_type_id, 10) || null;
    let type = null;
    if (typeId) {
      type = (await client.query(`SELECT * FROM case_types WHERE id = $1 AND active = TRUE`, [typeId])).rows[0];
      if (!type) { await client.query('ROLLBACK'); return res.status(400).json({ error: '目标案件类型不存在或已停用' }); }
    } else {
      typeId = src.case_type_id;
      type = (await client.query(`SELECT * FROM case_types WHERE id = $1`, [typeId])).rows[0];
    }
    const caseNo = await generateCaseNo(client, typeId, type.code);

    const ins = await client.query(
      `INSERT INTO cases (case_no, case_type_id, title, client_name, assignee_id, created_by, sign_staff_id, sign_date, fee_agreement, fee_details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [caseNo, typeId, src.title, src.client_name, src.assignee_id, user.id, src.sign_staff_id, src.sign_date, src.fee_agreement, src.fee_details]
    );
    const newId = ins.rows[0].id;

    // 当事人整表复制（含扩展字段）
    await client.query(
      `INSERT INTO case_parties (case_id, name, role, gender, age, id_card, phone, address, contact_person, contact_phone, injury_info, hospital_dept, remark, sort)
       SELECT $1, name, role, gender, age, id_card, phone, address, contact_person, contact_phone, injury_info, hospital_dept, remark, sort
       FROM case_parties WHERE case_id = $2 ORDER BY sort`,
      [newId, src.id]
    );

    // 专项字段值：只复制属于新类型的字段（类型变了，新类型专属字段留空待填）
    await client.query(
      `INSERT INTO case_field_values (case_id, field_id, value)
       SELECT $1, v.field_id, v.value
       FROM case_field_values v
       JOIN case_fields f ON f.id = v.field_id AND f.active = TRUE
       WHERE v.case_id = $2 AND f.case_type_id = $3
       ON CONFLICT (case_id, field_id) DO NOTHING`,
      [newId, src.id, typeId]
    );

    await addHistory(client, newId, 'created', user.id, { statusId: null, note: '复制自案号 ' + src.case_no });
    await client.query('COMMIT');
    await audit(req, '复制案件', { entity_type: 'case', entity_id: newId, detail: '案号 ' + caseNo + '「' + src.title + '」复制自 ' + src.case_no, after: { case_no: caseNo, source_id: src.id, case_type_id: typeId } });
    res.json({ ok: true, id: newId, case_no: caseNo });
  } catch (e) { await client.query('ROLLBACK'); next(e); }
  finally { client.release(); }
});

/* ---------- 案件更新 ---------- */
router.post('/cases/:id/update', requirePermission('cases.edit'), needCase, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const user = req.session.user;
    const id = req.caseRow.id;
    const title = (req.body.title || '').trim();
    const typeId = parseInt(req.body.case_type_id, 10);
    const assigneeId = hasPermission(user, 'cases.assign') ? (parseInt(req.body.assignee_id, 10) || null) : req.caseRow.assignee_id;
    const statusId = parseInt(req.body.status_id, 10) || null;
    const nextAction = (req.body.next_action || '').trim() || null;
    const reminderAt = req.body.reminder_at ? new Date(req.body.reminder_at) : null;
    const signStaffId = parseInt(req.body.sign_staff_id, 10) || null;
    const signDate = (req.body.sign_date || '').trim() || null;
    const parties = parseParties(req.body.parties);
    let clientName = (req.body.client_name || '').trim();
    if (!clientName && parties.length > 0) clientName = parties[0].name || '';

    if (!title || !typeId) { await client.query('ROLLBACK'); return res.status(400).json({ error: '请填写案件名称并选择案件类型' }); }

    const type = (await client.query(`SELECT * FROM case_types WHERE id = $1 AND active = TRUE`, [typeId])).rows[0];
    if (!type) { await client.query('ROLLBACK'); return res.status(400).json({ error: '案件类型不存在' }); }

    const fields = (await client.query(
      `SELECT * FROM case_fields WHERE case_type_id = $1 AND active = TRUE ORDER BY sort`, [typeId]
    )).rows;
    for (const f of fields) {
      if (f.required && !(req.body[`field_${f.id}`] || '').trim()) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `请填写必填项「${f.label}」` });
      }
    }

    const feeAgreement = (req.body.fee_agreement || '').trim() || null;
    const feeDetails = (req.body.fee_details || '').trim() || null;
    await client.query(
      `UPDATE cases SET title=$1, client_name=$2, case_type_id=$3, assignee_id=$4, status_id=$5,
              status_at = CASE WHEN status_id IS DISTINCT FROM $5 THEN now() ELSE status_at END,
              updated_at = now(), next_action=$7, reminder_at=$8, fee_agreement=$9, fee_details=$10,
              sign_staff_id=$11, sign_date=$12
       WHERE id=$6`,
      [title, clientName || null, typeId, assigneeId, statusId, id, nextAction, reminderAt, feeAgreement, feeDetails, signStaffId, signDate]
    );

    await client.query(`DELETE FROM case_field_values WHERE case_id = $1 AND field_id NOT IN (
      SELECT id FROM case_fields WHERE case_type_id = $2
    )`, [id, typeId]);

    const existing = (await client.query(`SELECT field_id, value FROM case_field_values WHERE case_id = $1`, [id])).rows;
    const existingMap = {};
    existing.forEach((e) => { existingMap[e.field_id] = e.value; });

    for (const f of fields) {
      const val = (req.body[`field_${f.id}`] || '').trim();
      if (existingMap[f.id] !== undefined) {
        if (val === '') {
          await client.query(`DELETE FROM case_field_values WHERE case_id=$1 AND field_id=$2`, [id, f.id]);
        } else {
          await client.query(`UPDATE case_field_values SET value=$1 WHERE case_id=$2 AND field_id=$3`, [val, id, f.id]);
        }
      } else if (val !== '') {
        await client.query(`INSERT INTO case_field_values (case_id, field_id, value) VALUES ($1,$2,$3)`, [id, f.id, val]);
      }
    }

    // 同步当事人：存在则更新，新增插入，提交中未出现的删除
    const clientHasParty = (await client.query(`SELECT id FROM case_parties WHERE case_id = $1`, [id])).rows;
    const keptIds = new Set();
    for (let i = 0; i < parties.length; i++) {
      const p = parties[i];
      if (p.id) {
        keptIds.add(parseInt(p.id, 10));
        // 只更新本次 payload 实际携带的扩展字段：编辑案件表单只提交 4 个基础字段，
        // 不能把详情页当事人弹窗填写的 性别/年龄/地址/联系人/伤情/科室/备注 覆盖为 null
        const sets = ['name=$1', 'role=$2', 'sort=$3'];
        const vals = [p.name, p.role, i];
        let n = 4;
        const ext = (key, cast) => {
          if (p[key] === undefined) return;
          sets.push(`${key}=$${n}`);
          vals.push(cast ? cast(p[key]) : (p[key] || null));
          n += 1;
        };
        ext('gender');
        ext('age', (v) => (v ? parseInt(v, 10) : null));
        ext('id_card');
        ext('phone');
        ext('address');
        ext('contact_person');
        ext('contact_phone');
        ext('injury_info');
        ext('hospital_dept');
        ext('remark');
        vals.push(parseInt(p.id, 10), id);
        await client.query(
          `UPDATE case_parties SET ${sets.join(', ')} WHERE id=$${n} AND case_id=$${n + 1}`,
          vals
        );
      } else {
        const ins = await client.query(
          `INSERT INTO case_parties (case_id, name, role, gender, age, id_card, phone, address, contact_person, contact_phone, injury_info, hospital_dept, remark, sort)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
          [id, p.name, p.role, p.gender || null, p.age ? parseInt(p.age) : null, p.id_card || null, p.phone || null, p.address || null, p.contact_person || null, p.contact_phone || null, p.injury_info || null, p.hospital_dept || null, p.remark || null, i]
        );
        keptIds.add(ins.rows[0].id);
      }
    }
    for (const row of clientHasParty) {
      if (!keptIds.has(row.id)) {
        await client.query(`DELETE FROM case_parties WHERE id = $1 AND case_id = $2`, [row.id, id]);
      }
    }

    await addHistory(client, id, 'edit', user.id, { statusId, note: '更新案件信息' });
    await client.query('COMMIT');
    await audit(req, '更新案件', { entity_type: 'case', entity_id: id, detail: '案号 ' + req.caseRow.case_no + '「' + title + '」', before: { title: req.caseRow.title, client_name: req.caseRow.client_name, assignee_id: req.caseRow.assignee_id, status_id: req.caseRow.status_id, sign_staff_id: req.caseRow.sign_staff_id, sign_date: req.caseRow.sign_date, next_action: req.caseRow.next_action, fee_agreement: req.caseRow.fee_agreement, fee_details: req.caseRow.fee_details }, after: { title, client_name: clientName || null, assignee_id: assigneeId, status_id: statusId, sign_staff_id: signStaffId, sign_date: signDate, next_action: nextAction, fee_agreement: feeAgreement, fee_details: feeDetails } });
    if (assigneeId && assigneeId !== req.caseRow.assignee_id) {
      pushEvent('case_assigned', assigneeId, '📋 案件 ' + req.caseRow.case_no + '「' + title + '」已分配给您' + '\n\n👤 操作人：' + req.session.user.username + '\n⏰ 时间：' + fmtDateTime(new Date()), { link: '/cases/' + req.caseRow.id });
    }
    res.json({ ok: true, id });
  } catch (e) { await client.query('ROLLBACK'); next(e); }
  finally { client.release(); }
});

/* ---------- 状态流转 ---------- */
router.post('/cases/:id/status', requirePermission('cases.edit'), needCase, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const statusId = parseInt(req.body.status_id, 10);
    const note = (req.body.note || '').trim();
    if (!statusId) { await client.query('ROLLBACK'); return res.status(400).json({ error: '请选择状态' }); }

    const st = (await client.query(`SELECT id, name FROM statuses WHERE id = $1 AND active = TRUE`, [statusId])).rows[0];
    if (!st) { await client.query('ROLLBACK'); return res.status(400).json({ error: '状态不存在' }); }

    await client.query(
      `UPDATE cases SET status_id=$1, status_note=$2, status_at=now(), updated_at=now() WHERE id=$3`,
      [statusId, note || null, req.caseRow.id]
    );
    await addHistory(client, req.caseRow.id, 'status', req.session.user.id, {
      statusId,
      note: note || `状态变更为「${st.name}」`,
    });
    await client.query('COMMIT');
    await audit(req, '变更状态', { entity_type: 'case', entity_id: req.caseRow.id, detail: '案号 ' + req.caseRow.case_no + ' 状态变更为「' + st.name + '」' + (note ? '（' + note + '）' : ''), before: { status_id: req.caseRow.status_id }, after: { status_id: statusId } });
    if (req.caseRow.assignee_id) {
      pushEvent('status_changed', req.caseRow.assignee_id, '📌 案件 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」状态变更为「' + st.name + '」' + (req.caseRow.type_name ? '\n📂 案件类型：' + req.caseRow.type_name : '') + (req.caseRow.next_action ? '\n📝 进度内容：' + req.caseRow.next_action : '') + '\n\n👤 操作人：' + req.session.user.username + '\n⏰ 时间：' + fmtDateTime(new Date()), { link: '/cases/' + req.caseRow.id });
    }
    res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); next(e); }
  finally { client.release(); }
});

/* ---------- 案件移入回收站（软删除，仅管理员） ---------- */
router.post('/cases/:id/delete', requirePermission('cases.delete'), needCase, async (req, res, next) => {
  try {
    const id = req.caseRow.id;
    if (req.caseRow.deleted_at) return res.status(400).json({ error: '案件已在回收站中' });
    const ck = await verifyConfirmPassword(req);
    if (!ck.ok) return res.status(ck.status).json({ error: ck.msg, ...(ck.require_confirm ? { require_confirm: true } : {}) });
    await pool.query(
      `UPDATE cases SET deleted_at = now(), deleted_by = $2, updated_at = now() WHERE id = $1`,
      [id, req.session.user.id]
      );
      if (req.caseRow.assignee_id) {
        pushEvent('status_changed', req.caseRow.assignee_id, '🗑️ 案件 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」已移入回收站' + (req.caseRow.type_name ? '\n📂 案件类型：' + req.caseRow.type_name : '') + (req.caseRow.next_action ? '\n📝 进度内容：' + req.caseRow.next_action : '') + '\n\n👤 操作人：' + req.session.user.username + '\n⏰ 时间：' + fmtDateTime(new Date()), { link: '/cases' });
      }
      await audit(req, '移入回收站', { entity_type: 'case', entity_id: id, detail: '案号 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」已移入回收站' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 从回收站恢复（仅管理员） ---------- */
router.post('/cases/:id/restore', requirePermission('cases.delete'), needCase, async (req, res, next) => {
  try {
    const id = req.caseRow.id;
    if (!req.caseRow.deleted_at) return res.status(400).json({ error: '案件未在回收站中' });
    await pool.query(
      `UPDATE cases SET deleted_at = NULL, deleted_by = NULL, updated_at = now() WHERE id = $1`,
      [id]
    );
    await pool.query(
      `INSERT INTO case_history (case_id, action, note, operator_id) VALUES ($1, 'restored', '从回收站恢复', $2)`,
      [id, req.session.user.id]
    );
    await audit(req, '恢复案件', { entity_type: 'case', entity_id: id, detail: '案号 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」已从回收站恢复' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 彻底删除（仅管理员，须先在回收站） ---------- */
router.post('/cases/:id/delete/permanent', requirePermission('cases.delete'), needCase, async (req, res, next) => {
  const ck = await verifyConfirmPassword(req);
  if (!ck.ok) return res.status(ck.status).json({ error: ck.msg, ...(ck.require_confirm ? { require_confirm: true } : {}) });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const id = req.caseRow.id;
    if (!req.caseRow.deleted_at) { await client.query('ROLLBACK'); return res.status(400).json({ error: '请先将案件移入回收站' }); }
    const files = (await client.query(`SELECT stored_name FROM attachments WHERE case_id = $1`, [id])).rows;
    const contracts = (await client.query(`SELECT pdf_path, work_pdf_path FROM contracts WHERE case_id = $1`, [id])).rows;
    const sigs = (await client.query(
      `SELECT s.signature_image_path FROM contract_signatures s JOIN contracts c ON c.id = s.contract_id WHERE c.case_id = $1`,
      [id]
    )).rows;
    await client.query(`DELETE FROM cases WHERE id = $1`, [id]);
    await client.query('COMMIT');
    for (const f of files) {
      removeStoredFile(f.stored_name);
      removeStoredFile(f.stored_name + '.preview.pdf');
    }
    for (const c of contracts) { removeStoredFile(c.pdf_path); removeStoredFile(c.work_pdf_path); }
    for (const s of sigs) { removeStoredFile(s.signature_image_path); }
    await audit(req, '彻底删除案件', { entity_type: 'case', entity_id: id, detail: '案号 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」已彻底删除' });
    res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); next(e); }
  finally { client.release(); }
});

/* ---------- 回收站：批量恢复（仅管理员） ---------- */
router.post('/recycle/restore', requirePermission('cases.delete'), async (req, res, next) => {
  try {
    const ids = [].concat(req.body.ids || []).map(Number).filter(Boolean);
    if (!ids.length) return res.status(400).json({ error: '请选择要恢复的案件' });
    const user = req.session.user;
    const scope = hasPermission(user, 'cases.view_all')
      ? ''
      : ` AND (assignee_id = ${user.id} OR sign_staff_id = ${user.id})`;
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
    const r = await pool.query(
      `UPDATE cases SET deleted_at = NULL, deleted_by = NULL, updated_at = now()
       WHERE deleted_at IS NOT NULL AND id IN (${placeholders})${scope} RETURNING id`,
      ids
    );
    await audit(req, '批量恢复案件', { entity_type: 'case', detail: `从回收站批量恢复 ${r.rowCount} 个案件` });
    res.json({ ok: true, restored: r.rowCount });
  } catch (e) { next(e); }
});

/* ---------- 回收站：清空（仅管理员，彻底删除全部已删除案件） ---------- */
router.post('/recycle/empty', requirePermission('cases.delete'), async (req, res, next) => {
  const ck = await verifyConfirmPassword(req);
  if (!ck.ok) return res.status(ck.status).json({ error: ck.msg, ...(ck.require_confirm ? { require_confirm: true } : {}) });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const user = req.session.user;
    const scope = hasPermission(user, 'cases.view_all')
      ? ''
      : ` AND (c.assignee_id = ${user.id} OR c.sign_staff_id = ${user.id})`;
    const ids = (await client.query(`SELECT c.id FROM cases c WHERE c.deleted_at IS NOT NULL${scope}`)).rows.map(r => r.id);
    const files = [];
    if (ids.length) {
      (await client.query(`SELECT stored_name FROM attachments WHERE case_id = ANY($1)`, [ids])).rows.forEach(f => files.push(f.stored_name));
      (await client.query(`SELECT pdf_path, work_pdf_path FROM contracts WHERE case_id = ANY($1)`, [ids])).rows.forEach(c => { files.push(c.pdf_path); files.push(c.work_pdf_path); });
      (await client.query(`SELECT s.signature_image_path FROM contract_signatures s JOIN contracts c ON c.id = s.contract_id WHERE c.case_id = ANY($1)`, [ids])).rows.forEach(s => files.push(s.signature_image_path));
      await client.query(`DELETE FROM cases WHERE id = ANY($1) AND deleted_at IS NOT NULL`, [ids]);
    }
    await client.query('COMMIT');
    for (const f of files) { removeStoredFile(f); removeStoredFile(f + '.preview.pdf'); }
    await audit(req, '清空回收站', { entity_type: 'case', detail: `彻底删除 ${ids.length} 个案件` });
    res.json({ ok: true, removed: ids.length });
  } catch (e) { await client.query('ROLLBACK'); next(e); }
  finally { client.release(); }
});

/* ---------- 批量变更状态 ---------- */
router.post('/cases/batch/status', requirePermission('cases.edit'), async (req, res, next) => {
  const ids = [].concat(req.body.ids || []).map(Number).filter(Boolean);
  const statusId = parseInt(req.body.status_id, 10);
  const note = (req.body.note || '').trim();
  if (!ids.length) return res.status(400).json({ error: '请选择案件' });
  if (!statusId) return res.status(400).json({ error: '请选择目标状态' });
  const st = (await pool.query(`SELECT id, name FROM statuses WHERE id = $1 AND active = TRUE`, [statusId])).rows[0];
  if (!st) return res.status(400).json({ error: '状态不存在' });

  const user = req.session.user;
  const scope = hasPermission(user, 'cases.view_all')
    ? ''
    : ` AND (assignee_id = ${user.id} OR sign_staff_id = ${user.id})`;
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
  const statusParam = ids.length + 1;
  const noteParam = statusParam + 1;
  const rows = (await pool.query(
    `UPDATE cases SET status_id = $${statusParam}, status_note = $${noteParam}, status_at = now(), updated_at = now()
     WHERE deleted_at IS NULL AND id IN (${placeholders})${scope}
     RETURNING id, case_no, assignee_id`,
    [...ids, statusId, note || null]
  )).rows;
  if (!rows.length) return res.status(400).json({ error: '没有可更新的案件（可能已在回收站或非您负责的案件）' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const row of rows) {
      await client.query(
        `INSERT INTO case_history (case_id, action, status_id, note, operator_id) VALUES ($1,'status',$2,$3,$4)`,
        [row.id, statusId, note || `状态变更为「${st.name}」（批量）`, user.id]
      );
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }

  await audit(req, '批量变更状态', { entity_type: 'case', detail: `批量将 ${rows.length} 个案件状态变更为「${st.name}」` });
  for (const row of rows) {
    if (row.assignee_id) pushEvent('status_changed', row.assignee_id, '📌 案件 ' + row.case_no + ' 状态变更为「' + st.name + '」（批量）\n\n👤 操作人：' + user.username + '\n⏰ 时间：' + fmtDateTime(new Date()), { link: '/cases/' + row.id });
  }
  res.json({ ok: true, updated: rows.length });
});

/* ---------- 批量分配负责人 ---------- */
router.post('/cases/batch/assignee', requirePermission('cases.assign'), requirePermission('cases.edit'), async (req, res, next) => {
  const ids = [].concat(req.body.ids || []).map(Number).filter(Boolean);
  const assigneeId = parseInt(req.body.assignee_id, 10);
  if (!ids.length) return res.status(400).json({ error: '请选择案件' });
  if (!assigneeId) return res.status(400).json({ error: '请选择负责人' });
  const target = (await pool.query(`SELECT id, display_name FROM users WHERE id = $1 AND active = TRUE`, [assigneeId])).rows[0];
  if (!target) return res.status(400).json({ error: '负责人不存在' });

  const user = req.session.user;
  const scope = hasPermission(user, 'cases.view_all')
    ? ''
    : ` AND (assignee_id = ${user.id} OR sign_staff_id = ${user.id})`;
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
  const assParam = ids.length + 1;
  const rows = (await pool.query(
    `UPDATE cases SET assignee_id = $${assParam}, updated_at = now()
     WHERE deleted_at IS NULL AND id IN (${placeholders})${scope}
     RETURNING id, case_no, assignee_id`,
    [...ids, assigneeId]
  )).rows;
  if (!rows.length) return res.status(400).json({ error: '没有可更新的案件' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const row of rows) {
      await client.query(
        `INSERT INTO case_history (case_id, action, note, operator_id) VALUES ($1,'edit',$2,$3)`,
        [row.id, `负责人变更为「${target.display_name}」（批量）`, user.id]
      );
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }

  await audit(req, '批量分配负责人', { entity_type: 'case', detail: `批量将 ${rows.length} 个案件分配给「${target.display_name}」` });
  for (const row of rows) {
    pushEvent('case_assigned', assigneeId, '📋 案件 ' + row.case_no + ' 已分配给您（批量）\n\n👤 操作人：' + user.username + '\n⏰ 时间：' + fmtDateTime(new Date()), { link: '/cases/' + row.id });
  }
  res.json({ ok: true, updated: rows.length });
});

/* ---------- 下一步流程 ---------- */
router.post('/cases/:id/next-action', requirePermission('cases.remind'), needCase, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = req.caseRow.id;
    const nextAction = (req.body.next_action || '').trim() || null;
    const reminderAt = req.body.reminder_at ? new Date(req.body.reminder_at) : null;
    await client.query(
      `UPDATE cases SET next_action=$1, reminder_at=$2, reminder_ack_at=NULL, reminder_ack_by=NULL, updated_at=now() WHERE id=$3`,
      [nextAction, reminderAt, id]
    );
    await audit(req, '更新下一步流程', { entity_type: 'case', entity_id: id, detail: '案号 ' + req.caseRow.case_no + ' 下一步：' + (nextAction || '（空）'), before: { next_action: req.caseRow.next_action, reminder_at: req.caseRow.reminder_at }, after: { next_action: nextAction, reminder_at: reminderAt } });
    if (req.caseRow.assignee_id) {
      const dateHint = reminderAt ? '\n⏰ 提醒时间：' + fmtDateTime(reminderAt) : '';
      const typeHint = req.caseRow.type_name ? '\n📂 案件类型：' + req.caseRow.type_name : '';
      const statusHint = req.caseRow.status_name ? '\n📈 当前进度：' + req.caseRow.status_name : '';
      pushEvent('reminder_due', req.caseRow.assignee_id, '⏰ 案件 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」设置了进度提醒' + typeHint + statusHint + dateHint + '\n📝 进度内容：' + (nextAction || '（未填写）') + '\n\n👤 操作人：' + req.session.user.username + '\n⏰ 时间：' + fmtDateTime(new Date()), { link: '/cases/' + req.caseRow.id });
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
  finally { client.release(); }
});

router.post('/cases/:id/reminder/ack', needCase, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = req.caseRow.id;
    await client.query(
      `UPDATE cases SET reminder_ack_at=now(), reminder_ack_by=$1, updated_at=now() WHERE id=$2`,
      [req.session.user.id, id]
    );
    await audit(req, '确认提醒', { entity_type: 'case', entity_id: id, detail: '案号 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」' });
    res.json({ ok: true });
  } catch (e) { next(e); }
  finally { client.release(); }
});

/* ---------- 多进度提醒：一案多条（不同日期、不同内容） ---------- */
async function loadReminders(caseId) {
  const { rows } = await pool.query(
    `SELECT id, remind_at, content, notified_at, ack_at
     FROM case_reminders WHERE case_id = $1 ORDER BY remind_at ASC, id ASC`,
    [caseId]
  );
  return rows;
}

// 把 cases.next_action/reminder_at 同步为最近一条未签收提醒（列表页"下一步"列展示用）
async function syncPrimaryReminder(client, caseId) {
  await client.query(
    `UPDATE cases SET
       next_action = (SELECT content FROM case_reminders WHERE case_id = $1 AND ack_at IS NULL ORDER BY remind_at ASC, id ASC LIMIT 1),
       reminder_at = (SELECT remind_at FROM case_reminders WHERE case_id = $1 AND ack_at IS NULL ORDER BY remind_at ASC, id ASC LIMIT 1),
       reminder_notified_at = NULL, reminder_ack_at = NULL, reminder_ack_by = NULL,
       updated_at = now()
     WHERE id = $1`,
    [caseId]
  );
}

router.post('/cases/:id/reminders', requirePermission('cases.remind'), needCase, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const caseId = req.caseRow.id;
    const content = (req.body.content || '').trim();
    const remindAt = req.body.remind_at ? new Date(req.body.remind_at) : null;
    if (!content) return res.status(400).json({ error: '提醒内容不能为空' });
    if (!remindAt || isNaN(remindAt.getTime())) return res.status(400).json({ error: '提醒时间无效' });
    const { rows } = await client.query(
      `INSERT INTO case_reminders (case_id, remind_at, content) VALUES ($1, $2, $3)
       RETURNING id, remind_at, content, notified_at, ack_at`,
      [caseId, remindAt, content]
    );
    await syncPrimaryReminder(client, caseId);
    await audit(req, '新增进度提醒', { entity_type: 'case', entity_id: caseId, detail: '案号 ' + req.caseRow.case_no + ' 新增提醒：' + content + '（' + fmtDateTime(remindAt) + '）' });
    if (req.caseRow.assignee_id) {
      const typeHint = req.caseRow.type_name ? '\n📂 案件类型：' + req.caseRow.type_name : '';
      const statusHint = req.caseRow.status_name ? '\n📈 当前进度：' + req.caseRow.status_name : '';
      pushEvent('reminder_due', req.caseRow.assignee_id, '⏰ 案件 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」新增进度提醒' + typeHint + statusHint + '\n⏰ 提醒时间：' + fmtDateTime(remindAt) + '\n📝 提醒内容：' + content + '\n\n👤 操作人：' + req.session.user.username + '\n⏰ 时间：' + fmtDateTime(new Date()), { link: '/cases/' + caseId });
    }
    res.json({ ok: true, reminder: rows[0], reminders: await loadReminders(caseId) });
  } catch (e) { next(e); }
  finally { client.release(); }
});

router.post('/cases/:id/reminders/:rid/update', requirePermission('cases.remind'), needCase, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const caseId = req.caseRow.id;
    const rid = parseInt(req.params.rid, 10);
    const content = (req.body.content || '').trim();
    const remindAt = req.body.remind_at ? new Date(req.body.remind_at) : null;
    if (!rid) return res.status(400).json({ error: '参数无效' });
    if (!content) return res.status(400).json({ error: '提醒内容不能为空' });
    if (!remindAt || isNaN(remindAt.getTime())) return res.status(400).json({ error: '提醒时间无效' });
    // 修改日期时重新武装推送（notified_at 清空），只改内容则不重推
    const { rows } = await client.query(
      `UPDATE case_reminders SET
         content = $1,
         remind_at = $2,
         notified_at = CASE WHEN remind_at IS DISTINCT FROM $2 THEN NULL ELSE notified_at END
       WHERE id = $3 AND case_id = $4
       RETURNING id, remind_at, content, notified_at, ack_at`,
      [content, remindAt, rid, caseId]
    );
    if (!rows.length) return res.status(404).json({ error: '提醒不存在' });
    await syncPrimaryReminder(client, caseId);
    await audit(req, '修改进度提醒', { entity_type: 'case', entity_id: caseId, detail: '案号 ' + req.caseRow.case_no + ' 修改提醒：' + content + '（' + fmtDateTime(remindAt) + '）' });
    res.json({ ok: true, reminder: rows[0], reminders: await loadReminders(caseId) });
  } catch (e) { next(e); }
  finally { client.release(); }
});

router.post('/cases/:id/reminders/:rid/delete', requirePermission('cases.remind'), needCase, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const caseId = req.caseRow.id;
    const rid = parseInt(req.params.rid, 10);
    if (!rid) return res.status(400).json({ error: '参数无效' });
    const { rows } = await client.query(
      `DELETE FROM case_reminders WHERE id = $1 AND case_id = $2 RETURNING content`,
      [rid, caseId]
    );
    if (!rows.length) return res.status(404).json({ error: '提醒不存在' });
    await syncPrimaryReminder(client, caseId);
    await audit(req, '删除进度提醒', { entity_type: 'case', entity_id: caseId, detail: '案号 ' + req.caseRow.case_no + ' 删除提醒：' + rows[0].content });
    res.json({ ok: true, reminders: await loadReminders(caseId) });
  } catch (e) { next(e); }
  finally { client.release(); }
});

router.post('/cases/:id/reminders/:rid/ack', needCase, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const caseId = req.caseRow.id;
    const rid = parseInt(req.params.rid, 10);
    if (!rid) return res.status(400).json({ error: '参数无效' });
    const { rows } = await client.query(
      `UPDATE case_reminders SET ack_at = COALESCE(ack_at, now()), ack_by = COALESCE(ack_by, $1)
       WHERE id = $2 AND case_id = $3 RETURNING id`,
      [req.session.user.id, rid, caseId]
    );
    if (!rows.length) return res.status(404).json({ error: '提醒不存在' });
    await syncPrimaryReminder(client, caseId);
    await audit(req, '确认提醒', { entity_type: 'case', entity_id: caseId, detail: '案号 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」签收一条进度提醒' });
    res.json({ ok: true, reminders: await loadReminders(caseId) });
  } catch (e) { next(e); }
  finally { client.release(); }
});

router.post('/cases/:id/fee', requirePermission('cases.fee'), needCase, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = req.caseRow.id;
    const feeAgreement = (req.body.fee_agreement || '').trim() || null;
    const feeDetails = (req.body.fee_details || '').trim() || null;
    const targetAmount = req.body.target_amount ? parseFloat(req.body.target_amount) : null;
    const receivedAmount = req.body.received_amount ? parseFloat(req.body.received_amount) : null;
    await client.query(
      `UPDATE cases SET fee_agreement=$1, fee_details=$2, target_amount=$3, received_amount=$4, updated_at=now() WHERE id=$5`,
      [feeAgreement, feeDetails, targetAmount, receivedAmount, id]
    );
    await audit(req, '更新费用信息', { entity_type: 'case', entity_id: id, detail: '案号 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」', before: { fee_agreement: req.caseRow.fee_agreement, fee_details: req.caseRow.fee_details, target_amount: req.caseRow.target_amount, received_amount: req.caseRow.received_amount }, after: { fee_agreement: feeAgreement, fee_details: feeDetails, target_amount: targetAmount, received_amount: receivedAmount } });
    res.json({ ok: true });
  } catch (e) { next(e); }
  finally { client.release(); }
});

/* ---------- 结构化费用 CRUD ---------- */
const FEE_TYPES_FALLBACK = ['保全费', '鉴定费', '一审诉讼费', '二审诉讼费', '律师费', '差旅费', '茶水费', '公证费', '其他'];
async function getFeeTypeNames() {
  const { rows } = await pool.query(`SELECT name FROM fee_types WHERE active = TRUE ORDER BY sort`);
  return rows.length ? rows.map(r => r.name) : FEE_TYPES_FALLBACK;
}

router.get('/cases/:id/fees', requirePermission('cases.view'), needCase, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT f.*, TO_CHAR(f.paid_at, 'YYYY-MM-DD') AS paid_at, u.display_name AS creator_name
       FROM case_fees f LEFT JOIN users u ON f.created_by = u.id
       WHERE f.case_id = $1 ORDER BY f.created_at DESC`, [req.caseRow.id]
    );
    const { rows: agg } = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN direction='income' THEN amount ELSE 0 END),0) AS income_total,
         COALESCE(SUM(CASE WHEN direction='expense' THEN amount ELSE 0 END),0) AS expense_total,
         COALESCE(SUM(CASE WHEN direction='income' AND status='paid' THEN amount ELSE 0 END),0) AS income_paid,
         COALESCE(SUM(CASE WHEN direction='expense' AND status='paid' THEN amount ELSE 0 END),0) AS expense_paid,
         COALESCE(SUM(CASE WHEN direction='expense' AND paid_by='client' THEN amount ELSE 0 END),0) AS client_fee_total,
         COALESCE(SUM(CASE WHEN direction='expense' AND paid_by='staff' THEN amount ELSE 0 END),0) AS staff_fee_total
       FROM case_fees WHERE case_id = $1`, [req.caseRow.id]
    );
    const feeTypes = await getFeeTypeNames();
    const receivedAmount = req.caseRow.received_amount || 0;
    const staffFeeTotal = agg[0].staff_fee_total || 0;
    const net = receivedAmount - staffFeeTotal;
    res.json({ ok: true, fees: rows, summary: { ...agg[0], received_amount: receivedAmount, net }, feeTypes });
  } catch (e) { next(e); }
});

router.post('/cases/:id/fees', requirePermission('cases.fee'), needCase, feeUpload.single('file'), validateUploadedFiles, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { fee_type, amount, direction, payer, status, paid_at, note, paid_by } = req.body;
    const feeTypes = await getFeeTypeNames();
    if (!fee_type || !feeTypes.includes(fee_type)) return res.status(400).json({ error: '费用类型无效' });
    if (!amount || isNaN(amount)) return res.status(400).json({ error: '金额无效' });
    const dir = direction === 'income' ? 'income' : 'expense';
    const st = ['pending', 'paid', 'advanced', 'waived'].includes(status) ? status : 'pending';
    const pb = paid_by === 'staff' ? 'staff' : 'client';
    const f = req.file || null;
    const { rows } = await client.query(
      `INSERT INTO case_fees (case_id, fee_type, amount, direction, payer, paid_by, status, paid_at, file_path, file_original_name, file_mime, file_size, note, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [req.caseRow.id, fee_type, amount, dir, payer || null, pb, st, paid_at || null,
       f ? (caseFolder(req.caseRow) + '/fees/' + f.filename) : null,
       f ? f.originalname : null, f ? f.mimetype : null, f ? f.size : 0,
       note || null, req.session.user.id]
    );
    await audit(req, '新增费用', { entity_type: 'case_fee', entity_id: rows[0].id, detail: `案号 ${req.caseRow.case_no}「${req.caseRow.title}」${fee_type} ¥${amount}` });
    pushEvent('fee_changed', (req.caseRow.assignee_id || req.caseRow.initiator_id), '💳 费用新增\n\n📋 案号：' + req.caseRow.case_no + '「' + req.caseRow.title + '」\n🧾 费用类型：' + fee_type + '\n💰 金额：¥' + amount + (dir === 'income' ? '（收入）' : '（支出）') + '\n👥 付款方：' + (pb === 'staff' ? '员工/公司垫付' : '当事人/家属支付') + (payer ? '（' + payer + '）' : '') + '\n📌 状态：' + (st === 'paid' ? '已收取' : st === 'pending' ? '待收取' : st === 'advanced' ? '垫付' : '减免') + (note ? '\n📝 备注：' + note : '') + '\n\n✍️ 操作人：' + req.session.user.username + '\n🕐 时间：' + fmtDateTime(new Date()), { link: '/cases/' + req.caseRow.id });
    res.json({ ok: true, id: rows[0].id });
  } catch (e) { next(e); }
  finally { client.release(); }
});

router.put('/cases/:id/fees/:fid', requirePermission('cases.fee'), needCase, feeUpload.single('file'), validateUploadedFiles, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const fid = parseInt(req.params.fid);
    const { rows: existing } = await client.query('SELECT * FROM case_fees WHERE id=$1 AND case_id=$2', [fid, req.caseRow.id]);
    if (!existing.length) return res.status(404).json({ error: '费用记录不存在' });
    const old = existing[0];
    const { fee_type, amount, direction, payer, status, paid_at, note, remove_file, paid_by } = req.body;
    const ft = fee_type || old.fee_type;
    const amt = amount != null ? amount : old.amount;
    const dir = direction || old.direction;
    const st = ['pending', 'paid', 'advanced', 'waived'].includes(status) ? status : old.status;
    const pb = paid_by === 'staff' ? 'staff' : paid_by === 'client' ? 'client' : old.paid_by || 'client';
    const f = req.file || null;
    let filePath = old.file_path, fName = old.file_original_name, fMime = old.file_mime, fSize = old.file_size;
    if (remove_file === '1' && !f) {
      if (old.file_path) { const abs = path.join(getUploadDir(), old.file_path); if (fs.existsSync(abs)) try { fs.unlinkSync(abs); } catch {} }
      filePath = null; fName = null; fMime = null; fSize = 0;
    }
    if (f) {
      if (old.file_path) { const abs = path.join(getUploadDir(), old.file_path); if (fs.existsSync(abs)) try { fs.unlinkSync(abs); } catch {} }
      filePath = caseFolder(req.caseRow) + '/fees/' + f.filename;
      fName = f.originalname; fMime = f.mimetype; fSize = f.size;
    }
    await client.query(
      `UPDATE case_fees SET fee_type=$1, amount=$2, direction=$3, payer=$4, status=$5, paid_at=$6, file_path=$7, file_original_name=$8, file_mime=$9, file_size=$10, note=$11, paid_by=$12, updated_at=now() WHERE id=$13`,
      [ft, amt, dir, payer != null ? payer : old.payer, st, paid_at != null ? paid_at : old.paid_at, filePath, fName, fMime, fSize, note != null ? note : old.note, pb, fid]
    );
    await audit(req, '修改费用', { entity_type: 'case_fee', entity_id: fid, detail: `案号 ${req.caseRow.case_no}「${req.caseRow.title}」${ft} ¥${amt}`, before: { fee_type: old.fee_type, amount: old.amount, direction: old.direction, status: old.status, paid_by: old.paid_by }, after: { fee_type: ft, amount: amt, direction: dir, status: st, paid_by: pb } });
    const changes = [];
    if (old.fee_type !== ft) changes.push('费用类型 ' + old.fee_type + ' → ' + ft);
    if (Number(old.amount) !== Number(amt)) changes.push('金额 ¥' + old.amount + ' → ¥' + amt);
    if ((old.direction || 'income') !== dir) changes.push('方向 ' + (old.direction === 'expense' ? '支出' : '收入') + ' → ' + (dir === 'expense' ? '支出' : '收入'));
    const newPayer = payer != null ? payer : old.payer;
    if (old.payer !== newPayer) changes.push('付款方 ' + (old.payer || '（空）') + ' → ' + (newPayer || '（空）'));
    if ((old.paid_by || 'client') !== pb) changes.push('垫付方 ' + ((old.paid_by || 'client') === 'staff' ? '员工/公司垫付' : '当事人/家属支付') + ' → ' + (pb === 'staff' ? '员工/公司垫付' : '当事人/家属支付'));
    if (old.status !== st) changes.push('状态 ' + (old.status === 'paid' ? '已收取' : old.status === 'pending' ? '待收取' : old.status === 'advanced' ? '垫付' : '减免') + ' → ' + (st === 'paid' ? '已收取' : st === 'pending' ? '待收取' : st === 'advanced' ? '垫付' : '减免'));
    pushEvent('fee_changed', (req.caseRow.assignee_id || req.caseRow.initiator_id), '💳 费用修改\n\n📋 案号：' + req.caseRow.case_no + '「' + req.caseRow.title + '」\n✏️ 变更内容：' + (changes.length ? changes.join('；') : '（无实质字段变化）') + '\n\n✍️ 操作人：' + req.session.user.username + '\n🕐 时间：' + fmtDateTime(new Date()), { link: '/cases/' + req.caseRow.id });
    res.json({ ok: true });
  } catch (e) { next(e); }
  finally { client.release(); }
});

router.delete('/cases/:id/fees/:fid', requirePermission('cases.fee'), needCase, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const fid = parseInt(req.params.fid);
    const { rows } = await client.query('DELETE FROM case_fees WHERE id=$1 AND case_id=$2 RETURNING *', [fid, req.caseRow.id]);
    if (!rows.length) return res.status(404).json({ error: '费用记录不存在' });
    const old = rows[0];
    if (old.file_path) { const abs = path.join(getUploadDir(), old.file_path); if (fs.existsSync(abs)) try { fs.unlinkSync(abs); } catch {} }
    await audit(req, '删除费用', { entity_type: 'case_fee', entity_id: fid, detail: `案号 ${req.caseRow.case_no}「${req.caseRow.title}」${old.fee_type} ¥${old.amount}`, before: { fee_type: old.fee_type, amount: old.amount, direction: old.direction } });
    pushEvent('fee_changed', (req.caseRow.assignee_id || req.caseRow.initiator_id), '🗑️ 费用删除\n\n📋 案号：' + req.caseRow.case_no + '「' + req.caseRow.title + '」\n🧾 费用类型：' + old.fee_type + '\n💰 金额：¥' + old.amount + (old.direction === 'expense' ? '（支出）' : '（收入）') + (old.payer ? '\n👤 付款方：' + old.payer : '') + '\n\n✍️ 操作人：' + req.session.user.username + '\n🕐 时间：' + fmtDateTime(new Date()), { link: '/cases/' + req.caseRow.id });
    res.json({ ok: true });
  } catch (e) { next(e); }
  finally { client.release(); }
});

router.get('/cases/:id/fees/:fid/file', requirePermission('cases.view'), needCase, async (req, res, next) => {
  try {
    const fid = parseInt(req.params.fid);
    const { rows } = await pool.query('SELECT * FROM case_fees WHERE id=$1 AND case_id=$2', [fid, req.caseRow.id]);
    if (!rows.length || !rows[0].file_path) return res.status(404).json({ error: '文件不存在' });
    const filePath = path.join(getUploadDir(), rows[0].file_path);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: '文件已被删除' });
    res.setHeader('Content-Type', rows[0].file_mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(rows[0].file_original_name || 'file')}`);
    fs.createReadStream(filePath).pipe(res);
  } catch (e) { next(e); }
});

/* ---------- 附件上传 ---------- */
router.post('/cases/:id/attachments', requirePermission('attachments.manage'), needCase, upload.array('files'), validateUploadedFiles, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const files = req.files || [];
    const user = req.session.user;
    const remark = (req.body.remark || '').trim();
    if (files.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: '未选择文件' }); }

    const list = [];
    const crypto = require('crypto');
    for (const f of files) {
      // 计算文件 SHA-256 指纹：同一文件重复上传哈希必然相同，用于「疑似重复上传」判定（不受 OCR 号码噪声影响）
      let fileHash = null;
      try { fileHash = crypto.createHash('sha256').update(fs.readFileSync(f.path)).digest('hex'); } catch (e) { fileHash = null; }
      const fixedName = Buffer.from(f.originalname, 'latin1').toString('utf8');
      let mime = f.mimetype || 'application/octet-stream';
      if (mime === 'application/octet-stream') {
        const ext = path.extname(f.originalname).toLowerCase();
        const mimeMap = {
          '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
          '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
          '.pdf': 'application/pdf',
          '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          '.txt': 'text/plain', '.csv': 'text/csv',
          '.zip': 'application/zip', '.rar': 'application/x-rar-compressed', '.7z': 'application/x-7z-compressed',
        };
        mime = mimeMap[ext] || 'application/octet-stream';
      }
      const ins = await client.query(
        `INSERT INTO attachments (case_id, original_name, stored_name, mime_type, size, uploaded_by, remark, file_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [req.caseRow.id, fixedName, caseFolder(req.caseRow) + '/' + f.filename, mime, f.size, user.id, remark || null, fileHash]
      );
      list.push({ id: ins.rows[0].id, original_name: fixedName, remark, stored: caseFolder(req.caseRow) + '/' + f.filename, mime, file_hash: fileHash });
    }
    await addHistory(client, req.caseRow.id, 'attachment', user.id, { note: `上传附件 ${files.length} 个` });
    await client.query('COMMIT');
    // 后台异步预转码（Word/Excel/CSV → PDF）：不阻塞上传响应，首次预览即时可用
    for (const f of files) {
      try {
        const origin = Buffer.from(f.originalname, 'latin1').toString('utf8');
        const storedPath = path.join(getUploadDir(), caseFolder(req.caseRow) + '/' + f.filename);
        const lower = origin.toLowerCase();
        const isOffice = (f.mimetype || '').includes('wordprocessing') || f.mimetype === 'application/msword'
          || (f.mimetype || '').includes('spreadsheet') || f.mimetype === 'application/vnd.ms-excel'
          || /\.(docx?|wps|rtf|xlsx?|csv)$/.test(lower);
        if (isOffice && fs.existsSync(storedPath)) {
          setImmediate(() => {
            convertOfficeToPdfCached(storedPath, storedPath + '.preview.pdf').catch(() => { /* 预转码失败不阻塞，预览时可重试 */ });
          });
        }
      } catch (e) { /* ignore */ }
    }
    await audit(req, '上传附件', { entity_type: 'case', entity_id: req.caseRow.id, detail: '案号 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」上传 ' + files.length + ' 个附件' + (remark ? '（备注：' + remark + '）' : '') });
    // 后台发票识别：仅备注含「发票」的分组自动识别（病历等其他附件不扫描，避免大量无谓 OCR）；
    // 其他分组的个别附件可用行内「重新识别」按钮手动补识
    if (remark.includes('发票')) {
      for (const item of list) {
        if (isRecognizableMime(item.mime)) {
          enqueueInvoiceTask(() => recognizeInvoiceAttachment({ id: item.id, stored_name: item.stored, mime_type: item.mime }));
        }
      }
    }
    if (req.caseRow.assignee_id) {
      pushEvent('new_attachment', req.caseRow.assignee_id, '📎 案件 ' + req.caseRow.case_no + '「' + req.caseRow.title + '」上传了 ' + files.length + ' 个附件' + (remark ? '（' + remark + '）' : '') + '\n\n👤 操作人：' + req.session.user.username + '\n⏰ 时间：' + fmtDateTime(new Date()), { link: '/cases/' + req.caseRow.id });
    }
    res.json({ ok: true, files: list });
  } catch (e) { await client.query('ROLLBACK'); next(e); }
  finally { client.release(); }
});

/* ---------- 附件替换 ---------- */
router.post('/attachments/:id/replace', requirePermission('attachments.manage'), upload.single('file'), validateUploadedFiles, async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: '未选择文件' });
    const id = parseInt(req.params.id, 10);
    const att = (await pool.query(`SELECT * FROM attachments WHERE id = $1`, [id])).rows[0];
    if (!att) { if (req.file) fs.unlinkSync(path.join(getUploadDir(), req.file.filename)); return res.status(404).json({ error: '附件不存在' }); }

    const caseRow = await getCaseForPermission({ params: { id: att.case_id } });
    if (!canViewCase(req.session.user, caseRow)) {
      if (req.file) fs.unlinkSync(path.join(getUploadDir(), req.file.filename));
      return res.status(403).json({ error: '无权操作' });
    }

    const oldPath = path.join(getUploadDir(), att.stored_name);
    // 新文件先落到根目录，再移动到该案件文件夹
    const folder = caseFolder(caseRow);
    const newRel = folder + '/' + req.file.filename;
    const newPath = path.join(getUploadDir(), newRel);
    if (path.join(getUploadDir(), req.file.filename) !== newPath) {
      fs.mkdirSync(path.dirname(newPath), { recursive: true });
      fs.renameSync(path.join(getUploadDir(), req.file.filename), newPath);
    }
    // 同理兜底 mime
    let mime = req.file.mimetype || 'application/octet-stream';
    if (mime === 'application/octet-stream') {
      const ext = path.extname(req.file.originalname).toLowerCase();
      const mimeMap = {
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
        '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
        '.pdf': 'application/pdf',
        '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        '.txt': 'text/plain', '.csv': 'text/csv',
        '.zip': 'application/zip', '.rar': 'application/x-rar-compressed', '.7z': 'application/x-7z-compressed',
      };
      mime = mimeMap[ext] || 'application/octet-stream';
    }
    // 重新计算文件 SHA-256 指纹（替换后文件内容已变，旧 hash 失效）
    const cryptoR = require('crypto');
    let newHash = null;
    try { newHash = cryptoR.createHash('sha256').update(fs.readFileSync(newPath)).digest('hex'); } catch (e) { newHash = null; }
    await pool.query(
      `UPDATE attachments SET original_name=$1, stored_name=$2, mime_type=$3, size=$4, file_hash=$5,
         invoice_no=NULL, invoice_amount=NULL, invoice_date=NULL, invoice_status=NULL, invoice_error=NULL
       WHERE id=$6`,
      [Buffer.from(req.file.originalname, 'latin1').toString('utf8'), newRel, mime, req.file.size, newHash, id]
    );
    // 替换后重新排队发票识别（仅备注含「发票」的附件；其他分组不自动扫描）
    if (isRecognizableMime(mime) && String(att.remark || '').includes('发票')) {
      enqueueInvoiceTask(() => recognizeInvoiceAttachment({ id, stored_name: newRel, mime_type: mime }));
    }
    await pool.query(
      `INSERT INTO case_history (case_id, action, note, operator_id) VALUES ($1,'attachment',$2,$3)`,
      [att.case_id, '替换附件', req.session.user.id]
    );
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    const oldCache = oldPath + '.preview.pdf';
    if (fs.existsSync(oldCache)) fs.unlinkSync(oldCache);
    await audit(req, '替换附件', { entity_type: 'attachment', entity_id: id, detail: '附件「' + att.original_name + '」→「' + Buffer.from(req.file.originalname, 'latin1').toString('utf8') + '」', before: { original_name: att.original_name, size: att.size }, after: { original_name: Buffer.from(req.file.originalname, 'latin1').toString('utf8'), size: req.file.size } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 附件删除 ---------- */
router.post('/attachments/:id/delete', requirePermission('attachments.manage'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const att = (await pool.query(`SELECT * FROM attachments WHERE id = $1`, [id])).rows[0];
    if (!att) return res.status(404).json({ error: '附件不存在' });

    const caseRow = await getCaseForPermission({ params: { id: att.case_id } });
    if (!canViewCase(req.session.user, caseRow)) return res.status(403).json({ error: '无权操作' });

    await pool.query(`DELETE FROM attachments WHERE id = $1`, [id]);
    await pool.query(
      `INSERT INTO case_history (case_id, action, note, operator_id) VALUES ($1,'attachment-del',$2,$3)`,
      [att.case_id, `删除附件：${att.original_name}`, req.session.user.id]
    );
    const fp = path.join(getUploadDir(), att.stored_name);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    const cachePath = fp + '.preview.pdf';
    if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
    await audit(req, '删除附件', { entity_type: 'attachment', entity_id: id, detail: '附件「' + att.original_name + '」' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 发票识别：手动重新识别 / 修正 ---------- */
// 重新识别（异步排队，前端轮询附件列表或刷新查看结果）
router.post('/attachments/:id/recognize', requirePermission('attachments.manage'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const att = (await pool.query(`SELECT * FROM attachments WHERE id = $1`, [id])).rows[0];
    if (!att) return res.status(404).json({ error: '附件不存在' });
    const caseRow = await getCaseForPermission({ params: { id: att.case_id } });
    if (!caseRow || !canViewCase(req.session.user, caseRow)) return res.status(403).json({ error: '无权操作' });
    if (!isRecognizableMime(att.mime_type)) return res.status(400).json({ error: '仅图片和 PDF 支持发票识别' });
    enqueueInvoiceTask(() => recognizeInvoiceAttachment(att));
    await audit(req, '重新识别发票', { entity_type: 'attachment', entity_id: id, detail: '附件「' + att.original_name + '」' });
    res.json({ ok: true, queued: true });
  } catch (e) { next(e); }
});

// 手动修正发票信息
router.post('/attachments/:id/invoice', requirePermission('attachments.manage'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const att = (await pool.query(`SELECT * FROM attachments WHERE id = $1`, [id])).rows[0];
    if (!att) return res.status(404).json({ error: '附件不存在' });
    const caseRow = await getCaseForPermission({ params: { id: att.case_id } });
    if (!caseRow || !canViewCase(req.session.user, caseRow)) return res.status(403).json({ error: '无权操作' });
    const no = (req.body.invoice_no || '').trim() || null;
    const amount = (req.body.invoice_amount === '' || req.body.invoice_amount == null) ? null : Number(req.body.invoice_amount);
    const date = (req.body.invoice_date || '').trim() || null;
    if (no && String(no).length > 32) return res.status(400).json({ error: '发票号过长' });
    if (amount != null && (!isFinite(amount) || amount < 0)) return res.status(400).json({ error: '金额格式不正确' });
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: '日期格式应为 YYYY-MM-DD' });
    await pool.query(
      `UPDATE attachments SET invoice_no=$2::text, invoice_amount=$3::numeric, invoice_date=$4::date,
         invoice_status=CASE WHEN $2::text IS NULL AND $3::numeric IS NULL AND $4::date IS NULL THEN 'none' ELSE 'done' END,
         invoice_error=NULL WHERE id=$1`,
      [id, no, amount, date]
    );
    await audit(req, '修正发票信息', { entity_type: 'attachment', entity_id: id, detail: '附件「' + att.original_name + '」发票号 ' + (no || '（空）') });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// 一键重新提取：从附件已存的 OCR 原文重新解析发票要素（不写库，仅返回候选值供前端核对填入）
router.post('/attachments/:id/extract', requirePermission('attachments.manage'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const att = (await pool.query(`SELECT invoice_ocr_text FROM attachments WHERE id = $1`, [id])).rows[0];
    if (!att) return res.status(404).json({ error: '附件不存在' });
    if (!att.invoice_ocr_text) return res.json({ ok: true, extracted: null, has_text: false });
    const inv = extractInvoice(att.invoice_ocr_text);
    res.json({ ok: true, extracted: inv, has_text: true });
  } catch (e) { next(e); }
});

/* ---------- 附件下载/预览 ---------- */
async function serveAttachment(req, res, inline) {
  try {
    const id = parseInt(req.params.id, 10);
    const att = (await pool.query(`SELECT * FROM attachments WHERE id = $1`, [id])).rows[0];
    if (!att) return res.status(404).json({ error: '附件不存在' });

    const caseRow = await getCaseForPermission({ params: { id: att.case_id } });
    if (!caseRow || !canViewCase(req.session.user, caseRow)) return res.status(403).json({ error: '无权访问' });

    const fp = path.join(getUploadDir(), att.stored_name);
    if (!fs.existsSync(fp)) return res.status(404).json({ error: '文件已被删除' });

    const safeName = Buffer.from(att.original_name, 'utf8').toString('latin1');
    // I1: 按扩展名映射安全 Content-Type；仅图片/PDF 内联，其它一律下载，避免存储型 XSS
    const mapped = contentTypeFor(att.stored_name);
    const canInline = isInlineSafe(att.stored_name);
    const ct = (inline && canInline) ? mapped : 'application/octet-stream';
    res.setHeader('Content-Disposition', `${(inline && canInline) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(att.original_name)}; filename="${safeName}"`);
    res.setHeader('Content-Type', ct);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    fs.createReadStream(fp).pipe(res);
  } catch (e) { next(e); }
}

router.get('/attachments/:id/download', (req, res, next) => serveAttachment(req, res, false).catch(next));
router.get('/attachments/:id/file', (req, res, next) => serveAttachment(req, res, true).catch(next));

/* 预览：图片/PDF 渲染页面，Word 转换 PDF 预览，其它类型直接内联（浏览器自行处理） */
router.get('/attachments/:id/preview', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const att = (await pool.query(`SELECT * FROM attachments WHERE id = $1`, [id])).rows[0];
    if (!att) return res.status(404).render('error', { title: '附件不存在', message: '附件不存在或已被删除。', user: req.session.user });

    const caseRow = await getCaseForPermission({ params: { id: att.case_id } });
    if (!caseRow || !canViewCase(req.session.user, caseRow)) return res.status(403).render('error', { title: '无权访问', message: '您无权查看该附件。', user: req.session.user });

    const fp = path.join(getUploadDir(), att.stored_name);
    if (!fs.existsSync(fp)) return res.status(404).render('error', { title: '文件丢失', message: '文件已被删除。', user: req.session.user });

    const mime = att.mime_type || '';
    const lower = att.original_name.toLowerCase();
    const isImage = mime.startsWith('image/');
    const isPdf = mime === 'application/pdf' || lower.endsWith('.pdf');
    const isWord = mime.includes('wordprocessing') || mime === 'application/msword' || /\.(docx?|wps|rtf)$/.test(lower);
    const isExcel = mime.includes('spreadsheet') || mime === 'application/vnd.ms-excel' || /\.(xlsx?|csv)$/.test(lower);

    if (isImage || isPdf || isWord || isExcel) {
      // P1: PDF 内嵌 base64 直传 pdf.js（规避客户端拦截器拦 /api/ 子请求）：
      // Word/Excel 仍走 preview-file 转换；图片走 /file 内联。
      let pdfB64 = '';
      if (isPdf) {
        try { pdfB64 = fs.readFileSync(fp).toString('base64'); }
        catch (e) { pdfB64 = ''; }
      }
      res.render('cases/preview', { att, caseId: caseRow.id, isImage, isPdf, isWord, isExcel, pdfB64, layout: false, isLibrary: false });
    } else {
      // 其他类型直接内联流式传输，浏览器若支持则预览，否则下载
      serveAttachment(req, res, true).catch(next);
    }
  } catch (e) { next(e); }
});

/* 预览文件流：PDF 直接内联；Word 转换 PDF 后内联（带缓存） */
router.get('/attachments/:id/preview-file', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const att = (await pool.query(`SELECT * FROM attachments WHERE id = $1`, [id])).rows[0];
    if (!att) return res.status(404).json({ error: '附件不存在' });

    const caseRow = await getCaseForPermission({ params: { id: att.case_id } });
    if (!caseRow || !canViewCase(req.session.user, caseRow)) return res.status(403).json({ error: '无权访问' });

    const fp = path.join(getUploadDir(), att.stored_name);
    if (!fs.existsSync(fp)) return res.status(404).json({ error: '文件已被删除' });

    const lower = att.original_name.toLowerCase();
    const isOffice = (att.mime_type || '').includes('wordprocessing') || att.mime_type === 'application/msword'
      || (att.mime_type || '').includes('spreadsheet') || att.mime_type === 'application/vnd.ms-excel'
      || /\.(docx?|wps|rtf|xlsx?|csv)$/.test(lower);

    let servePath = fp;
    let mime = att.mime_type || 'application/octet-stream';

    if (isOffice) {
      const cached = path.join(getUploadDir(), att.stored_name + '.preview.pdf');
      if (!fs.existsSync(cached)) {
        try {
          await convertOfficeToPdfCached(fp, cached);
        } catch (e) {
          return serveAttachment(req, res, true).catch(next);
        }
      }
      if (fs.existsSync(cached)) { servePath = cached; mime = 'application/pdf'; }
    }

    const safeName = Buffer.from(att.original_name, 'utf8').toString('latin1');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(att.original_name)}; filename="${safeName}"`);
    res.setHeader('Content-Type', mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(servePath).pipe(res);
  } catch (e) { next(e); }
});

/* 整案附件打包下载 zip */
router.get('/cases/:id/attachments/zip', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const c = await getCaseForPermission(req);
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权操作' });
    const files = (await pool.query(
      `SELECT a.id, a.original_name, a.stored_name FROM attachments a WHERE a.case_id = $1 ORDER BY a.created_at ASC, a.id ASC`, [id]
    )).rows;
    const zip = archiver('zip', { zlib: { level: 6 } });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent((c.case_no || 'case' + id) + '_附件.zip')}`);
    zip.on('error', (err) => next(err));
    zip.pipe(res);
    for (const f of files) {
      const fp = path.join(getUploadDir(), f.stored_name);
      if (!fs.existsSync(fp)) continue;
      zip.append(fs.createReadStream(fp), { name: path.basename(f.original_name) });
    }
    await zip.finalize();
  } catch (e) { next(e); }
});

/* ---------- 类型字段（表单切换用） ---------- */
router.get('/types/:id/fields', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const fields = (await pool.query(
      `SELECT * FROM case_fields WHERE case_type_id = $1 AND active = TRUE ORDER BY sort`, [id]
    )).rows;
    res.json(fields);
  } catch (e) { next(e); }
});

/* ---------- 用户管理 ---------- */
router.post('/users/create', requirePermission('system.users'), async (req, res, next) => {
  try {
    const username = (req.body.username || '').trim();
    const displayName = (req.body.display_name || '').trim();
    const password = req.body.password || '';
    const isSuperAdmin = req.session.user.role === 'super_admin';
    const role = (req.body.role || 'staff').trim();
    if (role === 'super_admin') return res.status(400).json({ error: '不能创建超级管理员账号' });
    if (role === 'admin' && !isSuperAdmin) return res.status(403).json({ error: '仅超级管理员可创建管理员账号' });
    if (!roleExists(role)) return res.status(400).json({ error: '角色不存在' });
    const wecomUserid = (req.body.wecom_userid || '').trim() || null;
    const pwErr = validatePasswordStrength(password);
    if (!username || !displayName || pwErr) {
      return res.status(400).json({ error: pwErr || '用户名、姓名必填，密码至少 8 位且须包含字母和数字' });
    }
    const dup = (await pool.query(`SELECT id FROM users WHERE username = $1`, [username])).rows;
    if (dup.length) return res.status(400).json({ error: '用户名已存在' });
    const hash = await bcrypt.hash(password, 10);
    const ins = await pool.query(
      `INSERT INTO users (username, password_hash, display_name, role, wecom_userid) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [username, hash, displayName, role, wecomUserid]
    );
    await audit(req, '新增用户', { entity_type: 'user', entity_id: ins.rows[0].id, detail: '用户名 ' + username + '（' + displayName + '，' + getRoleLabel(role) + '）', after: { username, display_name: displayName, role } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/users/:id/update', requirePermission('system.users'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const displayName = (req.body.display_name || '').trim();
    const isSuperAdmin = req.session.user.role === 'super_admin';
    const active = req.body.active === '1';
    if (!displayName) return res.status(400).json({ error: '姓名不能为空' });
    const target = (await pool.query(`SELECT * FROM users WHERE id = $1`, [id])).rows[0];
    if (!target) return res.status(404).json({ error: '用户不存在' });
    if (target.role === 'super_admin' || target.role === 'admin') {
      if (!isSuperAdmin) return res.status(403).json({ error: '仅超级管理员可管理管理员账号' });
    }
    const role = target.role === 'super_admin' ? 'super_admin' : ((req.body.role || target.role || 'staff').trim());
    if (role === 'super_admin') return res.status(400).json({ error: '不能把账号改为超级管理员' });
    if (role === 'admin' && !isSuperAdmin) return res.status(403).json({ error: '仅超级管理员可将账号设为管理员' });
    if (!roleExists(role)) return res.status(400).json({ error: '角色不存在' });
    if (target.id === req.session.user.id && target.role === 'super_admin') {
      return res.status(400).json({ error: '不能修改超级管理员账号的权限或停用自己' });
    }
    if (target.id === req.session.user.id && (target.role === 'admin') && role !== 'admin') {
      return res.status(400).json({ error: '不能移除自己的管理员权限' });
    }
    const wecomUserid = (req.body.wecom_userid !== undefined) ? ((req.body.wecom_userid || '').trim() || null) : target.wecom_userid;
    await pool.query(
      `UPDATE users SET display_name=$1, role=$2, active=$3, wecom_userid=$4 WHERE id=$5`,
      [displayName, role, active, wecomUserid, id]
    );
    await audit(req, '更新用户', { entity_type: 'user', entity_id: id, detail: '用户 ' + target.display_name + ' → ' + displayName + '（角色：' + getRoleLabel(role) + '，' + (active ? '启用' : '停用') + '）', before: { display_name: target.display_name, role: target.role, active: target.active }, after: { display_name: displayName, role, active } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/users/:id/reset', requirePermission('system.users'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const password = req.body.password || '';
    const pwErr = validatePasswordStrength(password);
    if (pwErr) return res.status(400).json({ error: pwErr });
    const target = (await pool.query(`SELECT role, display_name FROM users WHERE id = $1`, [id])).rows[0];
    if (!target) return res.status(404).json({ error: '用户不存在' });
    if ((target.role === 'super_admin' || target.role === 'admin') && req.session.user.role !== 'super_admin') {
      return res.status(403).json({ error: '仅超级管理员可重置管理员账号密码' });
    }
    // super_admin 操作 super_admin 时需二次确认（输入自己的密码）
    if (target.role === 'super_admin' && req.session.user.role === 'super_admin' && id !== req.session.user.id) {
      const confirmPw = req.body.confirm_password || '';
      if (!confirmPw) return res.status(400).json({ error: '重置超级管理员密码需输入您的登录密码确认', require_confirm: true });
      const me = (await pool.query(`SELECT password_hash FROM users WHERE id = $1`, [req.session.user.id])).rows[0];
      if (!me || !(await bcrypt.compare(confirmPw, me.password_hash))) {
        return res.status(403).json({ error: '确认密码错误' });
      }
    }
    const hash = await bcrypt.hash(password, 10);
    await pool.query(`UPDATE users SET password_hash = $1, must_change_password = TRUE WHERE id = $2`, [hash, id]);
    // 重置后使该用户已登录的会话失效
    try {
      await pool.query(`DELETE FROM user_sessions WHERE sess_data::text LIKE '%"userId":${id}%'`).catch(() => {});
    } catch (e) { /* 忽略会话清理失败 */ }
    await audit(req, '重置密码', { entity_type: 'user', entity_id: id, detail: '用户 ' + target.display_name + '（' + target.role + '）' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/users/:id/delete', requirePermission('system.users'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (id === req.session.user.id) return res.status(400).json({ error: '不能删除自己' });
    const target = (await pool.query(`SELECT role, display_name FROM users WHERE id = $1`, [id])).rows[0];
    if (!target) return res.status(404).json({ error: '用户不存在' });
    if ((target.role === 'super_admin' || target.role === 'admin') && req.session.user.role !== 'super_admin') {
      return res.status(403).json({ error: '仅超级管理员可停用管理员账号' });
    }
    // 停用 super_admin 需二次确认
    if (target.role === 'super_admin' && req.session.user.role === 'super_admin' && id !== req.session.user.id) {
      const confirmPw = req.body.confirm_password || '';
      if (!confirmPw) return res.status(400).json({ error: '停用超级管理员需输入您的登录密码确认', require_confirm: true });
      const me = (await pool.query(`SELECT password_hash FROM users WHERE id = $1`, [req.session.user.id])).rows[0];
      if (!me || !(await bcrypt.compare(confirmPw, me.password_hash))) {
        return res.status(403).json({ error: '确认密码错误' });
      }
    }
    await pool.query(`UPDATE users SET active = FALSE WHERE id = $1`, [id]);
    await audit(req, '停用用户', { entity_type: 'user', entity_id: id, detail: '用户 ' + target.display_name + '（' + target.role + '）' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 账号彻底删除（名下案件/附件保留，可指派给其他用户） ---------- */
router.post('/users/:id/remove', requirePermission('system.users'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const id = parseInt(req.params.id, 10);
    if (id === req.session.user.id) return res.status(400).json({ error: '不能删除自己' });
    const target = (await client.query(`SELECT id, role, display_name FROM users WHERE id = $1`, [id])).rows[0];
    if (!target) return res.status(404).json({ error: '用户不存在' });
    if (target.role === 'super_admin') return res.status(400).json({ error: '超级管理员账号不可删除' });
    if (target.role === 'admin' && req.session.user.role !== 'super_admin') {
      return res.status(403).json({ error: '仅超级管理员可删除管理员账号' });
    }
    let reassignTo = null;
    const raw = req.body.reassign_to;
    if (raw !== undefined && raw !== null && raw !== '' && raw !== 'null') {
      reassignTo = parseInt(raw, 10);
      if (isNaN(reassignTo)) return res.status(400).json({ error: '指派参数无效' });
      if (reassignTo === id) return res.status(400).json({ error: '不能指派给自己' });
      const rep = (await client.query(`SELECT id FROM users WHERE id = $1 AND active = TRUE`, [reassignTo])).rows[0];
      if (!rep) return res.status(400).json({ error: '被指派的用户不存在或已停用' });
    }
    // 案件指派：服务人员/签单人员都迁移到目标用户（未指派则清空，案件保留为未分配）
    await client.query(`UPDATE cases SET assignee_id = $1 WHERE assignee_id = $2`, [reassignTo, id]);
    await client.query(`UPDATE cases SET sign_staff_id = $1 WHERE sign_staff_id = $2`, [reassignTo, id]);
    // 历史/审计类外键引用清空为 NULL，保留案件与附件数据
    await client.query(`UPDATE cases SET created_by = NULL WHERE created_by = $1`, [id]);
    await client.query(`UPDATE cases SET reminder_ack_by = NULL WHERE reminder_ack_by = $1`, [id]);
    await client.query(`UPDATE case_history SET operator_id = NULL WHERE operator_id = $1`, [id]);
    await client.query(`UPDATE attachments SET uploaded_by = NULL WHERE uploaded_by = $1`, [id]);
    await client.query(`UPDATE contracts SET initiator_id = NULL WHERE initiator_id = $1`, [id]);
    await client.query(`DELETE FROM users WHERE id = $1`, [id]);
    await audit(req, '删除用户', { entity_type: 'user', entity_id: id, detail: '用户 ' + target.display_name + '（' + target.role + '）' + (reassignTo ? '，案件已指派给 ' + reassignTo : '') });
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK');
    next(e);
  } finally {
    client.release();
  }
});

/* ---------- 提权：将 admin 提升为 super_admin（仅 super_admin 可操作） ---------- */
router.post('/users/:id/promote', requirePermission('system.users'), async (req, res, next) => {
  try {
    if (req.session.user.role !== 'super_admin') return res.status(403).json({ error: '仅超级管理员可执行此操作' });
    const id = parseInt(req.params.id, 10);
    if (id === req.session.user.id) return res.status(400).json({ error: '不能提权自己' });
    const target = (await pool.query(`SELECT id, role, display_name FROM users WHERE id = $1`, [id])).rows[0];
    if (!target) return res.status(404).json({ error: '用户不存在' });
    if (target.role === 'super_admin') return res.status(400).json({ error: '该用户已是超级管理员' });
    if (target.role !== 'admin') return res.status(400).json({ error: '仅管理员角色可被提权为超级管理员' });
    await pool.query(`UPDATE users SET role = 'super_admin' WHERE id = $1`, [id]);
    await audit(req, '提权用户', { entity_type: 'user', entity_id: id, detail: '管理员 ' + target.display_name + ' → 超级管理员' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 撤销：将 super_admin 降回 admin（仅 super_admin 可操作） ---------- */
router.post('/users/:id/demote', requirePermission('system.users'), async (req, res, next) => {
  try {
    if (req.session.user.role !== 'super_admin') return res.status(403).json({ error: '仅超级管理员可执行此操作' });
    const id = parseInt(req.params.id, 10);
    if (id === req.session.user.id) return res.status(400).json({ error: '不能撤销自己的超级管理员身份' });
    const target = (await pool.query(`SELECT id, role, display_name FROM users WHERE id = $1`, [id])).rows[0];
    if (!target) return res.status(404).json({ error: '用户不存在' });
    if (target.role !== 'super_admin') return res.status(400).json({ error: '该用户不是超级管理员' });
    /* 保护：系统必须至少保留一名超级管理员 */
    const { rows: cnt } = await pool.query(`SELECT COUNT(*)::int AS n FROM users WHERE role = 'super_admin'`);
    if (cnt[0].n <= 1) return res.status(400).json({ error: '不能撤销最后一名超级管理员' });
    await pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [id]);
    await audit(req, '撤销超级管理员', { entity_type: 'user', entity_id: id, detail: '超级管理员 ' + target.display_name + ' → 管理员' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 角色权限配置 ---------- */
router.post('/roles/permissions', requirePermission('system.roles'), async (req, res, next) => {
  try {
    const role = (req.body.role || '').trim();
    const permissions = Array.isArray(req.body.permissions) ? req.body.permissions : [];
    if (role === 'super_admin') {
      return res.status(400).json({ error: '超级管理员权限固定为全部，不可修改' });
    }
    if (!roleExists(role)) {
      return res.status(400).json({ error: '角色不存在' });
    }
    const { setPermissions } = require('../src/permissions');
    await setPermissions(role, permissions);
    await audit(req, '更新角色权限', { entity_type: 'role', entity_id: role, detail: '角色「' + getRoleLabel(role) + '」权限：' + (permissions.length ? permissions.join('、') : '（全部移除）') });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 自定义角色管理 ---------- */
router.post('/roles/create', requirePermission('system.roles'), async (req, res, next) => {
  try {
    const key = (req.body.key || '').trim().toLowerCase();
    const label = (req.body.label || '').trim();
    const color = (req.body.color || '#6f42c1').trim();
    let created;
    try {
      created = await createRole(key, label, color);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    await audit(req, '新建角色', { entity_type: 'role', entity_id: created, detail: '角色「' + label + '」（' + key + '）', after: { key, label, color } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/roles/:key/update', requirePermission('system.roles'), async (req, res, next) => {
  try {
    const key = (req.params.key || '').trim().toLowerCase();
    const label = (req.body.label || '').trim();
    const color = (req.body.color || '#6f42c1').trim();
    if (!label) return res.status(400).json({ error: '角色名称不能为空' });
    try {
      await updateRole(key, label, color);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    await audit(req, '修改角色', { entity_type: 'role', entity_id: key, detail: '角色「' + label + '」（' + key + '）', after: { key, label, color } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/roles/:key/delete', requirePermission('system.roles'), async (req, res, next) => {
  try {
    const key = (req.params.key || '').trim().toLowerCase();
    try {
      await deleteRole(key);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    await audit(req, '删除角色', { entity_type: 'role', entity_id: key, detail: '删除角色 ' + key });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 案件类型 ---------- */
router.post('/types/create', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const code = (req.body.code || '').trim().toUpperCase();
    const name = (req.body.name || '').trim();
    const color = (req.body.color || '#0d6efd').trim();
    if (!code || !name) return res.status(400).json({ error: '类型编码和名称必填' });
    if (!/^[A-Z]{1,6}$/.test(code)) return res.status(400).json({ error: '编码只能是大写字母，1-6 位（如 JT）' });
    const dup = (await pool.query(`SELECT id FROM case_types WHERE code = $1`, [code])).rows;
    if (dup.length) return res.status(400).json({ error: '编码已存在' });
    const ins = await pool.query(
      `INSERT INTO case_types (code, name, color) VALUES ($1,$2,$3) RETURNING id`,
      [code, name, color]
    );
    await audit(req, '新增案件类型', { entity_type: 'case_type', entity_id: ins.rows[0].id, detail: '编码 ' + code + '「' + name + '」', after: { code, name, color } });
    res.json({ ok: true, id: ins.rows[0].id });
  } catch (e) { next(e); }
});

router.post('/types/:id/update', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const name = (req.body.name || '').trim();
    const color = (req.body.color || '#0d6efd').trim();
    const sort = parseInt(req.body.sort, 10) || 0;
    const active = req.body.active === '1';
    if (!name) return res.status(400).json({ error: '类型名称不能为空' });
    const old = (await pool.query(`SELECT code, name, color, active FROM case_types WHERE id=$1`, [id])).rows[0];
    if (!old) return res.status(404).json({ error: '类型不存在' });
    await pool.query(`UPDATE case_types SET name=$1, color=$2, sort=$3, active=$4 WHERE id=$5`, [name, color, sort, active, id]);
    await audit(req, '编辑案件类型', { entity_type: 'case_type', entity_id: id, detail: '类型「' + old.name + '」→「' + name + '」', before: { name: old.name, color: old.color, active: old.active }, after: { name, color, active } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/types/:id/delete', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const cnt = (await pool.query(`SELECT COUNT(*)::int AS n FROM cases WHERE case_type_id = $1 AND deleted_at IS NULL`, [id])).rows[0].n;
    if (cnt > 0) return res.status(400).json({ error: `该类型下还有 ${cnt} 起案件，无法删除。可将类型设为停用。` });
    const old = (await pool.query(`SELECT code, name FROM case_types WHERE id = $1`, [id])).rows[0];
    await pool.query(`DELETE FROM case_types WHERE id = $1`, [id]);
    if (old) await audit(req, '删除案件类型', { entity_type: 'case_type', entity_id: id, detail: '类型「' + old.name + '」（' + old.code + '）' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 费用类型 ---------- */
router.post('/fee-types/create', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const name = (req.body.name || '').trim();
    const sort = parseInt(req.body.sort, 10) || 0;
    if (!name) return res.status(400).json({ error: '费用类型名称必填' });
    const dup = (await pool.query(`SELECT id FROM fee_types WHERE name = $1`, [name])).rows;
    if (dup.length) return res.status(400).json({ error: '类型已存在' });
    const ins = await pool.query(`INSERT INTO fee_types (name, sort, active) VALUES ($1,$2,TRUE) RETURNING id`, [name, sort]);
    await audit(req, '新增费用类型', { entity_type: 'fee_type', entity_id: ins.rows[0].id, detail: '费用类型「' + name + '」', after: { name, sort } });
    res.json({ ok: true, id: ins.rows[0].id });
  } catch (e) { next(e); }
});

router.post('/fee-types/:id/update', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const name = (req.body.name || '').trim();
    const sort = parseInt(req.body.sort, 10) || 0;
    const active = req.body.active === '1';
    if (!name) return res.status(400).json({ error: '费用类型名称不能为空' });
    const old = (await pool.query(`SELECT name, sort, active FROM fee_types WHERE id=$1`, [id])).rows[0];
    if (!old) return res.status(404).json({ error: '费用类型不存在' });
    await pool.query(`UPDATE fee_types SET name=$1, sort=$2, active=$3 WHERE id=$4`, [name, sort, active, id]);
    if (old.name !== name) {
      await pool.query(`UPDATE case_fees SET fee_type = $1 WHERE fee_type = $2`, [name, old.name]);
    }
    await audit(req, '编辑费用类型', { entity_type: 'fee_type', entity_id: id, detail: '费用类型「' + old.name + '」→「' + name + '」', before: { name: old.name, sort: old.sort, active: old.active }, after: { name, sort, active } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/fee-types/:id/delete', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const cnt = (await pool.query(`SELECT COUNT(*)::int AS n FROM case_fees WHERE fee_type = (SELECT name FROM fee_types WHERE id = $1)`, [id])).rows[0].n;
    if (cnt > 0) return res.status(400).json({ error: `已有 ${cnt} 条费用记录使用该类型，无法删除。可将类型设为停用。` });
    const old = (await pool.query(`SELECT name FROM fee_types WHERE id = $1`, [id])).rows[0];
    if (!old) return res.status(404).json({ error: '费用类型不存在' });
    await pool.query(`DELETE FROM fee_types WHERE id = $1`, [id]);
    await audit(req, '删除费用类型', { entity_type: 'fee_type', entity_id: id, detail: '费用类型「' + old.name + '」' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 动态字段 ---------- */
router.post('/fields/create', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const typeIdRaw = req.body.case_type_id;
    const typeId = typeIdRaw === '' || typeIdRaw === undefined || typeIdRaw === null ? null : parseInt(typeIdRaw, 10);
    const label = (req.body.label || '').trim();
    const fieldType = req.body.field_type || 'text';
    const required = req.body.required === '1';
    const placeholder = (req.body.placeholder || '').trim();
    const optionsRaw = (req.body.options || '').trim();
    if (!label) return res.status(400).json({ error: '字段名称必填' });
    if (!['text', 'textarea', 'number', 'date', 'select', 'phone'].includes(fieldType)) {
      return res.status(400).json({ error: '字段类型不正确' });
    }
    if (fieldType === 'select' && !optionsRaw) return res.status(400).json({ error: '下拉选项不能为空，用逗号分隔' });
    const options = fieldType === 'select' ? JSON.stringify(optionsRaw.split(/[,，]/).map((o) => ({ label: o.trim() })).filter((o) => o.label)) : null;
    const sort = parseInt(req.body.sort, 10) || 999;
    const ins = await pool.query(
      `INSERT INTO case_fields (case_type_id, label, field_type, options, required, placeholder, sort)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [typeId, label, fieldType, options, required, placeholder || null, sort]
    );
    const typeLabel = typeId ? (await pool.query(`SELECT name FROM case_types WHERE id=$1`, [typeId])).rows[0]?.name : '（通用）';
    await audit(req, '新增动态字段', { entity_type: 'field', entity_id: ins.rows[0].id, detail: '字段「' + label + '」（类型 ' + fieldType + '，' + typeLabel + '）', after: { label, field_type: fieldType, case_type_id: typeId, required } });
    res.json({ ok: true, id: ins.rows[0].id });
  } catch (e) { next(e); }
});

router.post('/fields/:id/update', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const label = (req.body.label || '').trim();
    const required = req.body.required === '1';
    const placeholder = (req.body.placeholder || '').trim();
    const sort = parseInt(req.body.sort, 10) || 999;
    const optionsRaw = (req.body.options || '').trim();
    if (!label) return res.status(400).json({ error: '字段名称不能为空' });
    const old = (await pool.query(`SELECT label, required, options FROM case_fields WHERE id=$1`, [id])).rows[0];
    if (!old) return res.status(404).json({ error: '字段不存在' });
    const options = optionsRaw ? JSON.stringify(optionsRaw.split(/[,，]/).map((o) => ({ label: o.trim() })).filter((o) => o.label)) : old.options;
    await pool.query(`UPDATE case_fields SET label=$1, required=$2, placeholder=$3, sort=$4, options=$5 WHERE id=$6`, [label, required, placeholder || null, sort, options, id]);
    await audit(req, '编辑动态字段', { entity_type: 'field', entity_id: id, detail: '字段「' + old.label + '」→「' + label + '」', before: { label: old.label, required: old.required }, after: { label, required } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/fields/:id/toggle', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const active = req.body.active === '1';
    const old = (await pool.query(`SELECT label, active FROM case_fields WHERE id=$1`, [id])).rows[0];
    if (!old) return res.status(404).json({ error: '字段不存在' });
    await pool.query(`UPDATE case_fields SET active=$1 WHERE id=$2`, [active, id]);
    await audit(req, '切换字段启用', { entity_type: 'field', entity_id: id, detail: '字段「' + old.label + '」' + (active ? '启用' : '停用'), before: { active: old.active }, after: { active } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/fields/:id/delete', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const old = (await pool.query(`SELECT label FROM case_fields WHERE id=$1`, [id])).rows[0];
    await pool.query(`DELETE FROM case_field_values WHERE field_id = $1`, [id]);
    await pool.query(`DELETE FROM case_fields WHERE id = $1`, [id]);
    if (old) await audit(req, '删除动态字段', { entity_type: 'field', entity_id: id, detail: '字段「' + old.label + '」' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/fields/reorder', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const typeIdRaw = req.body.type_id;
    const typeId = typeIdRaw === '' || typeIdRaw === undefined || typeIdRaw === null ? null : parseInt(typeIdRaw, 10);
    const order = Array.isArray(req.body.order) ? req.body.order.map((x) => parseInt(x, 10)).filter((x) => Number.isInteger(x)) : [];
    if (order.length === 0) return res.status(400).json({ error: '缺少字段顺序' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < order.length; i++) {
        if (typeId == null) {
          await client.query(`UPDATE case_fields SET sort=$1 WHERE id=$2 AND case_type_id IS NULL`, [i + 1, order[i]]);
        } else {
          await client.query(`UPDATE case_fields SET sort=$1 WHERE id=$2 AND case_type_id=$3`, [i + 1, order[i], typeId]);
        }
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    await audit(req, '排序动态字段', { entity_type: 'case_type', entity_id: typeId || 0, detail: '调整' + (typeId ? '类型字段' : '通用字段') + '显示顺序' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 状态管理 ---------- */
const CATEGORY_LABELS = {
  signed: '已签约', processing: '理赔中', litigation: '诉讼中', closed: '已结案',
};
router.post('/statuses/create', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const name = (req.body.name || '').trim();
    const category = req.body.category || 'processing';
    const color = (req.body.color || '#0d6efd').trim();
    if (!name) return res.status(400).json({ error: '状态名称必填' });
    if (!CATEGORY_LABELS[category]) return res.status(400).json({ error: '状态分类不正确' });
    let sort = parseInt(req.body.sort, 10);
    if (sort === undefined || sort === null || isNaN(sort)) sort = 0;
    if (sort <= 0) {
      const pref = { signed: 100, processing: 200, litigation: 300, closed: 400 };
      const lo = pref[category] || 200;
      const mx = (await pool.query(
        `SELECT COALESCE(MAX(sort), $1) AS mx FROM statuses WHERE category = $2`,
        [lo, category]
      )).rows[0].mx;
      sort = Math.max(mx + 1, lo + 1);
      const dup = (await pool.query(`SELECT id FROM statuses WHERE sort = $1`, [sort])).rows[0];
      if (dup) return res.status(400).json({ error: '排序序号 ' + sort + ' 已被其他状态使用，请使用其他序号' });
    } else {
      const dup = (await pool.query(`SELECT id FROM statuses WHERE sort = $1`, [sort])).rows[0];
      if (dup) return res.status(400).json({ error: '排序序号 ' + sort + ' 已被其他状态使用，请使用其他序号' });
    }
    const ins = await pool.query(`INSERT INTO statuses (name, category, color, sort) VALUES ($1,$2,$3,$4) RETURNING id`, [name, category, color, sort]);
    await audit(req, '新增状态', { entity_type: 'status', entity_id: ins.rows[0].id, detail: '状态「' + name + '」（' + (CATEGORY_LABELS[category] || category) + '）', after: { name, category, color } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/statuses/:id/update', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const name = (req.body.name || '').trim();
    const category = req.body.category || 'processing';
    const color = (req.body.color || '#0d6efd').trim();
    const sort = parseInt(req.body.sort, 10) || 0;
    const active = req.body.active === '1';
    if (!name) return res.status(400).json({ error: '状态名称必填' });
    const old = (await pool.query(`SELECT name, category, active FROM statuses WHERE id=$1`, [id])).rows[0];
    if (!old) return res.status(404).json({ error: '状态不存在' });
    if (sort > 0) {
      const dup = (await pool.query(`SELECT id, name FROM statuses WHERE sort = $1 AND id <> $2`, [sort, id])).rows[0];
      if (dup) return res.status(400).json({ error: '排序序号 ' + sort + ' 已被状态「' + dup.name + '」使用，请使用其他序号' });
    }
    await pool.query(`UPDATE statuses SET name=$1, category=$2, color=$3, sort=$4, active=$5 WHERE id=$6`, [name, category, color, sort, active, id]);
    await audit(req, '编辑状态', { entity_type: 'status', entity_id: id, detail: '状态「' + old.name + '」→「' + name + '」', before: { name: old.name, category: old.category, active: old.active }, after: { name, category, active } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/statuses/:id/delete', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const cnt = (await pool.query(`SELECT COUNT(*)::int AS n FROM cases WHERE status_id = $1 AND deleted_at IS NULL`, [id])).rows[0].n;
    if (cnt > 0) return res.status(400).json({ error: `还有 ${cnt} 起案件处于该状态，无法删除。可将状态设为停用。` });
    const old = (await pool.query(`SELECT name FROM statuses WHERE id = $1`, [id])).rows[0];
    await pool.query(`DELETE FROM case_history WHERE status_id = $1`, [id]);
    await pool.query(`DELETE FROM statuses WHERE id = $1`, [id]);
    if (old) await audit(req, '删除状态', { entity_type: 'status', entity_id: id, detail: '状态「' + old.name + '」' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/statuses/reorder', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const order = Array.isArray(req.body.order) ? req.body.order.map((x) => parseInt(x, 10)).filter((x) => Number.isInteger(x)) : [];
    if (order.length === 0) return res.status(400).json({ error: '缺少状态顺序' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`SELECT id, category FROM statuses`);
      const catMap = {};
      rows.forEach((r) => { catMap[r.id] = r.category; });
      const pref = { signed: 100, processing: 200, litigation: 300, closed: 400 };
      const doneCats = new Set();
      for (const id of order) {
        const cat = catMap[id] || 'processing';
        if (doneCats.has(cat)) continue;
        doneCats.add(cat);
        const p = pref[cat] || 200;
        let j = 1;
        for (const sid of order) {
          if ((catMap[sid] || 'processing') !== cat) continue;
          await client.query(`UPDATE statuses SET sort=$1 WHERE id=$2`, [p + j, sid]);
          j++;
        }
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    await audit(req, '排序状态', { entity_type: 'status', entity_id: null, detail: '调整状态先后顺序' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 应用设置（公司品牌/主题） ---------- */
router.get('/settings', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const rows = (await pool.query(`SELECT key, value, description FROM app_settings ORDER BY id`)).rows;
    const obj = {};
    for (const r of rows) obj[r.key] = r.value;
    res.json({ ok: true, settings: obj });
  } catch (e) { next(e); }
});

router.post('/settings', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const allowed = ['company_name', 'theme_mode', 'theme_primary', 'theme_sidebar', 'bg_gradient', 'app_url', 'reminder_advance_days', 'audit_retention_days', 'wecom_corpid', 'wecom_agentid', 'wecom_secret', 'wecom_enabled', 'wecom_push_events', 'wecom_webhook', 'library_categories', 'ops_name', 'ops_phone'];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const k of allowed) {
        if (req.body[k] !== undefined) {
          const val = String(req.body[k]).trim();
          await client.query(
            `INSERT INTO app_settings (key, value) VALUES ($1,$2)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [k, val]
          );
        }
      }
      await client.query('COMMIT');
      const changed = Object.keys(req.body).filter((k) => allowed.includes(k));
      await audit(req, '更新应用设置', { entity_type: 'system', entity_id: 'settings', detail: '修改项：' + (changed.length ? changed.join('、') : '（无）') });
      res.json({ ok: true });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (e) { next(e); }
});

/* ---------- 存储路径设置 ---------- */
router.get('/settings/paths', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const { getUploadDir, getBackupDir, DEFAULT_UPLOAD_DIR, DEFAULT_BACKUP_DIR } = require('../src/paths');
    res.json({ ok: true, uploadDir: getUploadDir(), backupDir: getBackupDir(), defaultUploadDir: DEFAULT_UPLOAD_DIR, defaultBackupDir: DEFAULT_BACKUP_DIR });
  } catch (e) { next(e); }
});

router.post('/settings/paths', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const { savePaths } = require('../src/paths');
    const fs = require('fs');
    const uploadDir = String(req.body.uploadDir || '').trim();
    const backupDir = String(req.body.backupDir || '').trim();
    if (uploadDir && !fs.existsSync(uploadDir)) {
      try { fs.mkdirSync(uploadDir, { recursive: true }); } catch (e) {
        return res.status(400).json({ error: '附件路径无法创建: ' + e.message });
      }
    }
    if (backupDir && !fs.existsSync(backupDir)) {
      try { fs.mkdirSync(backupDir, { recursive: true }); } catch (e) {
        return res.status(400).json({ error: '备份路径无法创建: ' + e.message });
      }
    }
    await savePaths(uploadDir || null, backupDir || null);
    await audit(req, '更新存储路径', { entity_type: 'system', entity_id: 'paths', detail: '附件=' + (uploadDir||'默认') + ' 备份=' + (backupDir||'默认') });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* Logo 上传 */
router.post('/settings/logo', requirePermission('system.settings'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: '未选择文件' });
    const ext = path.extname(req.file.originalname).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
      fs.unlinkSync(path.join(getUploadDir(), req.file.filename));
      return res.status(400).json({ error: '仅支持 png/jpg/webp' });
    }
    const logoDir = path.join(getUploadDir(), 'logo');
    if (!fs.existsSync(logoDir)) fs.mkdirSync(logoDir, { recursive: true });
    const stored = 'logo' + ext;
    const dest = path.join(logoDir, stored);
    fs.renameSync(path.join(getUploadDir(), req.file.filename), dest);
    await pool.query(
      `INSERT INTO app_settings (key, value) VALUES ('company_logo', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [stored]
    );
    await audit(req, '更换Logo', { entity_type: 'system', entity_id: 'logo', detail: '新文件 ' + stored });
    res.json({ ok: true, logo: stored });
  } catch (e) { next(e); }
});

/* ---------- 企业微信测试推送 ---------- */
router.post('/wecom/test', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const { sendWebhook, sendText, getAccessToken } = require('../src/wecom');
    const s = (await pool.query(`SELECT key, value FROM app_settings WHERE key LIKE 'wecom_%'`)).rows.reduce((o, r) => { o[r.key] = r.value; return o; }, {});
    const webhook = req.body.webhook_url || s.wecom_webhook;
    if (webhook) {
      const result = await sendWebhook(webhook, '✅ 企业微信推送测试成功！\n系统：案件管理系统\n时间：' + fmtDateTime(new Date()));
      if (!result.ok) return res.status(400).json({ error: result.error || '发送失败' });
      await audit(req, '企业微信推送测试', { entity_type: 'system', entity_id: 'wecom', detail: 'Webhook 推送测试' });
      return res.json({ ok: true });
    }
    const wid = (req.body.wecom_userid || '').trim();
    if (wid) {
      const token = await getAccessToken();
      if (!token) return res.status(400).json({ error: '未配置企业微信 CorpID/Secret 或 token 获取失败' });
      const result = await sendText(wid, '✅ 企业微信推送测试成功！\n系统：案件管理系统\n时间：' + fmtDateTime(new Date()));
      if (!result.ok) return res.status(400).json({ error: result.error || '发送失败' });
      await audit(req, '企业微信推送测试', { entity_type: 'system', entity_id: 'wecom', detail: '推送给 ' + wid });
      return res.json({ ok: true });
    }
    return res.status(400).json({ error: '请先配置 Webhook 地址或填写企业微信 UserID' });
  } catch (e) { next(e); }
});

/* ---------- 站内通知（红点） ---------- */
router.get('/notifications', requireLogin, async (req, res, next) => {
  try {
    const me = req.session.user.id;
    const [unread, recent] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE user_id=$1 AND is_read=FALSE`, [me]),
      pool.query(`SELECT id, event_key, title, content, link, is_read, to_char(created_at, 'MM-DD HH24:MI') AS created_at FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 30`, [me]),
    ]);
    res.json({ ok: true, unread: unread.rows[0].n, recent: recent.rows });
  } catch (e) { next(e); }
});

router.post('/notifications/read', requireLogin, async (req, res, next) => {
  try {
    await pool.query(`UPDATE notifications SET is_read=TRUE WHERE user_id=$1`, [req.session.user.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/notifications/:id/read', requireLogin, async (req, res, next) => {
  try {
    await pool.query(`UPDATE notifications SET is_read=TRUE WHERE id=$1 AND user_id=$2`, [parseInt(req.params.id, 10), req.session.user.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 推送投递日志（管理员） ---------- */
router.get('/notify-logs', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
    const { rows } = await pool.query(
      `SELECT l.id, l.event_key, l.channel, l.status, l.error, l.retries, to_char(l.created_at, 'MM-DD HH24:MI:SS') AS created_at,
              u.display_name AS target_name
       FROM notify_logs l LEFT JOIN users u ON u.id = l.target_user_id
       ORDER BY l.created_at DESC LIMIT $1`, [limit]);
    res.json({ ok: true, rows });
  } catch (e) { next(e); }
});

router.post('/notify-logs/clear', requirePermission('system.settings'), async (req, res, next) => {
  try {
    const del = await pool.query(`DELETE FROM notify_logs WHERE created_at < now() - interval '30 days'`);
    res.json({ ok: true, removed: del.rowCount });
  } catch (e) { next(e); }
});

/* ---------- 备份与恢复（仅超级管理员） ---------- */
const {
  runBackup, restoreBackup, listBackups, deleteBackup, pruneOldBackups,
  readBackupSettings, saveBackupSettings
} = require('../src/backup');
const { getBackupDir } = require('../src/paths');

router.get('/backup/list', requirePermission('system.backup'), async (req, res, next) => {
  try {
    res.json({ ok: true, files: listBackups(), dir: getBackupDir() });
  } catch (e) { next(e); }
});

router.get('/backup/download/:file', requirePermission('system.backup'), async (req, res, next) => {
  try {
    const name = path.basename(String(req.params.file || ''));
    if (!/^backup-\d{8}-\d{6}\.json$/.test(name)) return res.status(400).json({ error: '非法的备份文件名' });
    const full = path.join(getBackupDir(), name);
    if (!fs.existsSync(full)) return res.status(404).json({ error: '备份文件不存在' });
    res.download(full, name);
  } catch (e) { next(e); }
});

router.post('/backup/create', requirePermission('system.backup'), async (req, res, next) => {
  try {
    const r = await runBackup();
    await audit(req, '创建备份', { entity_type: 'backup', entity_id: r.file, detail: '备份文件 ' + r.file + '（' + r.size + ' 字节）' });
    res.json({ ok: true, file: r.file, size: r.size });
  } catch (e) { next(e); }
});

router.post('/backup/restore', requirePermission('system.backup'), async (req, res, next) => {
  try {
    const file = String(req.body.file || '').trim();
    if (!file) return res.status(400).json({ error: '未指定备份文件' });
    await restoreBackup(file);
    await audit(req, '恢复备份', { entity_type: 'backup', entity_id: file, detail: '从备份文件 ' + file + ' 恢复' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/backup/delete', requirePermission('system.backup'), async (req, res, next) => {
  try {
    const file = String(req.body.file || '').trim();
    if (!file) return res.status(400).json({ error: '未指定备份文件' });
    deleteBackup(file);
    await audit(req, '删除备份', { entity_type: 'backup', entity_id: file, detail: '备份文件 ' + file });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.get('/backup/settings', requirePermission('system.backup'), async (req, res, next) => {
  try {
    res.json({ ok: true, settings: await readBackupSettings() });
  } catch (e) { next(e); }
});

router.post('/backup/settings', requirePermission('system.backup'), async (req, res, next) => {
  try {
    const s = await saveBackupSettings(req.body);
    await audit(req, '更新备份设置', { entity_type: 'backup', entity_id: 'settings', detail: '备份策略配置变更' });
    res.json({ ok: true, settings: s });
  } catch (e) { next(e); }
});

/* ---------- 操作日志清理（仅超级管理员） ---------- */
router.post('/audit/cleanup', requirePermission('system.audit'), async (req, res, next) => {
  try {
    const { pruneAuditLogs } = require('../src/audit');
    const days = Math.min(3650, Math.max(1, parseInt(req.body.days, 10) || 30));
    const removed = await pruneAuditLogs(days);
    await audit(req, '清理操作日志', { entity_type: 'system', entity_id: 'audit_logs', detail: '清理 ' + days + ' 天前的操作日志 ' + removed + ' 条' });
    res.json({ ok: true, removed });
  } catch (e) { next(e); }
});

/* ---------- 案件当事人 ---------- */
router.get('/cases/:id/parties', async (req, res, next) => {
  try {
    const c = await getCaseForPermission(req);
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权访问' });
    const { rows } = await pool.query(
      `SELECT * FROM case_parties WHERE case_id = $1 ORDER BY sort, id`, [c.id]
    );
    res.json({ ok: true, parties: rows });
  } catch (e) { next(e); }
});

router.post('/cases/:id/parties', requirePermission('parties.manage'), async (req, res, next) => {
  try {
    const c = await getCaseForPermission(req);
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权操作' });
    const { name, role, gender, age, id_card, phone, address, contact_person, contact_phone, injury_info, hospital_dept, remark, sort } = req.body;
    if (!name || !role) return res.status(400).json({ error: '姓名和角色必填' });
    const ins = await pool.query(
      `INSERT INTO case_parties (case_id, name, role, gender, age, id_card, phone, address, contact_person, contact_phone, injury_info, hospital_dept, remark, sort)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
      [c.id, name, role, gender || null, age ? parseInt(age) : null, id_card || null, phone || null, address || null, contact_person || null, contact_phone || null, injury_info || null, hospital_dept || null, remark || null, parseInt(sort) || 0]
    );
    await addHistory(pool, c.id, 'edit', req.session.user.id, { note: `新增当事人：${name} (${role})` });
    await audit(req, '新增当事人', { entity_type: 'party', entity_id: ins.rows[0].id, detail: '案号 ' + c.case_no + '「' + c.title + '」新增当事人 ' + name + '（' + role + '）', after: { name, role, gender: gender || null, id_card: id_card || null, phone: phone || null } });
    res.json({ ok: true, party: ins.rows[0] });
  } catch (e) { next(e); }
});

router.post('/cases/:id/parties/:pid', requirePermission('parties.manage'), async (req, res, next) => {
  try {
    const c = await getCaseForPermission(req);
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权操作' });
    const pid = parseInt(req.params.pid, 10);
    const { name, role, gender, age, id_card, phone, address, contact_person, contact_phone, injury_info, hospital_dept, remark, sort } = req.body;
    if (!name || !role) return res.status(400).json({ error: '姓名和角色必填' });
    const old = (await pool.query(`SELECT name, role, gender, id_card, phone FROM case_parties WHERE id=$1 AND case_id=$2`, [pid, c.id])).rows[0];
    await pool.query(
      `UPDATE case_parties SET name=$1, role=$2, gender=$3, age=$4, id_card=$5, phone=$6, address=$7, contact_person=$8, contact_phone=$9, injury_info=$10, hospital_dept=$11, remark=$12, sort=$13
       WHERE id=$14 AND case_id=$15`,
      [name, role, gender || null, age ? parseInt(age) : null, id_card || null, phone || null, address || null, contact_person || null, contact_phone || null, injury_info || null, hospital_dept || null, remark || null, parseInt(sort) || 0, pid, c.id]
    );
    await addHistory(pool, c.id, 'edit', req.session.user.id, { note: `编辑当事人：${name} (${role})` });
    await audit(req, '编辑当事人', { entity_type: 'party', entity_id: pid, detail: '案号 ' + c.case_no + '「' + c.title + '」编辑当事人 ' + name + '（' + role + '）', before: { name: old && old.name, role: old && old.role }, after: { name, role } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.post('/cases/:id/parties/:pid/delete', requirePermission('parties.manage'), async (req, res, next) => {
  try {
    const c = await getCaseForPermission(req);
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权操作' });
    const pid = parseInt(req.params.pid, 10);
    const old = (await pool.query(`SELECT name, role FROM case_parties WHERE id=$1 AND case_id=$2`, [pid, c.id])).rows[0];
    await pool.query(`DELETE FROM case_parties WHERE id=$1 AND case_id=$2`, [pid, c.id]);
    if (old) await addHistory(pool, c.id, 'edit', req.session.user.id, { note: `删除当事人：${old.name} (${old.role})` });
    if (old) await audit(req, '删除当事人', { entity_type: 'party', entity_id: pid, detail: '案号 ' + c.case_no + '「' + c.title + '」删除当事人 ' + old.name + '（' + old.role + '）' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- 导出：CSV（仅管理员） ---------- */
router.get('/cases/export/csv', requirePermission('cases.import_export'), async (req, res, next) => {
  try {
    const user = req.session.user;
    const canViewAll = hasPermission(user, 'cases.view_all');
    const kw = (req.query.kw || '').trim();
    const typeId = parseInt(req.query.type, 10) || null;
    const statusId = parseInt(req.query.status, 10) || null;
    const assigneeId = parseInt(req.query.assignee, 10) || null;
    const cat = (req.query.cat || '').trim();

    const where = ['c.deleted_at IS NULL'];
    const params = [];
    if (kw) { params.push(`%${kw}%`); where.push(kwCond(params)); }
    if (typeId) { params.push(typeId); where.push(`c.case_type_id = ${params.length}`); }
    if (statusId) { params.push(statusId); where.push(`c.status_id = ${params.length}`); }
    const catSql = {
      signed: `s2.category = 'signed'`,
      processing: `s2.category = 'processing'`,
      litigation: `s2.category = 'litigation'`,
      closed: `s2.category = 'closed'`
    };
    if (catSql[cat]) where.push(`EXISTS (SELECT 1 FROM statuses s2 WHERE s2.id = c.status_id AND ${catSql[cat]})`);
    if (assigneeId && canViewAll) { params.push(assigneeId); where.push(`(c.assignee_id = ${params.length} OR c.sign_staff_id = ${params.length})`); }
    if (!canViewAll) { params.push(user.id); where.push(`(c.assignee_id = ${params.length} OR c.sign_staff_id = ${params.length})`); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const { rows: cases } = await pool.query(
      `SELECT c.case_no, c.title, c.client_name, c.created_at, c.updated_at,
              t.name AS type_name, s.name AS status_name, u.display_name AS assignee_name,
              (SELECT string_agg(p.name || '（' || COALESCE(p.role,'') || '）', '、 ') FROM case_parties p WHERE p.case_id = c.id) AS parties_str,
              c.target_amount, c.received_amount,
              (SELECT COUNT(*)::int FROM case_fees f WHERE f.case_id = c.id) AS fee_cnt
       FROM cases c
       LEFT JOIN case_types t ON t.id = c.case_type_id
       LEFT JOIN statuses s ON s.id = c.status_id
       LEFT JOIN users u ON u.id = c.assignee_id
       ${whereSql}
       ORDER BY c.updated_at DESC`,
      params
    );

    const headers = ['案号', '案件名称', '客户/当事人', '当事人', '类型', '状态', '负责人', '目标金额', '已收金额', '费用笔数', '创建时间', '最近更新'];
    const rows = cases.map(c => [
      c.case_no, c.title, c.client_name || '', c.parties_str || '', c.type_name || '', c.status_name || '',
      c.assignee_name || '', c.target_amount != null ? Number(c.target_amount) : '', c.received_amount != null ? Number(c.received_amount) : '',
      c.fee_cnt || 0, fmtDateTime(c.created_at),
      fmtDateTime(c.updated_at)
    ]);

    const csv = [headers.join(',')].concat(rows.map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(','))).join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent('案件列表_' + new Date().toISOString().slice(0,10) + '.csv')}`);
    res.send('\uFEFF' + csv); // BOM for Excel
  } catch (e) { next(e); }
});

/* ---------- 导出：Excel (XLSX)（仅管理员） ---------- */
router.get('/cases/export/xlsx', requirePermission('cases.import_export'), async (req, res, next) => {
  try {
    const ExcelJS = require('exceljs');
    const user = req.session.user;
    const canViewAll = hasPermission(user, 'cases.view_all');
    const kw = (req.query.kw || '').trim();
    const typeId = parseInt(req.query.type, 10) || null;
    const statusId = parseInt(req.query.status, 10) || null;
    const assigneeId = parseInt(req.query.assignee, 10) || null;
    const cat = (req.query.cat || '').trim();

    const where = ['c.deleted_at IS NULL'];
    const params = [];
    if (kw) { params.push(`%${kw}%`); where.push(kwCond(params)); }
    if (typeId) { params.push(typeId); where.push(`c.case_type_id = ${params.length}`); }
    if (statusId) { params.push(statusId); where.push(`c.status_id = ${params.length}`); }
    const catSql = {
      signed: `s2.category = 'signed'`,
      processing: `s2.category = 'processing'`,
      litigation: `s2.category = 'litigation'`,
      closed: `s2.category = 'closed'`
    };
    if (catSql[cat]) where.push(`EXISTS (SELECT 1 FROM statuses s2 WHERE s2.id = c.status_id AND ${catSql[cat]})`);
    if (assigneeId && canViewAll) { params.push(assigneeId); where.push(`(c.assignee_id = ${params.length} OR c.sign_staff_id = ${params.length})`); }
    if (!canViewAll) { params.push(user.id); where.push(`(c.assignee_id = ${params.length} OR c.sign_staff_id = ${params.length})`); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const { rows: cases } = await pool.query(
      `SELECT c.case_no, c.title, c.client_name, c.created_at, c.updated_at,
              t.name AS type_name, s.name AS status_name, u.display_name AS assignee_name,
              (SELECT string_agg(p.name || '（' || COALESCE(p.role,'') || '）', '、 ') FROM case_parties p WHERE p.case_id = c.id) AS parties_str,
              c.target_amount, c.received_amount,
              (SELECT COUNT(*)::int FROM case_fees f WHERE f.case_id = c.id) AS fee_cnt
       FROM cases c
       LEFT JOIN case_types t ON t.id = c.case_type_id
       LEFT JOIN statuses s ON s.id = c.status_id
       LEFT JOIN users u ON u.id = c.assignee_id
       ${whereSql}
       ORDER BY c.updated_at DESC`,
      params
    );

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('案件列表');
    ws.columns = [
      { header: '案号', key: 'case_no', width: 20 },
      { header: '案件名称', key: 'title', width: 30 },
      { header: '客户/当事人', key: 'client_name', width: 20 },
      { header: '当事人', key: 'parties', width: 40 },
      { header: '类型', key: 'type_name', width: 12 },
      { header: '状态', key: 'status_name', width: 12 },
      { header: '负责人', key: 'assignee_name', width: 15 },
      { header: '目标金额', key: 'target_amount', width: 12 },
      { header: '已收金额', key: 'received_amount', width: 12 },
      { header: '费用笔数', key: 'fee_cnt', width: 10 },
      { header: '创建时间', key: 'created_at', width: 22 },
      { header: '最近更新', key: 'updated_at', width: 22 },
    ];
    ws.getRow(1).font = { bold: true };
    for (const c of cases) {
      ws.addRow({
        case_no: c.case_no,
        title: c.title,
        client_name: c.client_name || '',
        parties: c.parties_str || '',
        type_name: c.type_name || '',
        status_name: c.status_name || '',
        assignee_name: c.assignee_name || '',
        target_amount: c.target_amount != null ? Number(c.target_amount) : '',
        received_amount: c.received_amount != null ? Number(c.received_amount) : '',
        fee_cnt: c.fee_cnt || 0,
        created_at: fmtDateTime(c.created_at),
        updated_at: fmtDateTime(c.updated_at),
      });
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent('案件列表_' + new Date().toISOString().slice(0,10) + '.xlsx')}`);
    await wb.xlsx.write(res);
  } catch (e) { next(e); }
});

/* ---------- 导入模板下载（CSV，仅管理员） ---------- */
router.get('/cases/import/template', requirePermission('cases.import_export'), (req, res) => {
  const headers = ['case_type_code', 'title', 'client_name', 'assignee_username', 'status_name'];
  // 示例行
  const sample = ['JT', '张三交通事故理赔案', '张三', 'lisi', '理赔中'];
  const csv = [headers.join(','), sample.join(',')].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent('案件导入模板.csv')}`);
  res.send('\uFEFF' + csv);
});

/* ---------- 导入（CSV，仅管理员） ---------- */
router.post('/cases/import', requirePermission('cases.import_export'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: '未选择文件' });
    const content = req.file.buffer.toString('utf8');
    const lines = content.trim().split(/\r?\n/);
    if (lines.length < 2) return res.status(400).json({ error: '文件内容为空' });
    const headers = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, ''));
    const expected = ['case_type_code', 'title', 'client_name', 'assignee_username', 'status_name'];
    if (!expected.every((h, i) => headers[i]?.toLowerCase() === h)) {
      return res.status(400).json({ error: 'CSV 表头不匹配，请使用模板文件' });
    }

    const user = req.session.user;
    const results = { success: 0, failed: 0, errors: [] };

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',').map(c => c.trim().replace(/^"|"$/g, ''));
      if (cols.length < 5) { results.failed++; results.errors.push(`第 ${i+1} 行：列数不足`); continue; }
      const [caseTypeCode, title, clientName, assigneeUsername, statusName] = cols;
      if (!title) { results.failed++; results.errors.push(`第 ${i+1} 行：案件名称必填`); continue; }

      // 查类型
      const typeRow = (await pool.query(`SELECT id FROM case_types WHERE code = $1 AND active = TRUE`, [caseTypeCode.toUpperCase()])).rows[0];
      if (!typeRow) { results.failed++; results.errors.push(`第 ${i+1} 行：案件类型代码 "${caseTypeCode}" 不存在或已停用`); continue; }

      // 查负责人（可选）
      let assigneeId = null;
      if (assigneeUsername) {
        const urow = (await pool.query(`SELECT id FROM users WHERE username = $1 AND active = TRUE`, [assigneeUsername])).rows[0];
        if (!urow) { results.failed++; results.errors.push(`第 ${i+1} 行：负责人 "${assigneeUsername}" 不存在`); continue; }
        if (!hasPermission(user, 'cases.assign') && urow.id !== user.id) { results.failed++; results.errors.push(`第 ${i+1} 行：无权指定该负责人`); continue; }
        assigneeId = urow.id;
      } else if (!hasPermission(user, 'cases.assign')) {
        assigneeId = user.id;
      }

      // 查状态
      const srow = (await pool.query(`SELECT id FROM statuses WHERE name = $1 AND active = TRUE`, [statusName])).rows[0];
      if (!srow) { results.failed++; results.errors.push(`第 ${i+1} 行：状态 "${statusName}" 不存在或已停用`); continue; }

      // 必填字段校验
      const fields = (await pool.query(`SELECT id FROM case_fields WHERE case_type_id = $1 AND required = TRUE AND active = TRUE`, [typeRow.id])).rows;
      // 这里简化：仅校验有必填字段存在，实际导入需更复杂的字段映射，暂跳过
      if (fields.length > 0) {
        results.failed++; results.errors.push(`第 ${i+1} 行：该类型有必填动态字段，请在系统中手动完善`);
        continue;
      }

      // 生成案号并插入
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const year = new Date().getFullYear();
        const prefix = `${typeRow.code}-${year}-`;
        const { rows: cntRows } = await client.query(`SELECT COUNT(*)::int AS cnt FROM cases WHERE case_type_id = $1 AND case_no LIKE $2`, [typeRow.id, `${prefix}%`]);
        const caseNo = `${prefix}${String(cntRows[0].cnt + 1).padStart(4, '0')}`;
        const ins = await client.query(
          `INSERT INTO cases (case_no, case_type_id, title, client_name, assignee_id, status_id, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [caseNo, typeRow.id, title, clientName || null, assigneeId, srow.id, user.id]
        );
        await addHistory(client, ins.rows[0].id, 'created', user.id, { note: 'CSV 导入创建' });
        await client.query('COMMIT');
        await audit(req, '导入创建案件', { entity_type: 'case', entity_id: ins.rows[0].id, detail: 'CSV 导入创建案号 ' + caseNo + '「' + title + '」' });
        results.success++;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally { client.release(); }
    }

    fs.unlinkSync(req.file.path);
    res.json({ ok: true, ...results });
  } catch (e) { next(e); }
});

/* ---------- 合同模板 ---------- */
router.get('/contract-templates', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT ct.*, t.name AS type_name FROM contract_templates ct
       LEFT JOIN case_types t ON t.id = ct.case_type_id
       WHERE ct.active = TRUE ORDER BY ct.id`
    );
    res.json({ ok: true, templates: rows });
  } catch (e) { next(e); }
});

router.post('/contract-templates', requirePermission('contracts.manage'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: '请上传合同文件（PDF 或 Word）' });
    const ext = path.extname(req.file.originalname).toLowerCase();
    if (!['.pdf', '.doc', '.docx'].includes(ext)) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: '仅支持 PDF 或 Word（.doc/.docx）格式' });
    }
    const { name, case_type_id, sign_positions, text_fields } = req.body;
    if (!name) return res.status(400).json({ error: '模板名称必填' });
    const contractsDir = path.join(getUploadDir(), 'contracts');
    if (!fs.existsSync(contractsDir)) fs.mkdirSync(contractsDir, { recursive: true });
    const base = `tpl_${Date.now()}_${req.file.filename.replace(/\.(docx?|pdf)$/i, '')}`;
    let pdfName = null;
    if (ext === '.pdf') {
      pdfName = `${base}.pdf`;
      fs.renameSync(req.file.path, path.join(contractsDir, pdfName));
    } else {
      const wordPath = path.join(contractsDir, `${base}${ext}`);
      fs.renameSync(req.file.path, wordPath);
      pdfName = `${base}.pdf`;
      try {
        await convertOfficeToPdf(wordPath, path.join(contractsDir, pdfName));
        fs.unlinkSync(wordPath);
      } catch (e) {
        fs.unlinkSync(wordPath);
        return res.status(500).json({ error: `Word 转 PDF 失败：${e.message}` });
      }
    }
    const ins = await pool.query(
      `INSERT INTO contract_templates (name, case_type_id, pdf_path, sign_positions, text_fields) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [name, case_type_id || null, `contracts/${pdfName}`, sign_positions || '[]', text_fields || '[]']
    );
    await audit(req, '新增合同模板', { entity_type: 'template', entity_id: ins.rows[0].id, detail: '模板「' + name + '」' });
    res.json({ ok: true, template: ins.rows[0] });
  } catch (e) { next(e); }
});

router.post('/contract-templates/:id/delete', requirePermission('contracts.manage'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const tpl = (await pool.query(`SELECT name, pdf_path FROM contract_templates WHERE id = $1`, [id])).rows[0];
    if (tpl?.pdf_path) {
      const fp = path.join(getUploadDir(), tpl.pdf_path);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }
    await pool.query(`UPDATE contract_templates SET active = FALSE WHERE id = $1`, [id]);
    if (tpl) await audit(req, '删除合同模板', { entity_type: 'template', entity_id: id, detail: '模板「' + tpl.name + '」' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// 重命名模板
router.post('/contract-templates/:id/rename', requirePermission('contracts.manage'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: '模板名称必填' });
    const tpl = (await pool.query(`SELECT id, name FROM contract_templates WHERE id = $1 AND active = TRUE`, [id])).rows[0];
    if (!tpl) return res.status(404).json({ error: '模板不存在' });
    await pool.query(`UPDATE contract_templates SET name = $1 WHERE id = $2`, [name, id]);
    await audit(req, '重命名合同模板', { entity_type: 'template', entity_id: id, detail: '模板「' + tpl.name + '」→「' + name + '」', before: { name: tpl.name }, after: { name } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// 可视化编辑器：保存签名位置与文本字段（仅管理员）
router.post('/contract-templates/:id/positions', requirePermission('contracts.manage'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { sign_positions, text_fields } = req.body;
    if (!Array.isArray(sign_positions)) return res.status(400).json({ error: 'sign_positions 必须是数组' });
    if (!Array.isArray(text_fields)) return res.status(400).json({ error: 'text_fields 必须是数组' });
    const tpl = (await pool.query(`SELECT id, name FROM contract_templates WHERE id = $1 AND active = TRUE`, [id])).rows[0];
    if (!tpl) return res.status(404).json({ error: '模板不存在' });
    await pool.query(
      `UPDATE contract_templates SET sign_positions=$1, text_fields=$2 WHERE id=$3`,
      [JSON.stringify(sign_positions), JSON.stringify(text_fields), id]
    );
    await audit(req, '编辑模板位置', { entity_type: 'template', entity_id: id, detail: '模板「' + tpl.name + '」签名位置/文本字段已更新' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// 可视化编辑器：加载模板 PDF（仅管理员）
router.get('/contract-templates/:id/pdf', requirePermission('contracts.manage'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const tpl = (await pool.query(`SELECT pdf_path FROM contract_templates WHERE id = $1 AND active = TRUE`, [id])).rows[0];
    if (!tpl?.pdf_path) return res.status(404).json({ error: '模板不存在' });
    const fp = path.join(getUploadDir(), tpl.pdf_path);
    if (!fs.existsSync(fp)) return res.status(404).json({ error: '模板文件不存在' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline');
    fs.createReadStream(fp).pipe(res);
  } catch (e) { next(e); }
});

/* ---------- 合同签署变量校验 ---------- */
const TEMPLATE_CASE_VARS = { title: '合同标题', case_no: '案号', client_name: '客户姓名', date: '签署日期' };
const TEMPLATE_PARTY_VARS = { name: '姓名', id_card: '身份证号', phone: '电话', address: '家庭地址', gender: '性别', age: '年龄', contact_person: '联系人', contact_phone: '联系电话', injury_info: '伤情描述', hospital_dept: '就诊科室', remark: '备注' };

// 检测模板文本字段中会因数据缺失而留空的变量
function checkContractVars(tpl, c, parties) {
  const warnings = [];
  const textFields = parseJsonArray(tpl.text_fields);
  const varRe = /\{([a-z_]{2,})\}/g;
  for (const tf of textFields) {
    if (!tf || !tf.text) continue;
    const used = new Set();
    let m;
    varRe.lastIndex = 0;
    while ((m = varRe.exec(tf.text))) used.add(m[1]);
    if (!used.size) continue;
    let party = null;
    if (tf.party_role) party = parties.find(p => p.role === tf.party_role) || null;
    if (!party) party = parties[0] || null;
    for (const v of used) {
      if (Object.prototype.hasOwnProperty.call(TEMPLATE_CASE_VARS, v)) {
        if (v === 'client_name' && !(c.client_name || '').trim()) {
          warnings.push({ scope: 'case', key: v, label: TEMPLATE_CASE_VARS[v], party_name: null, party_role: null });
        }
      } else if (Object.prototype.hasOwnProperty.call(TEMPLATE_PARTY_VARS, v)) {
        if (party && !String(party[v] == null ? '' : party[v]).trim()) {
          warnings.push({ scope: 'party', key: v, label: TEMPLATE_PARTY_VARS[v], party_name: party.name, party_role: party.role });
        }
      }
    }
  }
  return warnings;
}

// 发起签署前的变量预检（不写入数据）
router.post('/cases/:id/contracts/validate', requirePermission('contracts.manage'), async (req, res, next) => {
  try {
    const c = await getCaseForPermission(req);
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权操作' });
    const { template_id, party_ids } = req.body;
    if (!template_id) return res.status(400).json({ error: '请选择模板' });
    const tpl = (await pool.query(`SELECT * FROM contract_templates WHERE id = $1 AND active = TRUE`, [template_id])).rows[0];
    if (!tpl) return res.status(404).json({ error: '模板不存在' });
    const parties = (await pool.query(`SELECT * FROM case_parties WHERE case_id = $1 AND id = ANY($2) ORDER BY sort`, [c.id, party_ids || []])).rows;
    res.json({ ok: true, warnings: checkContractVars(tpl, c, parties) });
  } catch (e) { next(e); }
});

/* ---------- 合同管理 ---------- */
// 创建合同：选择模板、指定签署当事人、生成签署链接
router.post('/cases/:id/contracts', requirePermission('contracts.manage'), async (req, res, next) => {
  try {
    const c = await getCaseForPermission(req);
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权操作' });
    const { template_id, title, party_ids } = req.body; // party_ids: 当事人ID数组，顺序对应模板签名位置
    if (!template_id || !title) return res.status(400).json({ error: '模板和标题必填' });

    const tpl = (await pool.query(`SELECT * FROM contract_templates WHERE id = $1 AND active = TRUE`, [template_id])).rows[0];
    if (!tpl) return res.status(404).json({ error: '模板不存在' });

    const parties = (await pool.query(`SELECT * FROM case_parties WHERE case_id = $1 AND id = ANY($2) ORDER BY sort`, [c.id, party_ids || []])).rows;
    if (!parties.length) return res.status(400).json({ error: '至少选择一位签署当事人' });

    // 创建合同记录
    const ins = await pool.query(
      `INSERT INTO contracts (case_id, template_id, title, status, initiator_id) VALUES ($1,$2,$3,'sent',$4) RETURNING *`,
      [c.id, template_id, title, req.session.user.id]
    );
    const contract = ins.rows[0];

    // 为每个签名位置生成签署记录：优先按角色匹配当事人，未匹配的位置用框标签作为签署人
    const signPositions = parseJsonArray(tpl.sign_positions);
    const crypto = require('crypto');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    // 单链接多人签署：整份合同共用一个签署令牌，当事人与代理人在同一链接内依次签字
    const contractToken = crypto.randomBytes(32).toString('hex');
    const insertSig = (partyId, partyName, partyRole) => {
      return pool.query(
        `INSERT INTO contract_signatures (contract_id, party_id, party_name, party_role, sign_token, status, expires_at)
         VALUES ($1,$2,$3,$4,$5,'pending',$6)`,
        [contract.id, partyId, partyName, partyRole, contractToken, expiresAt]
      );
    };
    if (!signPositions.length) {
      // 模板未配置签名位置：按选择的当事人逐个生成
      for (const p of parties) await insertSig(p.id, p.name, p.role || '');
    } else {
      // 按位置顺序分配当事人：先按角色精确匹配，再按剩余顺序补位
      const used = new Set();
      const slotParty = signPositions.map((pos) => {
        const byRole = parties.find(pp => !used.has(pp.id) && pos.party_role && pos.party_role === pp.role);
        if (byRole) { used.add(byRole.id); return byRole; }
        const any = parties.find(pp => !used.has(pp.id));
        if (any) { used.add(any.id); return any; }
        return null;
      });
      for (let i = 0; i < signPositions.length; i++) {
        const pos = signPositions[i] || {};
        const p = slotParty[i];
        if (p) {
          await insertSig(p.id, p.name, p.role || pos.party_role || '');
        } else {
          const name = pos.label || pos.party_role || '待签署';
          await insertSig(null, name, pos.party_role || name);
        }
      }
    }

    // 预填充文本：把模板的文本字段绘制到 PDF 副本上，作为合同工作稿
    const textFields = parseJsonArray(tpl.text_fields);
    if (textFields.length) {
      try {
        const { PDFDocument } = require('pdf-lib');
        const tplPath = path.join(getUploadDir(), tpl.pdf_path);
        if (fs.existsSync(tplPath)) {
          const pdfDoc = await PDFDocument.load(fs.readFileSync(tplPath));
          const cjkFont = await embedCjkFont(pdfDoc);
          if (cjkFont) {
            const ok = stampTextFields(pdfDoc, textFields, {
              title: contract.title,
              case_no: c.case_no,
              client_name: c.client_name,
              parties
            }, cjkFont);
            if (ok) {
              const pdfBytes = await pdfDoc.save();
              const workFile = `work_${contract.id}_${Date.now()}.pdf`;
              const folder = caseFolder(c);
              const workPath = path.join(getUploadDir(), folder, workFile);
              fs.mkdirSync(path.dirname(workPath), { recursive: true });
              fs.writeFileSync(workPath, pdfBytes);
              await pool.query(`UPDATE contracts SET work_pdf_path = $1 WHERE id = $2`, [`${folder}/${workFile}`, contract.id]);
            }
          } else {
            console.warn('[contracts] 未找到中文字体，跳过文本预填充');
          }
        }
      } catch (e) { /* 文本预填充失败不影响合同创建 */ console.error('[contracts] 预填充文本失败:', e.message); }
    }

    await addHistory(pool, c.id, 'edit', req.session.user.id, { note: `发起合同签署：${title}` });
    await audit(req, '发起合同', { entity_type: 'contract', entity_id: contract.id, detail: '案号 ' + c.case_no + '「' + c.title + '」发起签署：' + title });
    res.json({ ok: true, contract, warnings: checkContractVars(tpl, c, parties) });
  } catch (e) { next(e); }
});

// 获取案件的合同列表
router.get('/cases/:id/contracts', async (req, res, next) => {
  try {
    const c = await getCaseForPermission(req);
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权访问' });
    const { rows } = await pool.query(
      `SELECT c.*, ct.name AS template_name,
              (SELECT json_agg(json_build_object('id', cs.id, 'party_name', cs.party_name, 'party_role', cs.party_role, 'status', cs.status, 'signed_at', cs.signed_at, 'sign_token', cs.sign_token))
               FROM contract_signatures cs WHERE cs.contract_id = c.id) AS signatures
       FROM contracts c
       LEFT JOIN contract_templates ct ON ct.id = c.template_id
       WHERE c.case_id = $1 ORDER BY c.created_at DESC`, [c.id]
    );
    res.json({ ok: true, contracts: rows });
  } catch (e) { next(e); }
});

/* ---------- 下载已签署合同 ---------- */
router.get('/contracts/:id/download', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const c = (await pool.query(`SELECT * FROM contracts WHERE id = $1`, [id])).rows[0];
    if (!c) return res.status(404).json({ error: '合同不存在' });
    // 权限检查
    const caseRow = await getCaseForPermission({ params: { id: c.case_id } });
    if (!caseRow || !canViewCase(req.session.user, caseRow)) return res.status(403).json({ error: '无权下载' });
    if (!c.pdf_path) return res.status(404).json({ error: '合同尚未完成签署' });
    // 兼容旧路径（contracts/signed/ 前缀）与新路径（案件文件夹）
    let fp = path.join(getUploadDir(), c.pdf_path);
    if (!fs.existsSync(fp)) fp = path.join(getUploadDir(), 'contracts', 'signed', c.pdf_path);
    if (!fs.existsSync(fp)) return res.status(404).json({ error: '文件不存在' });
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(c.title + '.pdf')}`);
    res.setHeader('Content-Type', 'application/pdf');
    fs.createReadStream(fp).pipe(res);
  } catch (e) { next(e); }
});

// 撤回合同
router.post('/cases/:caseId/contracts/:id/revoke', requirePermission('contracts.manage'), async (req, res, next) => {
  try {
    const c = await getCaseForPermission({ params: { id: req.params.caseId } });
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权操作' });
    const contractId = parseInt(req.params.id, 10);
    const contract = (await pool.query(`SELECT * FROM contracts WHERE id = $1 AND case_id = $2`, [contractId, c.id])).rows[0];
    if (!contract) return res.status(404).json({ error: '合同不存在' });
    if (contract.status === 'signed') return res.status(400).json({ error: '已完成签署的合同无法撤回' });
    await pool.query(`UPDATE contracts SET status='revoked' WHERE id = $1`, [contractId]);
    await pool.query(`UPDATE contract_signatures SET status='expired' WHERE contract_id = $1 AND status='pending'`, [contractId]);
    await addHistory(pool, c.id, 'edit', req.session.user.id, { note: `撤回合同：${contract.title}` });
    await audit(req, '撤回合同', { entity_type: 'contract', entity_id: contractId, detail: '案号 ' + c.case_no + ' 撤回签署：' + contract.title });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// 重新发起签署：为撤回/未完成的合同生成全新签署链接（7 天有效期）
router.post('/cases/:caseId/contracts/:id/resend', requirePermission('contracts.manage'), async (req, res, next) => {
  try {
    const c = await getCaseForPermission({ params: { id: req.params.caseId } });
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权操作' });
    const contractId = parseInt(req.params.id, 10);
    const contract = (await pool.query(`SELECT * FROM contracts WHERE id = $1 AND case_id = $2`, [contractId, c.id])).rows[0];
    if (!contract) return res.status(404).json({ error: '合同不存在' });
    if (contract.status === 'signed') return res.status(400).json({ error: '已完成签署的合同无需重新发起' });
    const crypto = require('crypto');
    const newToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN');
      await tx.query(
        `UPDATE contract_signatures SET sign_token=$1, expires_at=$2, status=CASE WHEN status='signed' THEN status ELSE 'pending' END WHERE contract_id=$3`,
        [newToken, expiresAt, contractId]
      );
      await tx.query(`UPDATE contracts SET status='sent', completed_at=NULL, pdf_path=NULL WHERE id=$1`, [contractId]);
      await tx.query('COMMIT');
    } catch (e) { await tx.query('ROLLBACK'); throw e; } finally { tx.release(); }
    await addHistory(pool, c.id, 'edit', req.session.user.id, { note: `重新发起合同签署：${contract.title}` });
    await audit(req, '重新发起合同', { entity_type: 'contract', entity_id: contractId, detail: '案号 ' + c.case_no + ' 重新发起签署：' + contract.title });
    res.json({ ok: true, token: newToken });
  } catch (e) { next(e); }
});

// 删除合同（仅超级管理员/管理员）
router.post('/cases/:caseId/contracts/:id/delete', async (req, res, next) => {
  try {
    const role = req.session.user && req.session.user.role;
    if (role !== 'super_admin' && role !== 'admin') {
      return res.status(403).json({ error: '仅超级管理员或管理员可删除合同' });
    }
    const c = await getCaseForPermission({ params: { id: req.params.caseId } });
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权操作' });
    const contractId = parseInt(req.params.id, 10);
    const contract = (await pool.query(`SELECT * FROM contracts WHERE id = $1 AND case_id = $2`, [contractId, c.id])).rows[0];
    if (!contract) return res.status(404).json({ error: '合同不存在' });
    const sigs = (await pool.query(`SELECT signature_image_path FROM contract_signatures WHERE contract_id = $1`, [contractId])).rows;
    await pool.query(`DELETE FROM contracts WHERE id = $1`, [contractId]);
    removeStoredFile(contract.pdf_path);
    removeStoredFile(contract.work_pdf_path);
    for (const s of sigs) removeStoredFile(s.signature_image_path);
    await addHistory(pool, c.id, 'edit', req.session.user.id, { note: `删除合同：${contract.title}` });
    await audit(req, '删除合同', { entity_type: 'contract', entity_id: contractId, detail: '案号 ' + c.case_no + ' 删除合同：' + contract.title });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// 删除进度记录（仅超级管理员）
router.post('/cases/:id/history/:hid/delete', async (req, res, next) => {
  try {
    if (!req.session.user || req.session.user.role !== 'super_admin') {
      return res.status(403).json({ error: '仅超级管理员可删除进度记录' });
    }
    const c = await getCaseForPermission(req);
    if (!c || !canViewCase(req.session.user, c)) return res.status(403).json({ error: '无权操作' });
    const hid = parseInt(req.params.hid, 10);
    const h = (await pool.query(`SELECT * FROM case_history WHERE id = $1 AND case_id = $2`, [hid, c.id])).rows[0];
    if (!h) return res.status(404).json({ error: '进度记录不存在' });
    await pool.query(`DELETE FROM case_history WHERE id = $1`, [hid]);
    await audit(req, '删除进度记录', { entity_type: 'history', entity_id: hid, detail: '案号 ' + c.case_no + '「' + c.title + '」删除进度记录：' + (h.note || '') });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ==================== 法律法规案例库 ====================
/* 兜底默认分类：仅当 app_settings.library_categories 未配置/损坏/为空时使用 */
const LIBRARY_CATEGORIES = ['法律法规', '赔偿标准', '调解判决案例', '司法解释', '操作指引', '其他'];

/* 设置页配置的分类（[{name,color}] JSON）→ 名称列表；校验与接口统一以配置为准 */
async function getLibraryCategories() {
  try {
    const { rows } = await pool.query(`SELECT value FROM app_settings WHERE key = 'library_categories'`);
    const arr = JSON.parse(rows[0]?.value || '[]');
    const names = Array.isArray(arr)
      ? arr.map(c => (typeof c === 'string' ? c : (c && c.name) || '').trim()).filter(Boolean)
      : [];
    if (names.length) return names;
  } catch (e) { /* 配置缺失/损坏时走默认 */ }
  return LIBRARY_CATEGORIES;
}

/* 分类合法性 = 配置中的 ∪ 默认 ∪ 库内已在用的（改名/删除配置后，存量条目和孤儿分组不被锁死） */
async function isValidLibraryCategory(category) {
  if (!category) return false;
  const set = new Set(LIBRARY_CATEGORIES);
  (await getLibraryCategories()).forEach(c => set.add(c));
  try {
    const { rows } = await pool.query(`SELECT DISTINCT category FROM library_items WHERE category IS NOT NULL AND category <> ''`);
    rows.forEach(r => set.add(r.category));
  } catch (e) { /* ignore */ }
  return set.has(category);
}

router.get('/library', requireLogin, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT l.*, u.display_name AS creator_name FROM library_items l LEFT JOIN users u ON u.id = l.created_by ORDER BY l.created_at DESC`
    );
    res.json({ items: rows, categories: await getLibraryCategories() });
  } catch (e) { next(e); }
});

router.post('/library', requirePermission('cases.edit'), libraryUpload.single('file'), validateUploadedFiles, async (req, res, next) => {
  try {
    const { title, category, content } = req.body;
    if (!title || !title.trim()) return res.status(400).json({ error: '标题不能为空' });
    if (!(await isValidLibraryCategory(category))) return res.status(400).json({ error: '无效的分类' });
    const f = req.file;
    const filePath = f ? ('library/' + f.filename) : null;
    const { rows } = await pool.query(
      `INSERT INTO library_items (title, category, content, file_path, file_original_name, file_mime, file_size, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [title.trim(), category, content || null, filePath, f ? f.originalname : null, f ? f.mimetype : null, f ? f.size : 0, req.session.user.id]
    );
    await audit(req, '新增法律法规', { entity_type: 'library', entity_id: rows[0].id, detail: '「' + title.trim() + '」' });
    res.json({ ok: true, item: rows[0] });
  } catch (e) { next(e); }
});

router.put('/library/:lid', requirePermission('cases.edit'), libraryUpload.single('file'), validateUploadedFiles, async (req, res, next) => {
  try {
    const { lid } = req.params;
    const existing = (await pool.query(`SELECT * FROM library_items WHERE id = $1`, [lid])).rows[0];
    if (!existing) return res.status(404).json({ error: '记录不存在' });
    const { title, category, content } = req.body;
    if (!title || !title.trim()) return res.status(400).json({ error: '标题不能为空' });
    if (!(await isValidLibraryCategory(category))) return res.status(400).json({ error: '无效的分类' });
    const f = req.file;
    let filePath = existing.file_path;
    let fileOriginalName = existing.file_original_name;
    let fileMime = existing.file_mime;
    let fileSize = existing.file_size;
    if (f) {
      if (existing.file_path) {
        const old = path.join(getUploadDir(), existing.file_path);
        fs.unlink(old, () => {});
      }
      filePath = 'library/' + f.filename;
      fileOriginalName = f.originalname;
      fileMime = f.mimetype;
      fileSize = f.size;
    }
    await pool.query(
      `UPDATE library_items SET title=$1, category=$2, content=$3, file_path=$4, file_original_name=$5, file_mime=$6, file_size=$7, updated_at=now() WHERE id=$8`,
      [title.trim(), category, content || null, filePath, fileOriginalName, fileMime, fileSize, lid]
    );
    await audit(req, '修改法律法规', { entity_type: 'library', entity_id: parseInt(lid), detail: '「' + title.trim() + '」' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.delete('/library/:lid', requirePermission('cases.edit'), async (req, res, next) => {
  try {
    const { lid } = req.params;
    const item = (await pool.query(`SELECT * FROM library_items WHERE id = $1`, [lid])).rows[0];
    if (!item) return res.status(404).json({ error: '记录不存在' });
    if (item.file_path) {
      const fp = path.join(getUploadDir(), item.file_path);
      fs.unlink(fp, () => {});
    }
    await pool.query(`DELETE FROM library_items WHERE id = $1`, [lid]);
    await audit(req, '删除法律法规', { entity_type: 'library', entity_id: parseInt(lid), detail: '「' + item.title + '」' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.get('/library/:lid/file', requireLogin, async (req, res, next) => {
  try {
    const item = (await pool.query(`SELECT * FROM library_items WHERE id = $1`, [req.params.lid])).rows[0];
    if (!item || !item.file_path) return res.status(404).json({ error: '文件不存在' });
    const fp = path.join(getUploadDir(), item.file_path);
    if (!fs.existsSync(fp)) return res.status(404).json({ error: '文件不存在' });
    const ct = contentTypeFor(item.file_original_name);
    res.setHeader('Content-Type', ct);
    res.setHeader('Content-Disposition', 'inline; filename="' + encodeURIComponent(item.file_original_name) + '"');
    fs.createReadStream(fp).pipe(res);
  } catch (e) { next(e); }
});

router.get('/library/:lid/preview', requireLogin, async (req, res, next) => {
  try {
    const item = (await pool.query(`SELECT * FROM library_items WHERE id = $1`, [req.params.lid])).rows[0];
    if (!item || !item.file_path) return res.status(404).render('error', { title: '文件不存在', message: '文件不存在或已被删除。', user: req.session.user });
    const fp = path.join(getUploadDir(), item.file_path);
    if (!fs.existsSync(fp)) return res.status(404).render('error', { title: '文件丢失', message: '文件已被删除。', user: req.session.user });
    const mime = item.file_mime || '';
    const lower = (item.file_original_name || '').toLowerCase();
    const isImage = mime.startsWith('image/');
    const isPdf = mime === 'application/pdf' || lower.endsWith('.pdf');
    const isWord = mime.includes('wordprocessing') || mime === 'application/msword' || /\.(docx?|wps|rtf)$/.test(lower);
    const isExcel = mime.includes('spreadsheet') || mime === 'application/vnd.ms-excel' || /\.(xlsx?|csv)$/.test(lower);
    if (isImage || isPdf) {
      let pdfB64 = null;
      if (isPdf) {
        try { pdfB64 = fs.readFileSync(fp).toString('base64'); } catch (e) { pdfB64 = null; }
      }
      res.render('cases/preview', { att: { id: 'lib-' + item.id, original_name: item.file_original_name, mime_type: mime }, caseId: 0, isImage, isPdf, isWord: false, isExcel: false, layout: false, isLibrary: true, pdfB64 });
    } else if (isWord || isExcel) {
      const cached = fp + '.preview.pdf';
      let converted = false;
      if (!fs.existsSync(cached)) {
        try { await convertOfficeToPdfCached(fp, cached); converted = true; } catch (e) { /* 转换失败 */ }
      } else { converted = true; }
      if (converted && fs.existsSync(cached)) {
        let pdfB64 = null;
        try { pdfB64 = fs.readFileSync(cached).toString('base64'); } catch (e) { pdfB64 = null; }
        res.render('cases/preview', { att: { id: 'lib-' + item.id, original_name: item.file_original_name, mime_type: 'application/pdf' }, caseId: 0, isImage: false, isPdf: true, isWord: false, isExcel: false, layout: false, isLibrary: true, pdfB64 });
      } else {
        const ct = contentTypeFor(item.file_original_name);
        res.setHeader('Content-Type', ct);
        res.setHeader('Content-Disposition', 'inline; filename="' + encodeURIComponent(item.file_original_name) + '"');
        fs.createReadStream(fp).pipe(res);
      }
    } else {
      const ct2 = contentTypeFor(item.file_original_name);
      res.setHeader('Content-Type', ct2);
      res.setHeader('Content-Disposition', 'inline; filename="' + encodeURIComponent(item.file_original_name) + '"');
      fs.createReadStream(fp).pipe(res);
    }
  } catch (e) { next(e); }
});

router.get('/library/:lid/preview-file', requireLogin, async (req, res, next) => {
  try {
    const item = (await pool.query(`SELECT * FROM library_items WHERE id = $1`, [req.params.lid])).rows[0];
    if (!item || !item.file_path) return res.status(404).json({ error: '文件不存在' });
    const fp = path.join(getUploadDir(), item.file_path);
    if (!fs.existsSync(fp)) return res.status(404).json({ error: '文件不存在' });
    const lower = (item.file_original_name || '').toLowerCase();
    const isOffice = (item.file_mime || '').includes('wordprocessing') || item.file_mime === 'application/msword'
      || (item.file_mime || '').includes('spreadsheet') || item.file_mime === 'application/vnd.ms-excel'
      || /\.(docx?|wps|rtf|xlsx?|csv)$/.test(lower);
    let servePath = fp;
    let mime = item.file_mime || 'application/octet-stream';
    if (isOffice) {
      const cached = fp + '.preview.pdf';
      if (!fs.existsSync(cached)) {
        try { await convertOfficeToPdfCached(fp, cached); } catch (e) { /* fallback */ }
      }
      if (fs.existsSync(cached)) { servePath = cached; mime = 'application/pdf'; }
    }
    const safeName = Buffer.from(item.file_original_name || 'file', 'utf8').toString('latin1');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(item.file_original_name || 'file')}; filename="${safeName}"`);
    res.setHeader('Content-Type', mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(servePath).pipe(res);
  } catch (e) { next(e); }
});

/* ---------- OCR 文字提取（表单「提取文字」按钮）----------
   上传图片/PDF → 提取文字返回，不保存文件（临时目录用完即删） */
router.post('/ocr/extract', requirePermission('cases.create'), ocrUpload.single('file'), async (req, res, next) => {
  const tmpPath = req.file && req.file.path;
  try {
    if (!req.file) return res.status(400).json({ error: '请选择要提取文字的图片或 PDF' });
    const ext = path.extname(req.file.originalname).toLowerCase();
    const result = await extractText(tmpPath, ext);
    if (!result.text || result.text.length < 2) {
      return res.json({ ok: true, text: '', empty: true, ocr: result.ocr });
    }
    res.json({ ok: true, text: result.text, empty: false, ocr: result.ocr });
  } catch (e) {
    next(e);
  } finally {
    if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch {} }
  }
});

module.exports = router;

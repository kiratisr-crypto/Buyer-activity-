/**
 * ActivityService.js — the record of what the buyer actually did (SPEC §5.1).
 */
var ActivityService = (function () {

  var MODULE = 'M1';
  var MAX_BULK_ROWS = 50;

  var EDITABLE_FIELDS = [
    'Vendor_ID', 'Activity_Date', 'Activity_Type', 'Channel', 'Activity_Description',
    'Next_Action', 'Next_Action_Date', 'Next_Action_Done', 'Attachment_URL'
  ];

  function listForCase(caseId) {
    return Repository.queryByCase('Activities', caseId).sort(function (a, b) {
      return Utils.toDate(b.Activity_Date).getTime() - Utils.toDate(a.Activity_Date).getTime();
    });
  }

  function save(user, caseId, payload, version) {
    var caseRecord = CaseService.requireCase(caseId);

    if (Utils.isBlank(payload.Activity_ID)) {
      Auth.assertCanLogActivity(user, caseRecord);
      return { activity: Repository.toClient(insert(user, caseRecord, payload)) };
    }

    var existing = Repository.requireById('Activities', payload.Activity_ID);
    if (existing.Case_ID !== caseRecord.Case_ID) {
      throw Err.validation('กิจกรรมนี้ไม่ได้อยู่ในงาน ' + caseId);
    }
    assertCanEditActivity(user, caseRecord, existing);
    return { activity: Repository.toClient(update(user, caseRecord, existing, payload, version)) };
  }

  function saveBulk(user, rows) {
    if (!Array.isArray(rows) || rows.length === 0) {
      throw Err.validation('ไม่มีรายการกิจกรรมสำหรับนำเข้า');
    }
    if (rows.length > MAX_BULK_ROWS) {
      throw Err.validation('นำเข้ากิจกรรมได้สูงสุดครั้งละ ' + MAX_BULK_ROWS + ' รายการ');
    }

    var allVendors = Repository.readAll('Vendors').filter(function (v) { return v.Is_Deleted !== true; });
    var caseCache = {};
    var toInsert = [];
    var errors = [];

    rows.forEach(function (raw, idx) {
      var rowNo = raw._excelRow || (idx + 2);
      try {
        var caseId = String(raw.Case_ID || '').trim().toUpperCase();
        if (!caseId) throw Err.validation('ไม่ได้ระบุรหัสงาน (Case_ID)');

        var caseRecord = caseCache[caseId];
        if (!caseRecord) {
          caseRecord = CaseService.requireCase(caseId);
          Auth.assertCanLogActivity(user, caseRecord);
          caseCache[caseId] = caseRecord;
        }

        var vendorId = resolveVendorId(allVendors, raw.Vendor_ID || raw.Vendor_Query);
        if (Utils.isBlank(vendorId)) {
          throw Err.validation('ไม่พบผู้ขาย "' + (raw.Vendor_Query || '') + '" ในทะเบียนผู้ขาย');
        }

        var values = {
          Case_ID: caseRecord.Case_ID,
          Vendor_ID: vendorId,
          Module: MODULE,
          Activity_Date: Utils.isBlank(raw.Activity_Date) ? Utils.now() : raw.Activity_Date,
          Activity_Type: String(raw.Activity_Type || '').trim(),
          Channel: String(raw.Channel || '').trim(),
          Activity_Description: String(raw.Activity_Description || raw.Detail || '').trim(),
          Performed_By: user.email,
          Next_Action: String(raw.Next_Action || '').trim(),
          Next_Action_Date: String(raw.Next_Action_Date || '').trim(),
          Next_Action_Done: false,
          Attachment_URL: String(raw.Attachment_URL || raw.Attachment_Url || '').trim()
        };

        Validation.validate('Activities', values, { partial: false });
        toInsert.push(values);
      } catch (e) {
        errors.push({ row: rowNo, message: (e && e.message) ? e.message : String(e) });
      }
    });

    var inserted = [];
    if (toInsert.length > 0) {
      if (typeof Repository.insertMany === 'function') {
        inserted = Repository.insertMany('Activities', toInsert, { actor: user.email });
      } else {
        inserted = toInsert.map(function (v) {
          return Repository.insert('Activities', v, { actor: user.email, caseId: v.Case_ID });
        });
      }
    }

    return {
      created: inserted.map(function (rec) { return Repository.toClient(rec); }),
      errors: errors
    };
  }

  function resolveVendorId(vendors, query) {
    var q = String(query || '').trim();
    if (!q) return '';
    var lower = q.toLowerCase();
    var digits = q.replace(/\D/g, '');

    for (var i = 0; i < vendors.length; i++) {
      var v = vendors[i];
      if (String(v.Vendor_ID || '').toLowerCase() === lower) return v.Vendor_ID;
      if (String(v.Vendor_Name || '').trim().toLowerCase() === lower) return v.Vendor_ID;
      if (digits && String(v.Tax_ID || '').replace(/\D/g, '') === digits) return v.Vendor_ID;
    }
    for (var j = 0; j < vendors.length; j++) {
      var v2 = vendors[j];
      if (String(v2.Vendor_Name || '').toLowerCase().indexOf(lower) !== -1) return v2.Vendor_ID;
    }
    return '';
  }

  function assertCanEditActivity(user, caseRecord, activity) {
    if (Auth.canEditCase(user, caseRecord)) return;
    var isAuthor = String(activity.Performed_By || '').toLowerCase() === user.email;
    if (isAuthor && Auth.canLogActivity(user, caseRecord)) return;
    throw Err.forbidden('แก้ไขได้เฉพาะกิจกรรมที่คุณบันทึกเอง หรือกิจกรรมในงานที่คุณเป็นเจ้าของ', {
      caseId: caseRecord.Case_ID,
      performedBy: activity.Performed_By
    });
  }

  function insert(user, caseRecord, payload) {
    var values = pick(payload, EDITABLE_FIELDS);
    values.Case_ID = caseRecord.Case_ID;
    values.Module = MODULE;
    values.Performed_By = user.email;
    if (Utils.isBlank(values.Activity_Date)) values.Activity_Date = Utils.now();
    values.Next_Action_Done = Utils.toBool(values.Next_Action_Done);

    assertVendorOnCase(caseRecord.Case_ID, values.Vendor_ID);
    Validation.validate('Activities', values, { partial: false });

    return Repository.insert('Activities', values, { actor: user.email, caseId: caseRecord.Case_ID });
  }

  function update(user, caseRecord, existing, payload, version) {
    var values = pick(payload, EDITABLE_FIELDS);
    if (Object.prototype.hasOwnProperty.call(values, 'Next_Action_Done')) {
      values.Next_Action_Done = Utils.toBool(values.Next_Action_Done);
    }
    assertVendorOnCase(caseRecord.Case_ID, values.Vendor_ID);
    Validation.validate('Activities', values, { partial: true, existing: existing });

    return Repository.update('Activities', existing.Activity_ID, values, version, {
      actor: user.email,
      caseId: caseRecord.Case_ID
    });
  }

  function assertVendorOnCase(caseId, vendorId) {
    if (Utils.isBlank(vendorId)) return;
    var vendors = Repository.readAll('Vendors');
    var found = vendors.some(function (v) {
      return v.Is_Deleted !== true && Utils.normalizeForCompare(v.Vendor_ID) === Utils.normalizeForCompare(vendorId);
    });
    if (!found) {
      throw Err.validation('ไม่พบผู้ขายรายนี้ในทะเบียนผู้ขาย', { field: 'Vendor_ID' });
    }
  }

  function setNextActionDone(user, activityId, done, version) {
    var activity = Repository.requireById('Activities', activityId);
    var caseRecord = CaseService.requireCase(activity.Case_ID);
    assertCanEditActivity(user, caseRecord, activity);

    var updated = Repository.update('Activities', activityId,
      { Next_Action_Done: Utils.toBool(done) }, version,
      { actor: user.email, caseId: activity.Case_ID });
    return { activity: Repository.toClient(updated) };
  }

  function remove(user, activityId, version, reason) {
    var activity = Repository.requireById('Activities', activityId);
    var caseRecord = CaseService.requireCase(activity.Case_ID);
    assertCanEditActivity(user, caseRecord, activity);
    var explained = Validation.requireReason(reason, 'การลบกิจกรรม');

    Repository.softDelete('Activities', activityId, version, {
      actor: user.email, reason: explained, caseId: activity.Case_ID
    });
    return { deleted: true };
  }

  function outstandingNextActions(filterFn) {
    return Repository.query('Activities', {
      where: function (a) {
        if (Utils.isBlank(a.Next_Action) || a.Next_Action_Done === true) return false;
        return !filterFn || filterFn(a);
      }
    });
  }

  function pick(source, fields) {
    var out = {};
    fields.forEach(function (field) {
      if (source && Object.prototype.hasOwnProperty.call(source, field)) out[field] = source[field];
    });
    return out;
  }

  return {
    MODULE: MODULE,
    EDITABLE_FIELDS: EDITABLE_FIELDS,
    listForCase: listForCase,
    save: save,
    saveBulk: saveBulk,
    setNextActionDone: setNextActionDone,
    remove: remove,
    outstandingNextActions: outstandingNextActions
  };
})();
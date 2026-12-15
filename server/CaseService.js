/**
 * CaseService.js — the Case is the spine of the system (SPEC §2.1).
 *
 * Every other table hangs off Case_ID, which the system issues itself, because
 * the PR number only exists once EPICOR has issued it — at the end of the work,
 * not the beginning — and so cannot identify the work while it is being done.
 */
var CaseService = (function () {

  var INITIAL_STATUS = 'OPEN';
  var OTHER_BUDGET_TYPE = 'OTHER';

  var EDITABLE_FIELDS = [
    'Request_Date', 'Request_Ref', 'Requester_Name', 'Requester_Email',
    'Department_Code', 'Method', 'Budget_Type', 'Sub_Type', 'Budget_Type_Other', 'Description',
    'Required_Date', 'Intake_Complete', 'Intake_Note'
  ];

  var DEFAULT_LIST_LIMIT = 300;

  /* ----------------------------------------------------------------- create */

  function create(user, payload) {
    Auth.requireRole(user, [Auth.ROLES.BUYER, Auth.ROLES.HEAD]);

    var token = payload && payload._requestToken ? String(payload._requestToken) : '';
    var cacheKey = token ? ('IDEMP_CASE_' + user.email + '_' + token) : '';
    if (cacheKey) {
      try {
        var cachedResult = CacheService.getScriptCache().get(cacheKey);
        if (cachedResult) return JSON.parse(cachedResult);
      } catch (e) {}
    }

    var values = pick(payload, EDITABLE_FIELDS);
    values.Buyer_Owner = user.email;
    values.Status = INITIAL_STATUS;
    values.Intake_Complete = Utils.toBool(values.Intake_Complete);
    applyBudgetType(values, values);
    Validation.validate('Cases', values, { partial: false });

    var warnings = duplicateCaseWarnings(values.Request_Ref);

    // 1. จองรหัสงานและสร้างโฟลเดอร์ Google Drive ทันที
    var caseId = IdGenerator.next('Cases');
    values.Drive_Folder_ID = DriveService.createCaseFolder(caseId, values.Description);

    var created = Repository.insert('Cases', values, { actor: user.email, id: caseId });
    var clientRecord = Repository.toClient(created);

    // 2. เตรียม Bundle ครบชุดส่งกลับไปให้หน้า Detail เปิดทันทีโดยไม่ต้องยิง api_getCase ซ้ำ
    var bundle = {
      caseRecord: clientRecord,
      activities: [],
      vendorNames: {},
      driveFolderUrl: DriveService.folderUrl(created.Drive_Folder_ID),
      permissions: {
        canEdit: Auth.canEditCase(user, created),
        canLogActivity: Auth.canLogActivity(user, created),
        isOwner: Auth.isOwner(user, created)
      },
      rules: typeof Rules === 'undefined' ? null : Rules.evaluate(created, []),
      nextStatuses: typeof StatusEngine === 'undefined' ? [] : StatusEngine.allowedNextFor(user, created)
    };

    var response = { caseRecord: clientRecord, bundle: bundle, warnings: warnings };
    if (cacheKey) {
      try {
        CacheService.getScriptCache().put(cacheKey, JSON.stringify(response), 300);
      } catch (e) {}
    }
    return response;
  }

  function createBulk(user, rows) {
    Auth.requireRole(user, [Auth.ROLES.BUYER, Auth.ROLES.HEAD]);
    if (!Array.isArray(rows) || rows.length === 0) {
      throw Err.validation('ไม่พบรายการที่จะนำเข้า');
    }
    if (rows.length > 50) {
      throw Err.validation('นำเข้าได้สูงสุดครั้งละ 50 รายการ (ไฟล์นี้มี ' + rows.length + ' รายการ)');
    }

    // โหลดงานที่เปิดอยู่ครั้งเดียวเพื่อเช็ก Request_Ref ซ้ำในหน่วยความจำ
    var openRefsMap = {};
    Repository.query('Cases', {
      where: function (c) { return !Auth.isTerminal(c.Status) && !Utils.isBlank(c.Request_Ref); }
    }).forEach(function (c) {
      var k = Utils.normalizeForCompare(c.Request_Ref);
      if (!openRefsMap[k]) openRefsMap[k] = [];
      openRefsMap[k].push(c.Case_ID);
    });

    // โหลดรายชื่อผู้ขาย (Vendors) เตรียมไว้จับคู่กรณีมีกิจกรรมเริ่มต้นแนบมา
    var hasAnyActivity = rows.some(function (r) { return r && r.initialActivity; });
    var activeVendors = hasAnyActivity ? Repository.query('Vendors', { includeDeleted: false }) : [];

    var validItems = [];
    var errors = [];
    var warnings = [];

    // 1. Validate ข้อมูลทั้งหมดในหน่วยความจำก่อน
    rows.forEach(function (row, idx) {
      var rowNo = row && row._excelRow ? row._excelRow : (idx + 2);
      try {
        var values = pick(row, EDITABLE_FIELDS);
        values.Buyer_Owner = user.email;
        values.Status = INITIAL_STATUS;
        values.Intake_Complete = Utils.toBool(values.Intake_Complete);
        applyBudgetType(values, values);
        Validation.validate('Cases', values, { partial: false });

        // เลื่อนการสร้างโฟลเดอร์ Drive ไปสร้างตอนเปิดดู Case Detail ครั้งแรก (Lazy)
        values.Drive_Folder_ID = '';

        // ตรวจสอบข้อมูลกิจกรรมเริ่มต้น (คอลัมน์ N-U) ให้ตรงตาม Schema ของ ActivityService
        var actValues = null;
        if (row && row.initialActivity && typeof row.initialActivity === 'object') {
          var rawAct = row.initialActivity;
          var vendorId = String(rawAct.Vendor_ID || '').trim();
          if (!vendorId && !Utils.isBlank(rawAct.Vendor_Query)) {
            vendorId = findVendorIdByQuery(activeVendors, rawAct.Vendor_Query);
          }
          if (Utils.isBlank(vendorId)) {
            throw Err.validation('ไม่พบผู้ขาย "' + String(rawAct.Vendor_Query || '') + '" ในทะเบียนผู้ขาย');
          }

          var actDate = Utils.isBlank(rawAct.Activity_Date) ? Utils.now() : Utils.toDate(rawAct.Activity_Date);
          if (!actDate || isNaN(actDate.getTime())) {
            throw Err.validation('วันเวลาที่ทำกิจกรรมไม่ถูกต้อง');
          }

          var actDesc = String(rawAct.Activity_Description || rawAct.Detail || '').trim();
          var attachUrl = String(rawAct.Attachment_URL || rawAct.Attachment_Url || '').trim();

          actValues = {
            Module: typeof ActivityService !== 'undefined' ? ActivityService.MODULE : 'M1',
            Performed_By: user.email,
            Activity_Date: actDate,
            Activity_Type: String(rawAct.Activity_Type || '').trim(),
            Channel: String(rawAct.Channel || '').trim(),
            Vendor_ID: vendorId,
            Activity_Description: actDesc,
            Next_Action: String(rawAct.Next_Action || '').trim(),
            Next_Action_Date: Utils.isBlank(rawAct.Next_Action_Date) ? '' : rawAct.Next_Action_Date,
            Next_Action_Done: false,
            Attachment_URL: attachUrl
          };
          Validation.validate('Activities', Object.assign({ Case_ID: 'SRC-0000-0000' }, actValues), { partial: false });
        }

        var normRef = Utils.normalizeForCompare(values.Request_Ref);
        var dupIds = normRef && openRefsMap[normRef] ? openRefsMap[normRef].slice() : [];

        validItems.push({
          rowNo: rowNo,
          values: values,
          actValues: actValues,
          normRef: normRef,
          dupIds: dupIds
        });
      } catch (e) {
        var msg = (e && e.message) ? e.message : String(e);
        errors.push({ row: rowNo, message: msg });
      }
    });

    if (validItems.length === 0) {
      return { created: [], activitiesCreated: 0, errors: errors, warnings: warnings };
    }

    // 2. บันทึก Cases ลงชีตรวดเดียว
    var payloads = validItems.map(function (item) { return item.values; });
    var insertedList = Repository.insertMany('Cases', payloads, { actor: user.email });

    // 3. เตรียมและบันทึก Activities เริ่มต้นรวดเดียว (เฉพาะแถวที่มีข้อมูลกิจกรรม)
    var activityPayloads = [];
    insertedList.forEach(function (rec, i) {
      var item = validItems[i];
      if (item.actValues) {
        activityPayloads.push(Object.assign({ Case_ID: rec.Case_ID }, item.actValues));
      }
    });

    var insertedActivitiesByCase = {};
    var activitiesCreatedCount = 0;
    if (activityPayloads.length > 0) {
      var insertedActs = Repository.insertMany('Activities', activityPayloads, { actor: user.email });
      activitiesCreatedCount = insertedActs.length;
      insertedActs.forEach(function (actRec) {
        if (!insertedActivitiesByCase[actRec.Case_ID]) insertedActivitiesByCase[actRec.Case_ID] = [];
        insertedActivitiesByCase[actRec.Case_ID].push(actRec);
      });
    }

    var nextActionsMap = computeNextActions(insertedActivitiesByCase);

    var created = insertedList.map(function (rec, i) {
      var item = validItems[i];
      var clientRec = Repository.toClient(rec);
      var caseActs = insertedActivitiesByCase[rec.Case_ID] || [];
      if (item.dupIds.length > 0) {
        warnings.push('แถวที่ ' + item.rowNo + ' (' + clientRec.Case_ID + '): มีงานที่ยังเปิดอยู่และใช้เอกสารอ้างอิงเดียวกัน: ' + item.dupIds.join(', '));
      }
      if (item.normRef) {
        if (!openRefsMap[item.normRef]) openRefsMap[item.normRef] = [];
        openRefsMap[item.normRef].push(clientRec.Case_ID);
      }
      return Object.assign(clientRec, {
        nextAction: nextActionsMap[rec.Case_ID] || null,
        readiness: typeof Rules === 'undefined' ? null : Rules.evaluate(rec, caseActs),
        canEdit: Auth.canEditCase(user, rec)
      });
    });

    return {
      created: created,
      activitiesCreated: activitiesCreatedCount,
      errors: errors,
      warnings: warnings
    };
  }

  function findVendorIdByQuery(vendors, rawQuery) {
    var q = String(rawQuery || '').trim();
    if (!q) return '';
    var lower = q.toLowerCase();
    var digitsOnly = q.replace(/\D/g, '');
    for (var i = 0; i < vendors.length; i++) {
      var v = vendors[i];
      if (String(v.Vendor_ID || '').toLowerCase() === lower) return v.Vendor_ID;
      if (String(v.Vendor_Name || '').trim().toLowerCase() === lower) return v.Vendor_ID;
      if (digitsOnly && String(v.Tax_ID || '').replace(/\D/g, '') === digitsOnly) return v.Vendor_ID;
    }
    for (var j = 0; j < vendors.length; j++) {
      var v2 = vendors[j];
      if (String(v2.Vendor_Name || '').toLowerCase().indexOf(lower) !== -1) return v2.Vendor_ID;
    }
    return '';
  }

  function applyBudgetType(patch, proposed) {
    if (!Object.prototype.hasOwnProperty.call(patch, 'Budget_Type') &&
        !Object.prototype.hasOwnProperty.call(patch, 'Sub_Type') &&
        !Object.prototype.hasOwnProperty.call(patch, 'Budget_Type_Other')) {
      return patch;
    }

    if (proposed.Budget_Type === OTHER_BUDGET_TYPE) {
      if (Utils.isBlank(proposed.Budget_Type_Other)) {
        throw Err.validation('เมื่อเลือกประเภทงบ "' + Config.labelOf('BUDGET_TYPE', OTHER_BUDGET_TYPE) +
          '" ต้องระบุด้วยว่าเป็นงบประเภทใด', { field: 'Budget_Type_Other' });
      }
      patch.Sub_Type = '';
    } else {
      if (Utils.isBlank(proposed.Sub_Type)) {
        throw Err.validation('กรุณาเลือกประเภทย่อย', { field: 'Sub_Type' });
      }
      patch.Budget_Type_Other = '';
    }
    return patch;
  }

  function duplicateCaseWarnings(requestRef) {
    if (Utils.isBlank(requestRef)) return [];
    var matches = Repository.query('Cases', {
      where: function (c) {
        return Utils.normalizeForCompare(c.Request_Ref) === Utils.normalizeForCompare(requestRef) &&
          !Auth.isTerminal(c.Status);
      }
    });
    if (matches.length === 0) return [];
    return ['มีงานที่ยังเปิดอยู่และใช้เอกสารอ้างอิงเดียวกัน: ' +
      matches.map(function (c) { return c.Case_ID; }).join(', ')];
  }

  /* ------------------------------------------------------------------- read */

  function requireCase(caseId) {
    return Repository.requireById('Cases', caseId);
  }

  function getForView(user, caseId) {
    return Auth.assertCanViewCase(user, requireCase(caseId));
  }

  function getForEdit(user, caseId) {
    return Auth.assertCanEditCase(user, requireCase(caseId));
  }

  function getBundle(user, caseId) {
    var caseRecord = getForView(user, caseId);

    // สร้างโฟลเดอร์อัตโนมัติเมื่อเปิดหน้า Case หากงานเก่ายังไม่มีโฟลเดอร์
    if (Utils.isBlank(caseRecord.Drive_Folder_ID)) {
      var folderId = DriveService.createCaseFolder(caseId, caseRecord.Description);
      if (folderId) {
        caseRecord = Repository.update('Cases', caseId, { Drive_Folder_ID: folderId }, caseRecord.Version, {
          actor: user.email,
          reason: 'สร้างโฟลเดอร์ Google Drive อัตโนมัติ',
          caseId: caseId
        });
      }
    }

    var activities = Repository.queryByCase('Activities', caseId);

    activities.sort(function (a, b) {
      return Utils.toDate(b.Activity_Date).getTime() - Utils.toDate(a.Activity_Date).getTime();
    });

    return {
      caseRecord: Repository.toClient(caseRecord),
      activities: activities.map(Repository.toClient),
      vendorNames: vendorNamesFor(activities, [caseRecord.Awarded_Vendor_ID]),
      driveFolderUrl: DriveService.folderUrl(caseRecord.Drive_Folder_ID),
      permissions: {
        canEdit: Auth.canEditCase(user, caseRecord),
        canLogActivity: Auth.canLogActivity(user, caseRecord),
        isOwner: Auth.isOwner(user, caseRecord)
      },
      rules: typeof Rules === 'undefined' ? null : Rules.evaluate(caseRecord, activities),
      nextStatuses: typeof StatusEngine === 'undefined' ? [] : StatusEngine.allowedNextFor(user, caseRecord)
    };
  }

  function update(user, caseId, patch, version, reason) {
    var caseRecord = getForEdit(user, caseId);
    var clean = pick(patch, EDITABLE_FIELDS);
    if (Object.keys(clean).length === 0) {
      throw Err.validation('ไม่มีข้อมูลที่แก้ไขได้ในคำขอนี้');
    }
    if (Object.prototype.hasOwnProperty.call(clean, 'Intake_Complete')) {
      clean.Intake_Complete = Utils.toBool(clean.Intake_Complete);
    }
    applyBudgetType(clean, Object.assign({}, caseRecord, clean));
    Validation.validate('Cases', clean, { partial: true, existing: caseRecord });

    var updated = Repository.update('Cases', caseId, clean, version, {
      actor: user.email,
      reason: Utils.isBlank(reason) ? '' : String(reason).trim(),
      caseId: caseId
    });

    var warnings = [];
    var rulesResult = null;
    if (typeof Rules !== 'undefined') {
      var recheck = Rules.recheckCaseRules(caseId);
      warnings = warnings.concat(recheck.messages);
      rulesResult = recheck.rules || null;
    }
    return { caseRecord: Repository.toClient(updated), rules: rulesResult, warnings: warnings };
  }

  /* ------------------------------------------------------------------- list */

  function list(user, filter) {
    var f = filter || {};
    var scope = f.scope || 'mine';
    var from = Utils.startOfDay(f.from);
    var to = Utils.startOfDay(f.to);
    var q = Utils.isBlank(f.q) ? '' : String(f.q).trim().toLowerCase();

    var cases = Repository.query('Cases', {
      where: function (c) {
        if (scope === 'mine' && String(c.Buyer_Owner).toLowerCase() !== user.email) return false;
        if (!Utils.isBlank(f.owner) && String(c.Buyer_Owner).toLowerCase() !== String(f.owner).toLowerCase()) return false;
        if (!Utils.isBlank(f.status) && c.Status !== f.status) return false;
        if (!Utils.isBlank(f.budgetType) && c.Budget_Type !== f.budgetType) return false;
        var requested = Utils.startOfDay(c.Request_Date);
        if (from && (!requested || requested.getTime() < from.getTime())) return false;
        if (to && (!requested || requested.getTime() > to.getTime())) return false;
        if (q && !matchesText(c, q)) return false;
        return Auth.canViewCase(user, c);
      }
    });

    cases.sort(function (a, b) {
      var left = Utils.toDate(a.Created_At);
      var right = Utils.toDate(b.Created_At);
      var diff = (right ? right.getTime() : 0) - (left ? left.getTime() : 0);
      if (diff !== 0) return diff;
      return String(b.Case_ID || '').localeCompare(String(a.Case_ID || ''));
    });

    var limit = Number(f.limit) > 0 ? Number(f.limit) : DEFAULT_LIST_LIMIT;
    var truncated = cases.length > limit;
    var page = cases.slice(0, limit);

    // อ่านตาราง Activities เพียงครั้งเดียว แล้วใช้ร่วมกันทั้ง nextAction และ Rules
    var activitiesByCase = groupActivitiesForCases(page);
    var nextActions = computeNextActions(activitiesByCase);
    var readiness = computeReadiness(page, activitiesByCase);

    return {
      total: cases.length,
      truncated: truncated,
      cases: page.map(function (c) {
        return Object.assign(Repository.toClient(c), {
          nextAction: nextActions[c.Case_ID] || null,
          readiness: readiness[c.Case_ID] || null,
          canEdit: Auth.canEditCase(user, c)
        });
      })
    };
  }

  function groupActivitiesForCases(cases) {
    var grouped = {};
    if (!cases || cases.length === 0) return grouped;
    var wanted = {};
    cases.forEach(function (c) {
      wanted[c.Case_ID] = true;
      grouped[c.Case_ID] = [];
    });
    Repository.readAll('Activities').forEach(function (a) {
      if (a.Is_Deleted !== true && wanted[a.Case_ID]) {
        grouped[a.Case_ID].push(a);
      }
    });
    return grouped;
  }

  function computeNextActions(activitiesByCase) {
    var out = {};
    var today = Utils.today();
    Object.keys(activitiesByCase).forEach(function (caseId) {
      var list = activitiesByCase[caseId];
      for (var i = 0; i < list.length; i++) {
        var a = list[i];
        if (Utils.isBlank(a.Next_Action) || a.Next_Action_Done === true) continue;
        var due = Utils.startOfDay(a.Next_Action_Date);
        var current = out[caseId];
        if (current && !isMorePressing(due, current.dueTime)) continue;
        out[caseId] = {
          activityId: a.Activity_ID,
          text: a.Next_Action,
          date: due ? due.toISOString() : '',
          dueTime: due ? due.getTime() : null,
          overdue: !!due && due.getTime() < today.getTime()
        };
      }
    });
    return out;
  }

  function computeReadiness(cases, activitiesByCase) {
    if (typeof Rules === 'undefined') return {};
    var out = {};
    cases.forEach(function (c) {
      if (c.Status === 'OPEN') {
        out[c.Case_ID] = Rules.evaluate(c, activitiesByCase[c.Case_ID] || []);
      }
    });
    return out;
  }

  function matchesText(c, q) {
    return [c.Case_ID, c.Description, c.Request_Ref, c.Requester_Name, c.Buyer_Owner, c.PR_No]
      .some(function (v) { return String(v || '').toLowerCase().indexOf(q) !== -1; });
  }

  function nextActionByCase(caseIds) {
    if (caseIds.length === 0) return {};
    var dummyCases = caseIds.map(function (id) { return { Case_ID: id }; });
    return computeNextActions(groupActivitiesForCases(dummyCases));
  }

  function isMorePressing(due, heldDueTime) {
    if (heldDueTime === null) return true;
    if (due === null) return false;
    return due.getTime() < heldDueTime;
  }

  var MAX_VENDOR_LOOKUPS = 10;

  function vendorNamesFor(activities, extraIds) {
    var ids = Utils.unique(activities
      .map(function (a) { return a.Vendor_ID; })
      .concat(extraIds || [])
      .filter(function (id) { return !Utils.isBlank(id); }));
    if (ids.length === 0) return {};

    var wanted = {};
    ids.forEach(function (id) { wanted[id] = true; });

    var names = {};
    Repository.query('Vendors', { includeDeleted: true }).forEach(function (v) {
      if (wanted[v.Vendor_ID]) names[v.Vendor_ID] = v.Vendor_Name;
    });
    return names;
  }

  /* ---------------------------------------------------------------- helpers */

  function pick(source, fields) {
    var out = {};
    fields.forEach(function (field) {
      if (source && Object.prototype.hasOwnProperty.call(source, field)) out[field] = source[field];
    });
    return out;
  }

  function sortBy(rows, field) {
    return rows.slice().sort(function (a, b) {
      var left = a[field];
      var right = b[field];
      if (left instanceof Date || right instanceof Date) {
        return (Utils.toDate(left) ? Utils.toDate(left).getTime() : 0) -
          (Utils.toDate(right) ? Utils.toDate(right).getTime() : 0);
      }
      return (Number(left) || 0) - (Number(right) || 0);
    });
  }

  return {
    INITIAL_STATUS: INITIAL_STATUS,
    OTHER_BUDGET_TYPE: OTHER_BUDGET_TYPE,
    MAX_VENDOR_LOOKUPS: MAX_VENDOR_LOOKUPS,
    EDITABLE_FIELDS: EDITABLE_FIELDS,
    create: create,
    createBulk: createBulk,
    requireCase: requireCase,
    getForView: getForView,
    getForEdit: getForEdit,
    getBundle: getBundle,
    update: update,
    list: list,
    duplicateCaseWarnings: duplicateCaseWarnings,
    nextActionByCase: nextActionByCase
  };
})();
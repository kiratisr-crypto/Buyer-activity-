/**
 * Api.js — every function the client may call, and nothing else.
 */

var API_ROLES = {
  ANY: null,
  BUYER_HEAD: ['BUYER', 'HEAD'],
  HEAD_ONLY: ['HEAD'],
  ADMIN_ONLY: ['ADMIN'],
  VENDOR_EDITORS: ['BUYER', 'HEAD', 'ADMIN'],
  TEAM_VIEWERS: ['HEAD', 'AUDITOR', 'ADMIN']
};

function handle(name, allowedRoles, fn) {
  try {
    var user = Auth.getCurrentUser();
    if (allowedRoles) Auth.requireRole(user, allowedRoles);
    return { ok: true, data: fn(user) };
  } catch (e) {
    return toErrorResponse(name, e);
  }
}

function toErrorResponse(name, e) {
  if (isAppError(e)) {
    if (e.code === ERROR_CODES.INTERNAL) {
      console.error(name + ' failed: ' + e.message + '\n' + (e.stack || ''));
    }
    return { ok: false, error: { code: e.code, message: e.message, details: e.details } };
  }
  console.error(name + ' failed unexpectedly: ' + ((e && e.message) || e) + '\n' + ((e && e.stack) || ''));
  return {
    ok: false,
    error: { code: ERROR_CODES.INTERNAL, message: 'เกิดข้อผิดพลาดภายในระบบ กรุณาลองใหม่อีกครั้ง', details: null }
  };
}

/* ------------------------------------------------------------------ bootstrap */

function api_bootstrap() {
  return handle('api_bootstrap', API_ROLES.ANY, function (user) {
    return {
      user: { email: user.email, name: user.name, role: user.role, scope: user.scope },
      permissions: Auth.permissions(user),
      lists: Config.getAllLists(),
      statuses: Config.getStatusMaster(),
      hints: Config.getActivityHints(),
      settings: {
        BUYER_CAN_VIEW_ALL: Config.getBool('BUYER_CAN_VIEW_ALL', true),
        APP_TIMEZONE: Config.getTimezone()
      },
      buyers: Auth.listBuyers()
    };
  });
}

/* -------------------------------------------------------------------- drafts */

function api_saveDraft(kind, scope, values) {
  return handle('api_saveDraft', API_ROLES.ANY, function (user) {
    return { saved: DraftService.save(user, kind, scope, values) };
  });
}

function api_loadDraft(kind, scope) {
  return handle('api_loadDraft', API_ROLES.ANY, function (user) {
    return { draft: DraftService.load(user, kind, scope) };
  });
}

function api_clearDraft(kind, scope) {
  return handle('api_clearDraft', API_ROLES.ANY, function (user) {
    return { cleared: DraftService.clear(user, kind, scope) };
  });
}

function api_clearCache() {
  return handle('api_clearCache', API_ROLES.ADMIN_ONLY, function () {
    Config.clearCache();
    Auth.clearUsersCache();
    Repository.resetCache();
    return { cleared: true };
  });
}

/* ----------------------------------------------------------------- cases */

function api_listCases(filter) {
  return handle('api_listCases', API_ROLES.ANY, function (user) {
    return CaseService.list(user, filter || {});
  });
}

function api_getCase(caseId) {
  return handle('api_getCase', API_ROLES.ANY, function (user) {
    return CaseService.getBundle(user, caseId);
  });
}

function api_createCase(payload) {
  return handle('api_createCase', API_ROLES.BUYER_HEAD, function (user) {
    return CaseService.create(user, payload || {});
  });
}

function api_createCasesBulk(rows) {
  return handle('api_createCasesBulk', API_ROLES.BUYER_HEAD, function (user) {
    return CaseService.createBulk(user, rows || []);
  });
}

function api_updateCase(caseId, patch, version, reason) {
  return handle('api_updateCase', API_ROLES.BUYER_HEAD, function (user) {
    return CaseService.update(user, caseId, patch || {}, version, reason);
  });
}

/* ---------------------------------------------------------------- delete */

var DELETE_HANDLERS = {
  Activities: function (user, record, version, reason) {
    return ActivityService.remove(user, record.Activity_ID, version, reason);
  }
};

function api_deleteRecord(tableName, recordId, version, reason) {
  return handle('api_deleteRecord', API_ROLES.BUYER_HEAD, function (user) {
    var deleter = DELETE_HANDLERS[tableName];
    if (!deleter) {
      throw Err.validation('ไม่รองรับการลบข้อมูลในตาราง ' + tableName, { table: tableName });
    }
    var record = Repository.requireById(tableName, recordId);
    return deleter(user, record, version, reason);
  });
}

/* --------------------------------------------------------------- vendors */

function api_searchVendors(query) {
  return handle('api_searchVendors', API_ROLES.ANY, function () {
    return { vendors: VendorService.search(query) };
  });
}

function api_createVendor(payload) {
  return handle('api_createVendor', API_ROLES.VENDOR_EDITORS, function (user) {
    return VendorService.create(user, payload || {});
  });
}

function api_updateVendor(vendorId, patch, version, reason) {
  return handle('api_updateVendor', API_ROLES.VENDOR_EDITORS, function (user) {
    return VendorService.update(user, vendorId, patch || {}, version, reason);
  });
}

/* --------------------------------------------------------------- uploads */

function api_uploadFile(caseId, fileName, mimeType, base64) {
  return handle('api_uploadFile', API_ROLES.BUYER_HEAD, function (user) {
    var caseRecord = CaseService.getForEdit(user, caseId);
    return DriveService.uploadToCase(caseRecord, fileName, mimeType, base64);
  });
}

/* ------------------------------------------------------------- activities */

function api_saveActivity(caseId, activity, version) {
  return handle('api_saveActivity', API_ROLES.BUYER_HEAD, function (user) {
    return ActivityService.save(user, caseId, activity || {}, version);
  });
}

function api_saveActivitiesBulk(rows) {
  return handle('api_saveActivitiesBulk', API_ROLES.BUYER_HEAD, function (user) {
    return ActivityService.saveBulk(user, rows || []);
  });
}

function api_setNextActionDone(activityId, done, version) {
  return handle('api_setNextActionDone', API_ROLES.BUYER_HEAD, function (user) {
    return ActivityService.setNextActionDone(user, activityId, done, version);
  });
}

/* ---------------------------------------------------- status and workflow */

function api_changeStatus(caseId, toStatus, version, reason) {
  return handle('api_changeStatus', API_ROLES.BUYER_HEAD, function (user) {
    var result = StatusEngine.transition(user, caseId, toStatus, version, reason);
    return Object.assign(result, { warnings: Rules.recheckCaseRules(caseId).messages });
  });
}

function api_closeCase(caseId, payload) {
  return handle('api_closeCase', API_ROLES.BUYER_HEAD, function (user) {
    return CaseWorkflow.closeCase(user, caseId, payload || {});
  });
}

function api_reassignCase(caseId, newOwnerEmail, reason) {
  return handle('api_reassignCase', API_ROLES.HEAD_ONLY, function (user) {
    return CaseWorkflow.reassign(user, caseId, newOwnerEmail, reason);
  });
}

function api_reopenCase(caseId, reason) {
  return handle('api_reopenCase', API_ROLES.HEAD_ONLY, function (user) {
    return CaseWorkflow.reopen(user, caseId, reason);
  });
}

/* -------------------------------------------------------------- audit log */

function api_getChangeLog(caseId) {
  return handle('api_getChangeLog', API_ROLES.ANY, function (user) {
    CaseService.getForView(user, caseId);
    return { entries: ChangeLog.forCase(caseId).map(toLogClient) };
  });
}

function toLogClient(entry) {
  return {
    Log_ID: entry.Log_ID,
    Timestamp: entry.Timestamp instanceof Date ? entry.Timestamp.toISOString() : String(entry.Timestamp),
    User: entry.User,
    Table_Name: entry.Table_Name,
    Record_ID: entry.Record_ID,
    Action: entry.Action,
    Field: entry.Field,
    Old_Value: entry.Old_Value,
    New_Value: entry.New_Value,
    Reason: entry.Reason
  };
}

/* -------------------------------------------------------------- team view */

function api_teamView() {
  return handle('api_teamView', API_ROLES.TEAM_VIEWERS, function (user) {
    return TeamService.overview(user);
  });
}

function api_verifyDeployment() {
  return handle('api_verifyDeployment', API_ROLES.ADMIN_ONLY, function () {
    return Verify.run();
  });
}

function api_runDailyJob() {
  return handle('api_runDailyJob', API_ROLES.ADMIN_ONLY, function () {
    return dailyReminderJob();
  });
}
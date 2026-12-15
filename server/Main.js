/**
 * Main.js — the web app entry point.
 */

function doGet() {
  var user = null;
  var error = null;
  try {
    user = Auth.getCurrentUser();
  } catch (e) {
    error = isAppError(e) ? e.message : 'ไม่สามารถตรวจสอบสิทธิ์การเข้าใช้งานได้';
  }

  if (!user) {
    return renderDenied(error);
  }

  var bootstrap = buildInitialBootstrap(user);

  var template = HtmlService.createTemplateFromFile(resolveHtmlName('client/Index'));
  template.userName = user.name;
  template.userEmail = user.email;
  template.userRole = user.role;
  // แปลงเป็น JSON และป้องกันอักขระพิเศษที่อาจทำให้แท็ก <script> แตก
  template.bootstrapJson = JSON.stringify(bootstrap).replace(/</g, '\\u003c');

  return template.evaluate()
    .setTitle('ระบบติดตามกิจกรรมจัดซื้อ')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * สร้างข้อมูล Bootstrap ตั้งแต่ฝั่ง Server พร้อมแคชข้อมูล Config/Buyers ไว้ 5 นาที
 */
function buildInitialBootstrap(user) {
  var shared = null;
  try {
    var cache = CacheService.getScriptCache();
    var cachedStr = cache.get('app_shared_bootstrap_v1');
    if (cachedStr) {
      shared = JSON.parse(cachedStr);
    } else {
      shared = {
        lists: Config.getAllLists(),
        statuses: Config.getStatusMaster(),
        hints: Config.getActivityHints(),
        settings: {
          BUYER_CAN_VIEW_ALL: Config.getBool('BUYER_CAN_VIEW_ALL', true),
          APP_TIMEZONE: Config.getTimezone()
        },
        buyers: Auth.listBuyers()
      };
      cache.put('app_shared_bootstrap_v1', JSON.stringify(shared), 300); // แคช 5 นาที
    }
  } catch (e) {
    // Fallback หาก Cache มีปัญหา
    shared = {
      lists: Config.getAllLists(),
      statuses: Config.getStatusMaster(),
      hints: Config.getActivityHints(),
      settings: {
        BUYER_CAN_VIEW_ALL: Config.getBool('BUYER_CAN_VIEW_ALL', true),
        APP_TIMEZONE: Config.getTimezone()
      },
      buyers: Auth.listBuyers()
    };
  }

  return {
    user: { email: user.email, name: user.name, role: user.role, scope: user.scope },
    permissions: Auth.permissions(user),
    lists: shared.lists,
    statuses: shared.statuses,
    hints: shared.hints,
    settings: shared.settings,
    buyers: shared.buyers
  };
}

function renderDenied(message) {
  var safe = escapeHtml(message || 'คุณไม่มีสิทธิ์เข้าใช้งานระบบนี้');
  var email = escapeHtml(Auth.getActiveEmail() || '-');
  return HtmlService.createHtmlOutput(
    '<!DOCTYPE html><html lang="th"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>ไม่มีสิทธิ์เข้าใช้งาน</title>' +
    '<style>body{font-family:"Sarabun","Noto Sans Thai",system-ui,sans-serif;background:#f4f5f7;' +
    'display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px}' +
    '.card{background:#fff;border-radius:12px;padding:32px;max-width:480px;box-shadow:0 2px 12px rgba(0,0,0,.08)}' +
    'h1{font-size:20px;margin:0 0 12px;color:#b3261e}p{color:#444;line-height:1.7;margin:0 0 8px}' +
    'code{background:#f0f0f0;padding:2px 6px;border-radius:4px}</style></head><body>' +
    '<div class="card"><h1>ไม่มีสิทธิ์เข้าใช้งาน</h1>' +
    '<p>' + safe + '</p>' +
    '<p>บัญชีที่ใช้เข้าระบบ: <code>' + email + '</code></p>' +
    '<p>กรุณาติดต่อผู้ดูแลระบบเพื่อขอเพิ่มสิทธิ์ในชีต <code>Users</code></p>' +
    '</div></body></html>')
    .setTitle('ไม่มีสิทธิ์เข้าใช้งาน');
}

function include(filename) {
  return HtmlService.createHtmlOutputFromFile(resolveHtmlName(filename)).getContent();
}

var htmlNameCache = null;

function candidateHtmlNames(logicalName) {
  var parts = String(logicalName).split('/');
  var candidates = [logicalName, 'src/' + logicalName];
  for (var i = 1; i < parts.length; i++) {
    candidates.push(parts.slice(i).join('/'));
  }
  return candidates;
}

function resolveHtmlName(logicalName) {
  if (!htmlNameCache) {
    try {
      var saved = CacheService.getScriptCache().get('html_name_map_v1');
      htmlNameCache = saved ? JSON.parse(saved) : {};
    } catch (e) {
      htmlNameCache = {};
    }
  }
  if (Object.prototype.hasOwnProperty.call(htmlNameCache, logicalName)) {
    return htmlNameCache[logicalName];
  }
  var tried = candidateHtmlNames(logicalName);
  for (var i = 0; i < tried.length; i++) {
    try {
      HtmlService.createHtmlOutputFromFile(tried[i]);
      htmlNameCache[logicalName] = tried[i];
      try {
        CacheService.getScriptCache().put('html_name_map_v1', JSON.stringify(htmlNameCache), 21600);
      } catch (e) {}
      return tried[i];
    } catch (e) {
      // Not under this name; try a shorter one.
    }
  }
  throw Err.internal('ไม่พบไฟล์หน้าเว็บ "' + logicalName + '" ในโปรเจกต์ Apps Script ' +
    '(ลองชื่อ: ' + tried.join(', ') + ') — กรุณาตรวจว่า clasp push สำเร็จ ' +
    'และ .clasp.json ยังตั้ง "rootDir": "src" ไว้');
}

function __resetHtmlNameCache() {
  htmlNameCache = {};
  try { CacheService.getScriptCache().remove('html_name_map_v1'); } catch (e) {}
}

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
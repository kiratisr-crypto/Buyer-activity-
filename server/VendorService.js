/**
 * VendorService.js — the vendor master: the department's own register of the
 * suppliers it deals with, kept here rather than in a spreadsheet of its own.
 */
var VendorService = (function () {

  var VENDOR_STATUSES = ['NEW', 'APPROVED', 'BLACKLIST', 'INACTIVE'];

  /** Only an administrator may move a vendor into or out of these (SPEC §7). */
  var ADMIN_ONLY_STATUSES = ['APPROVED', 'BLACKLIST'];

  var MASTER_FIELDS = [
    'Vendor_No', 'Vendor_Name', 'Tax_ID', 'Address',
    'Contact_Name', 'Contact_Phone', 'Contact_Email', 'Categories', 'Remark'
  ];

  var CACHE_KEY = 'VENDOR_MASTER_LIST_V1';
  var CACHE_TTL_SEC = 600; // เก็บใน Cache ฝั่ง Server 10 นาที

  function getCachedAllVendors() {
    try {
      var cache = CacheService.getScriptCache();
      var cached = cache.get(CACHE_KEY);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (e) {}

    var vendors = Repository.query('Vendors');
    vendors.sort(function (a, b) {
      return String(a.Vendor_Name || '').localeCompare(String(b.Vendor_Name || ''), 'th');
    });
    var clientList = vendors.map(Repository.toClient);

    try {
      var json = JSON.stringify(clientList);
      // CacheService เก็บได้สูงสุด 100 KB ต่อ 1 Key
      if (json.length < 95000) {
        CacheService.getScriptCache().put(CACHE_KEY, json, CACHE_TTL_SEC);
      }
    } catch (e) {}

    return clientList;
  }

  function clearVendorCache() {
    try {
      CacheService.getScriptCache().remove(CACHE_KEY);
    } catch (e) {}
  }

  /* ------------------------------------------------------------ master data */

  function search(query) {
    var q = Utils.isBlank(query) ? '' : String(query).trim().toLowerCase();
    var all = getCachedAllVendors();

    // หากไม่ได้พิมพ์คำค้นหา (โหลดทั้งหมดไปเก็บใน Cache หน้าจอ) ให้ส่งกลับครบทุกเจ้าโดยไม่ตัด 200 รายการ
    if (!q) {
      return all;
    }

    var matched = all.filter(function (v) {
      return [v.Vendor_Name, v.Tax_ID, v.Vendor_No, v.Categories]
        .some(function (field) { return String(field || '').toLowerCase().indexOf(q) !== -1; });
    });
    return matched.slice(0, 200);
  }

  function create(user, payload) {
    Auth.requireRole(user, [Auth.ROLES.BUYER, Auth.ROLES.HEAD, Auth.ROLES.ADMIN]);

    var values = pick(payload, MASTER_FIELDS);
    values.Tax_ID = normalizeTaxId(values.Tax_ID);
    values.Vendor_Status = 'NEW';
    Validation.validate('Vendors', values, { partial: false });
    assertTaxIdFormat(values.Tax_ID);

    var allVendors = Repository.query('Vendors');

    var clash = findByTaxId(values.Tax_ID, allVendors);
    if (clash) {
      throw Err.duplicate('เลขประจำตัวผู้เสียภาษีนี้มีอยู่แล้วในระบบ: ' + clash.Vendor_Name, {
        existing: Repository.toClient(clash)
      });
    }

    var warnings = contactCollisionWarnings(values, null, allVendors);
    var created = Repository.insert('Vendors', values, { actor: user.email });
    clearVendorCache();
    return { vendor: Repository.toClient(created), warnings: warnings };
  }

  function update(user, vendorId, patch, version, reason) {
    Auth.requireRole(user, [Auth.ROLES.BUYER, Auth.ROLES.HEAD, Auth.ROLES.ADMIN]);
    
    var allVendors = Repository.query('Vendors');
    var existing = null;
    for (var i = 0; i < allVendors.length; i++) {
      if (allVendors[i].Vendor_ID === vendorId) {
        existing = allVendors[i];
        break;
      }
    }
    if (!existing) {
      throw Err.notFound('ไม่พบผู้ขายรหัส ' + vendorId);
    }

    var values = pick(patch, MASTER_FIELDS);
    if (Object.prototype.hasOwnProperty.call(patch, 'Vendor_Status')) {
      values.Vendor_Status = assertStatusChangeAllowed(user, existing, patch.Vendor_Status);
    }
    if (Object.prototype.hasOwnProperty.call(values, 'Tax_ID')) {
      values.Tax_ID = normalizeTaxId(values.Tax_ID);
      assertTaxIdFormat(values.Tax_ID);
      var clash = findByTaxId(values.Tax_ID, allVendors);
      if (clash && clash.Vendor_ID !== vendorId) {
        throw Err.duplicate('เลขประจำตัวผู้เสียภาษีนี้เป็นของ ' + clash.Vendor_Name + ' อยู่แล้ว', {
          existing: Repository.toClient(clash)
        });
      }
    }
    Validation.validate('Vendors', values, { partial: true, existing: existing });

    var warnings = contactCollisionWarnings(Object.assign({}, existing, values), vendorId, allVendors);
    var updated = Repository.update('Vendors', vendorId, values, version, {
      actor: user.email,
      reason: Utils.isBlank(reason) ? '' : String(reason).trim(),
      fieldActions: { Vendor_Status: ChangeLog.ACTIONS.STATUS_CHANGE }
    });
    clearVendorCache();
    return { vendor: Repository.toClient(updated), warnings: warnings };
  }

  function assertStatusChangeAllowed(user, existing, nextStatus) {
    Validation.assertOneOf('Vendor_Status', nextStatus, VENDOR_STATUSES);
    if (nextStatus === existing.Vendor_Status) return nextStatus;
    var touchesRestricted = ADMIN_ONLY_STATUSES.indexOf(nextStatus) !== -1 ||
      ADMIN_ONLY_STATUSES.indexOf(existing.Vendor_Status) !== -1;
    if (touchesRestricted && !Auth.isAdmin(user)) {
      throw Err.forbidden('เฉพาะผู้ดูแลระบบเท่านั้นที่เปลี่ยนสถานะผู้ขายเป็น APPROVED หรือ BLACKLIST ได้',
        { role: user.role });
    }
    return nextStatus;
  }

  function normalizeTaxId(value) {
    return Utils.isBlank(value) ? '' : String(value).replace(/[\s-]/g, '');
  }

  function assertTaxIdFormat(taxId) {
    if (!/^\d{13}$/.test(taxId)) {
      throw Err.validation('เลขประจำตัวผู้เสียภาษีต้องเป็นตัวเลข 13 หลัก', { field: 'Tax_ID' });
    }
  }

  function findByTaxId(taxId, preloadedVendors) {
    if (Utils.isBlank(taxId)) return null;
    var list = preloadedVendors || Repository.query('Vendors');
    for (var i = 0; i < list.length; i++) {
      if (normalizeTaxId(list[i].Tax_ID) === taxId) return list[i];
    }
    return null;
  }

  function contactCollisionWarnings(values, selfVendorId, preloadedVendors) {
    var checks = [
      { field: 'Contact_Phone', label: 'เบอร์โทรศัพท์' },
      { field: 'Contact_Email', label: 'อีเมลผู้ติดต่อ' },
      { field: 'Address', label: 'ที่อยู่' }
    ];
    var warnings = [];
    var all = preloadedVendors || Repository.query('Vendors');

    checks.forEach(function (check) {
      var value = Utils.normalizeForCompare(values[check.field]);
      if (!value) return;
      var others = all.filter(function (v) {
        return v.Vendor_ID !== selfVendorId && Utils.normalizeForCompare(v[check.field]) === value;
      });
      if (others.length === 0) return;
      warnings.push(check.label + 'ตรงกับผู้ขายรายอื่น: ' +
        others.map(function (v) { return v.Vendor_Name; }).join(', ') +
        ' — โปรดตรวจสอบความเกี่ยวข้องกันก่อนเปรียบเทียบราคา');
    });
    return warnings;
  }

  function pick(source, fields) {
    var out = {};
    fields.forEach(function (field) {
      if (source && Object.prototype.hasOwnProperty.call(source, field)) out[field] = source[field];
    });
    return out;
  }

  return {
    VENDOR_STATUSES: VENDOR_STATUSES,
    MASTER_FIELDS: MASTER_FIELDS,
    search: search,
    create: create,
    update: update,
    findByTaxId: findByTaxId,
    normalizeTaxId: normalizeTaxId,
    contactCollisionWarnings: contactCollisionWarnings
  };
})();
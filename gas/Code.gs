/**
 * drive-shelf: 내 드라이브에서 정한 폴더만 옵시디언과 이어 주는 작은 창구예요.
 * - ROOT_IDS에 적힌 폴더 밖의 파일은 읽지도 고치지도 않아요.
 * - 열쇠(key)가 맞지 않으면 아무것도 하지 않아요. 여기에는 열쇠의 지문(해시)만 있어요.
 * - 완전 삭제 기능이 없어요. 지우기는 항상 드라이브 휴지통으로 가요.
 */
var ROOT_IDS = '__ROOT_IDS__'.split(',');
var KEY_HASH = '__KEY_HASH__';
var API = 2;
/** 이번 요청이 다루는 폴더 하나. 요청마다 새로 정해져요. */
var ROOT = ROOT_IDS[0];
var FOLDER = 'application/vnd.google-apps.folder';
var FIELDS = 'id,name,mimeType,parents,md5Checksum,size,createdTime,modifiedTime,trashed';

function doGet() {
  return out_({ ok: false, app: 'drive-shelf', error: 'use_post' });
}

function doPost(e) {
  var req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return out_({ ok: false, error: 'bad_request' });
  }
  if (!auth_(req && req.key)) return out_({ ok: false, error: 'auth' });
  try {
    if (typeof Drive === 'undefined') return out_({ ok: false, error: 'no_drive_service' });
    // 폴더를 말하지 않는 예전 플러그인에는 첫 폴더를 줘요.
    if (req.root !== undefined) {
      if (ROOT_IDS.indexOf(req.root) < 0) return out_({ ok: false, error: 'unknown_root' });
      ROOT = req.root;
    }
    if (req.op === 'ping') return out_(ping_());
    if (!root_(ROOT)) return out_({ ok: false, error: 'root' });
    switch (req.op) {
      case 'list': return out_(list_());
      case 'gone': return out_(gone_(req));
      case 'get': return out_(get_(req));
      case 'put': return out_(locked_(function () { return put_(req); }));
      case 'move': return out_(locked_(function () { return move_(req); }));
      case 'trash': return out_(locked_(function () { return trash_(req); }));
    }
    return out_({ ok: false, error: 'bad_request' });
  } catch (err) {
    return out_({ ok: false, error: 'server', message: String((err && err.message) || err) });
  }
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function auth_(key) {
  if (typeof key !== 'string' || key.length < 32) return false;
  var d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, key, Utilities.Charset.UTF_8);
  var hex = d.map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
  var diff = hex.length ^ KEY_HASH.length;
  for (var i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ KEY_HASH.charCodeAt(i);
  return diff === 0;
}

function locked_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn(); } finally { lock.releaseLock(); }
}

function info_(f) {
  return {
    id: f.id, name: f.name, parent: (f.parents || [])[0], md5: f.md5Checksum || null,
    size: Number(f.size || 0), mime: f.mimeType, created: f.createdTime || ''
  };
}

/** 폴더의 이름. 휴지통에 있거나 찾을 수 없으면 null이에요. */
function root_(id) {
  var f;
  try {
    f = Drive.Files.get(id, { fields: 'id,name,mimeType,parents,trashed' });
  } catch (err) {
    if (missing_(err)) return null;
    throw err;
  }
  return f.trashed || f.mimeType !== FOLDER ? null : f;
}

/** 정한 폴더마다 이름을 알려 줘요. 한 폴더에 문제가 있어도 나머지는 그대로 알려 줘요. */
function ping_() {
  var folders = ROOT_IDS.map(function (id) {
    var f = root_(id);
    if (!f) return { id: id, error: 'root' };
    // 정한 폴더 안에 또 정한 폴더가 있으면 같은 파일을 두 번 맞추게 돼요.
    for (var i = 0; i < ROOT_IDS.length; i++) {
      ROOT = ROOT_IDS[i];
      inside_ = {};
      if (ROOT !== id && isInside_(f.parents)) return { id: id, name: f.name, error: 'nested' };
    }
    return { id: id, name: f.name };
  });
  var first = folders[0];
  if (first.error === 'root') {
    if (folders.length === 1) return { ok: false, error: 'root' };
    first.name = '';
  }
  return { ok: true, api: API, folder: first.name, folders: folders };
}

/** 폴더 층마다 한꺼번에 물어봐요. 폴더가 수백 개여도 호출 수가 적어요. */
function list_() {
  var folders = [], files = [], level = [ROOT], seen = {};
  seen[ROOT] = true;
  while (level.length) {
    var next = [];
    for (var i = 0; i < level.length; i += 40) {
      var q = 'trashed = false and (' + level.slice(i, i + 40).map(function (id) {
        return "'" + id + "' in parents";
      }).join(' or ') + ')';
      var token = null;
      do {
        var opt = { q: q, pageSize: 1000, fields: 'nextPageToken,incompleteSearch,files(' + FIELDS + ')' };
        if (token) opt.pageToken = token;
        var r = Drive.Files.list(opt);
        if (r.incompleteSearch) throw new Error('incomplete list');
        (r.files || []).forEach(function (f) {
          if (seen[f.id]) return;
          seen[f.id] = true;
          if (f.mimeType === FOLDER) {
            folders.push({ id: f.id, name: f.name, parent: f.parents[0], created: f.createdTime || '' });
            next.push(f.id);
          } else files.push(info_(f));
        });
        token = r.nextPageToken;
      } while (token);
    }
    level = next;
  }
  return { ok: true, root: ROOT, roots: ROOT_IDS, folders: folders, files: files };
}

/** 이 파일이나 폴더가 정말 ROOT 안에 있는지 위로 따라 올라가며 확인해요. */
var inside_ = {};
function isInside_(parents) {
  var id = (parents || [])[0], path = [];
  while (id) {
    if (id === ROOT || inside_[id]) {
      path.forEach(function (p) { inside_[p] = true; });
      return true;
    }
    if (path.length > 30) return false;
    path.push(id);
    var f;
    try { f = Drive.Files.get(id, { fields: 'id,parents,trashed' }); } catch (err) { return false; }
    if (f.trashed) return false;
    id = (f.parents || [])[0];
  }
  return false;
}

function missing_(err) {
  return /not found|찾을 수 없/i.test(String((err && err.message) || err));
}

function meta_(id) {
  var f;
  try {
    f = Drive.Files.get(String(id), { fields: FIELDS });
  } catch (err) {
    // 정말 없는 파일만 "없음"으로 봐요. 일시 오류를 삭제로 착각하면 안 돼요.
    if (missing_(err)) return null;
    throw err;
  }
  if (f.trashed || f.mimeType === FOLDER || !isInside_(f.parents)) return null;
  return f;
}

/** 목록에 안 보인 파일이 정말 지워지거나 옮겨졌는지 하나씩 다시 확인해요. */
function gone_(req) {
  return { ok: true, gone: (req.ids || []).slice(0, 200).filter(function (id) { return !meta_(id); }) };
}

function get_(req) {
  return {
    ok: true,
    files: (req.ids || []).slice(0, 50).map(function (id) {
      var f = meta_(id);
      if (!f || !f.md5Checksum) return { id: id, gone: true };
      var bytes = DriveApp.getFileById(f.id).getBlob().getBytes();
      return { id: id, md5: f.md5Checksum, b64: Utilities.base64Encode(bytes) };
    })
  };
}

function targetFolder_(req) {
  var parent = req.parent || ROOT;
  if (parent !== ROOT) {
    var p = Drive.Files.get(parent, { fields: 'id,mimeType,parents,trashed' });
    if (p.trashed || p.mimeType !== FOLDER || !isInside_(p.parents)) throw new Error('folder outside');
  }
  (req.dirs || []).forEach(function (name) {
    var hit = children_(parent, name).filter(function (f) { return f.mimeType === FOLDER; })[0];
    parent = hit ? hit.id : Drive.Files.create({ name: name, mimeType: FOLDER, parents: [parent] }, null, { fields: 'id' }).id;
  });
  return parent;
}

function children_(parent, name) {
  var q = "trashed = false and '" + parent + "' in parents and name = '" +
    name.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
  return (Drive.Files.list({ q: q, pageSize: 100, fields: 'files(' + FIELDS + ')' }).files || [])
    .filter(function (f) { return f.name === name; });
}

function put_(req) {
  var bytes = Utilities.base64Decode(req.b64), f;
  if (req.id) {
    f = meta_(req.id);
    if (!f) return { ok: true, gone: true };
    if (f.md5Checksum === req.md5) return { ok: true, file: info_(f) };
    if (f.md5Checksum !== req.expect) return { ok: true, conflict: true };
    f = Drive.Files.update({}, f.id, Utilities.newBlob(bytes, f.mimeType, f.name), { fields: FIELDS });
  } else {
    var parent = targetFolder_(req);
    var same = children_(parent, req.name).filter(function (x) { return x.mimeType !== FOLDER; });
    if (same.length) {
      var equal = same.filter(function (x) { return x.md5Checksum === req.md5; })[0];
      return equal ? { ok: true, file: info_(equal) } : { ok: true, exists: true };
    }
    f = Drive.Files.create({ name: req.name, parents: [parent], mimeType: req.mime },
      Utilities.newBlob(bytes, req.mime, req.name), { fields: FIELDS });
  }
  if (f.md5Checksum !== req.md5) return { ok: false, error: 'verify' };
  return { ok: true, file: info_(f) };
}

function move_(req) {
  var f = meta_(req.id);
  if (!f) return { ok: true, gone: true };
  var parent = targetFolder_(req), from = f.parents[0];
  if (from === parent && f.name === req.name) return { ok: true, file: info_(f) };
  var clash = children_(parent, req.name).filter(function (x) { return x.id !== f.id && x.mimeType !== FOLDER; });
  if (clash.length) return { ok: true, exists: true };
  var opt = { fields: FIELDS };
  if (from !== parent) { opt.addParents = parent; opt.removeParents = from; }
  return { ok: true, file: info_(Drive.Files.update({ name: req.name }, f.id, null, opt)) };
}

function trash_(req) {
  var f = meta_(req.id);
  if (!f) return { ok: true, gone: true };
  if (f.md5Checksum !== req.expect) return { ok: true, conflict: true };
  Drive.Files.update({ trashed: true }, f.id, null, { fields: 'id' });
  return { ok: true };
}

/* live-sync.js - makes a static HTML page multi-user live, backed by a Google Sheet.
 *
 * Config, set before this file loads:
 *   window.LIVE_SYNC_CONFIG = { api: '<apps script /exec url>', pollMs: 2500, doc: true };
 *
 * No secret goes in the page, and the editor code is never put in a URL:
 * reads are open GETs, and the code only ever travels inside a POST body.
 *
 * Two modes:
 *   doc mode (CFG.doc)   - one shared document: the host page exposes
 *                          window.LiveSyncGetDoc() and window.LiveSyncApply(doc),
 *                          and calls window.LiveSync.onLocalDoc(doc) when it changes.
 *   field mode (default) - every input/textarea/select/[contenteditable], keyed by
 *                          data-live, else id, else DOM path.
 */
(function () {
  var CFG = window.LIVE_SYNC_CONFIG || {};
  var API = CFG.api || '';
  var POLL_MS = CFG.pollMs || 2500;
  var DOC_MODE = !!CFG.doc;
  var DOC_KEY = CFG.docKey || 'doc';
  var CODE_KEY = 'liveSyncCode:' + location.pathname;
  var CLIENT_KEY = 'liveSyncClient:' + location.host;

  var clientId = '';
  try { clientId = localStorage.getItem(CLIENT_KEY) || ''; } catch (e) { clientId = ''; }
  if (!clientId) {
    clientId = 'c' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
    try { localStorage.setItem(CLIENT_KEY, clientId); } catch (e) {}
  }

  var code = '';
  try { code = localStorage.getItem(CODE_KEY) || ''; } catch (e) { code = ''; }

  var rev = 0, running = false, locked = false;
  var pending = {}, pushTimer = null, selfWriting = {}, byKey = {};
  var docJson = '', docTimer = null, lastSent = '', sentAt = 0, attempts = 0;

  function all(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }

  /* ---------- small UI ---------- */

  function pill(text, ok, clickable) {
    var el = document.getElementById('live-sync-status');
    if (!el) {
      el = document.createElement('div');
      el.id = 'live-sync-status';
      el.style.cssText = 'position:fixed;bottom:8px;left:8px;z-index:2147483647;' +
        'font:12px/1.8 system-ui,sans-serif;padding:3px 10px;border-radius:10px;color:#fff;opacity:.92';
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.style.background = ok ? 'rgba(20,110,60,.78)' : 'rgba(150,40,40,.82)';
    el.style.cursor = clickable ? 'pointer' : 'default';
    el.style.pointerEvents = clickable ? 'auto' : 'none';
    el.onclick = clickable ? askCode : null;
  }

  function pillDoc() {
    pill(code ? 'editing' : 'view only - click to edit', true, !code);
  }

  function saveCode(v) {
    code = v;
    try {
      if (v) localStorage.setItem(CODE_KEY, v);
      else localStorage.removeItem(CODE_KEY);
    } catch (e) {}
  }

  /* ---------- transport ---------- */

  function get(params) {
    return fetch(API + '?' + params, { method: 'GET', cache: 'no-store', redirect: 'follow' })
      .then(function (r) { return r.json(); });
  }

  // Writes carry the code in the body only. Apps Script answers a browser POST
  // with a redirect the page cannot read, so every write is confirmed by a read.
  function post(obj) {
    return fetch(API, {
      method: 'POST',
      mode: 'no-cors',
      cache: 'no-store',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(obj)
    });
  }

  function waitPing(timeoutMs) {
    var started = Date.now();
    return new Promise(function (resolve) {
      (function tick() {
        get('action=pings&client=' + encodeURIComponent(clientId)).then(function (d) {
          if (d && d.ok && d.found) return resolve(true);
          if (Date.now() - started > timeoutMs) return resolve(false);
          setTimeout(tick, 900);
        }).catch(function () {
          if (Date.now() - started > timeoutMs) return resolve(false);
          setTimeout(tick, 900);
        });
      })();
    });
  }

  function verifyCode(candidate, timeoutMs) {
    return post({ action: 'check', code: candidate, client: clientId })
      .then(function () { return waitPing(timeoutMs); });
  }

  function askCode() {
    var entered = window.prompt('Editor code for this page:');
    if (!entered) return;
    var candidate = entered.trim();
    pill('checking the code...', true, false);
    verifyCode(candidate, 9000).then(function (ok) {
      if (ok) {
        saveCode(candidate);
        lockFields(false);
        pillDoc();
        if (DOC_MODE && !docJson) seedDoc();
      } else {
        window.alert('That code was not accepted.');
        pillDoc();
      }
    }).catch(function () { pill('could not reach the server', false, false); });
  }

  function lockFields(on) {
    locked = on;
    if (DOC_MODE) return;   // the host page owns its own controls in doc mode
    fields().forEach(function (el) {
      var t = (el.tagName || '').toLowerCase();
      if (t === 'input' || t === 'textarea') {
        if (on) {
          if (!el.hasAttribute('data-live-was-readonly')) {
            el.setAttribute('data-live-was-readonly', el.readOnly ? '1' : '0');
          }
          el.readOnly = true;
        } else if (el.getAttribute('data-live-was-readonly') === '0') {
          el.readOnly = false;
        }
      } else {
        el.style.pointerEvents = on ? 'none' : '';
        el.style.opacity = on ? '0.8' : '';
      }
    });
  }

  /* ---------- field mode ---------- */

  function keyFor(el) {
    if (el.getAttribute('data-live')) return el.getAttribute('data-live');
    if (el.id) return 'id:' + el.id;
    var path = [], node = el;
    while (node && node.nodeType === 1 && node !== document.body) {
      var i = 1, sib = node;
      while ((sib = sib.previousElementSibling)) {
        if (sib.tagName === node.tagName) i++;
      }
      path.unshift(node.tagName.toLowerCase() + ':' + i);
      node = node.parentElement;
    }
    return 'p:' + path.join('/');
  }

  function fields() {
    var marked = all('[data-live]');
    var els = marked.length ? marked : all('input, textarea, select, [contenteditable="true"]');
    return els.filter(function (el) {
      var t = (el.type || '').toLowerCase();
      return !(t === 'password' || t === 'file' || t === 'submit' || t === 'button');
    });
  }

  function readValue(el) {
    if (el.getAttribute('contenteditable') === 'true') return el.innerHTML;
    var t = (el.type || '').toLowerCase();
    if (t === 'checkbox' || t === 'radio') return el.checked ? '1' : '0';
    return el.value;
  }

  function writeValue(el, v) {
    if (el.getAttribute('contenteditable') === 'true') {
      if (el.innerHTML !== v) el.innerHTML = v;
      return;
    }
    var t = (el.type || '').toLowerCase();
    if (t === 'checkbox' || t === 'radio') { el.checked = (v === '1'); return; }
    if (el.value !== v) el.value = v;
  }

  function indexFields() {
    byKey = {};
    fields().forEach(function (el) {
      var k = keyFor(el);
      if (!byKey[k]) byKey[k] = el;
      el.addEventListener('input', onEdit);
      el.addEventListener('change', onEdit);
    });
  }

  function onEdit(ev) {
    if (locked || !code) return;
    var el = ev.target;
    var k = keyFor(el);
    if (selfWriting[k]) return;
    pending[k] = readValue(el);
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(flush, 350);
  }

  function flush() {
    pushTimer = null;
    var keys = Object.keys(pending);
    if (!keys.length || !code) return Promise.resolve();
    var changes = keys.map(function (k) { return { k: k, v: pending[k] }; });
    keys.forEach(function (k) { delete pending[k]; });
    return post({ action: 'push', code: code, client: clientId, changes: changes })
      .then(function () { pillDoc(); })
      .catch(function () { pill('offline', false, false); });
  }

  /* ---------- doc mode ---------- */

  function currentDoc() {
    if (typeof window.LiveSyncGetDoc !== 'function') return null;
    try { return JSON.stringify(window.LiveSyncGetDoc()); } catch (e) { return null; }
  }

  function applyDoc(json) {
    if (typeof window.LiveSyncApply !== 'function') return false;
    try {
      window.LiveSyncApply(JSON.parse(json));
      docJson = json;
      return true;
    } catch (e) { return false; }
  }

  function seedDoc() {
    var cur = currentDoc();
    if (cur) { lastSent = cur; docJson = cur; attempts = 0; sendDoc(cur); }
  }

  function onLocalDoc() {
    if (!DOC_MODE) return;
    if (!code) {
      pill('view only - changes are not saved, click to edit', true, true);
      return;
    }
    if (docTimer) clearTimeout(docTimer);
    docTimer = setTimeout(function () {
      docTimer = null;
      var cur = currentDoc();
      if (!cur || cur === lastSent) return;
      lastSent = cur;
      attempts = 0;
      sendDoc(cur);
    }, 700);
  }

  function sendDoc(json) {
    sentAt = Date.now();
    attempts++;
    post({ action: 'push', code: code, client: clientId, changes: [{ k: DOC_KEY, v: json }] })
      .catch(function () { pill('offline', false, false); });
    setTimeout(function () { if (running) pull().catch(function () {}); }, 1200);
  }

  function checkDoc(json) {
    if (json === lastSent) {          // our own write landed
      docJson = json;
      attempts = 0;
      pillDoc();
      return;
    }
    if (code && json === docJson) return;
    docJson = json;
    if (applyDoc(json)) pillDoc();
  }

  /* ---------- loop ---------- */

  function applyFields(list) {
    var active = document.activeElement;
    list.forEach(function (c) {
      if (c.rev > rev) rev = c.rev;
      var el = byKey[c.k];
      if (!el || el === active) return;
      selfWriting[c.k] = true;
      try { writeValue(el, c.v == null ? '' : String(c.v)); } finally { selfWriting[c.k] = false; }
    });
  }

  function handle(changes) {
    var docChange = null, rest = [];
    changes.forEach(function (c) {
      if (c.rev > rev) rev = c.rev;
      if (DOC_MODE && c.k === DOC_KEY) docChange = c;
      else rest.push(c);
    });
    if (DOC_MODE && docChange) checkDoc(String(docChange.v == null ? '' : docChange.v));
    if (rest.length) applyFields(rest);
  }

  function pull() {
    return get('action=pull&since=' + rev).then(function (d) {
      if (!d || !d.ok) throw new Error('pull failed');
      handle(d.changes || []);
      if (typeof d.rev === 'number' && d.rev > rev) rev = d.rev;
      if (DOC_MODE && code && lastSent && docJson !== lastSent && Date.now() - sentAt > 6000) {
        if (attempts < 3) sendDoc(lastSent);
        else pill('save failed', false, false);
      }
      return d;
    });
  }

  function loop() {
    if (!running) return;
    var started = Date.now();
    pull()
      .then(function () { if (!DOC_MODE && Object.keys(pending).length) return flush(); })
      .catch(function () { pill('offline', false, false); })
      .then(function () { setTimeout(loop, Math.max(400, POLL_MS - (Date.now() - started))); });
  }

  function start() {
    if (!API) { pill('not configured', false, false); return; }
    if (!DOC_MODE) { indexFields(); lockFields(!code); }

    var ready = code
      ? verifyCode(code, 7000).then(function (ok) {
          if (!ok) { saveCode(''); lockFields(true); }
        }).catch(function () {})
      : Promise.resolve();

    ready.then(function () { return get('action=all'); }).then(function (d) {
      var rows = (d && d.ok && d.changes) ? d.changes : [];
      if (typeof d.rev === 'number' && d.rev > rev) rev = d.rev;
      if (DOC_MODE) {
        var row = null;
        rows.forEach(function (c) { if (c.k === DOC_KEY) row = c; });
        if (row) {
          var json = String(row.v == null ? '' : row.v);
          docJson = json;
          if (applyDoc(json)) pillDoc();
          else setTimeout(function () { if (applyDoc(json)) pillDoc(); }, 600);
        } else if (code) {
          seedDoc();
          pillDoc();
        } else {
          pillDoc();
        }
      } else {
        applyFields(rows);
        pillDoc();
      }
      running = true;
      loop();
    }).catch(function () {
      running = true;
      pill('offline', false, false);
      loop();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();

  window.LiveSync = {
    pull: pull,
    flush: flush,
    onLocalDoc: onLocalDoc,
    rev: function () { return rev; },
    editing: function () { return !!code; },
    askCode: askCode
  };
})();

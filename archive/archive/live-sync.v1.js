/* live-sync.js - makes a static HTML page multi-user live, backed by a Google Sheet.
 *
 * Config, set before this file loads:
 *   window.LIVE_SYNC_CONFIG = { api: '<apps script /exec url>', pollMs: 2500, doc: true };
 *
 * No secret goes in the page. Reads are open; writing needs the editor code,
 * which the editor types once and this browser remembers.
 *
 * Two modes:
 *   doc mode (CFG.doc)  - one shared document: the host page exposes
 *                         window.LiveSyncGetDoc() and window.LiveSyncApply(doc),
 *                         and calls window.LiveSync.onLocalDoc(doc) whenever it changes.
 *   field mode (default) - every input/textarea/select/[contenteditable], keyed by
 *                         data-live, else id, else DOM path.
 */
(function () {
  var CFG = window.LIVE_SYNC_CONFIG || {};
  var API = CFG.api || '';
  var POLL_MS = CFG.pollMs || 2500;
  var DOC_MODE = !!CFG.doc;
  var DOC_KEY = CFG.docKey || 'doc';
  var MAX_VALUE = 3500;            // GET query strings are limited (field mode only)
  var CODE_KEY = 'liveSyncCode:' + location.pathname;
  var CLIENT = 'c' + Math.random().toString(36).slice(2, 10);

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

  function askCode() {
    var entered = window.prompt('Editor code for this page:');
    if (!entered) return;
    get('action=check&code=' + encodeURIComponent(entered.trim())).then(function (d) {
      if (d && d.editor) {
        code = entered.trim();
        try { localStorage.setItem(CODE_KEY, code); } catch (e) {}
        lockFields(false);
        pill('editing', true, false);
        if (DOC_MODE && !docJson) seedDoc();
      } else {
        window.alert('That code was not accepted.');
      }
    }).catch(function () { window.alert('Could not reach the server.'); });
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

  /* ---------- transport ---------- */

  function get(params) {
    return fetch(API + '?' + params, { method: 'GET', cache: 'no-store', redirect: 'follow' })
      .then(function (r) { return r.json(); });
  }

  // The document is far larger than a GET query allows, so writes go by POST.
  // Apps Script answers a browser POST with a redirect the page cannot read,
  // so the write is fire-and-forget and confirmed by the next pull.
  function post(changes) {
    var body = JSON.stringify({ code: code, client: CLIENT, changes: changes });
    return fetch(API, {
      method: 'POST',
      mode: 'no-cors',
      cache: 'no-store',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: body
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
    var v = readValue(el);
    if (v.length > MAX_VALUE) v = v.slice(0, MAX_VALUE);
    pending[k] = v;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(flush, 350);
  }

  function flush() {
    pushTimer = null;
    var keys = Object.keys(pending);
    if (!keys.length || !code) return Promise.resolve();
    var batch = keys.map(function (k) { return [k, pending[k]]; });
    keys.forEach(function (k) { delete pending[k]; });

    var chain = Promise.resolve();
    batch.forEach(function (pair) {
      chain = chain.then(function () {
        return get('action=push&client=' + CLIENT + '&code=' + encodeURIComponent(code) +
                   '&k=' + encodeURIComponent(pair[0]) + '&v=' + encodeURIComponent(pair[1]))
          .then(function (d) {
            if (d && d.ok) { if (d.rev > rev) rev = d.rev; pill('editing', true, false); }
            else if (d && d.error === 'code') {
              try { localStorage.removeItem(CODE_KEY); } catch (e) {}
              code = '';
              lockFields(true);
              pill('view only - click to edit', true, true);
            } else pill('save failed', false, false);
          })
          .catch(function () { pending[pair[0]] = pair[1]; pill('offline', false, false); });
      });
    });
    return chain;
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
    if (!DOC_MODE || !code) return;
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
    post([{ k: DOC_KEY, v: json }]).catch(function () { pill('offline', false, false); });
    // confirm shortly afterwards; if the sheet still disagrees, the poll retries
    setTimeout(function () { if (running) pull().catch(function () {}); }, 1200);
  }

  function checkDoc(json) {
    // called from pull when the sheet's doc differs from what we last saw
    if (json === lastSent) {          // our own write landed
      docJson = json;
      attempts = 0;
      pill('editing', true, false);
      return;
    }
    if (code && json === docJson) return;
    docJson = json;
    if (applyDoc(json)) {
      if (!locked) pill('editing', true, false);
      else pill('view only - click to edit', true, true);
    }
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
    var docChange = null;
    var rest = [];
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
      // a doc write that never landed: retry once, then say so
      if (DOC_MODE && code && lastSent && docJson !== lastSent && Date.now() - sentAt > 6000) {
        if (attempts < 3) sendDoc(lastSent);
        else pill('save failed - check the code', false, false);
      }
      return d;
    });
  }

  function loop() {
    if (!running) return;
    var started = Date.now();
    pull()
      .then(function () {
        if (!DOC_MODE && Object.keys(pending).length) return flush();
      })
      .catch(function () { pill('offline', false, false); })
      .then(function () {
        setTimeout(loop, Math.max(400, POLL_MS - (Date.now() - started)));
      });
  }

  function start() {
    if (!API) { pill('not configured', false, false); return; }
    if (!DOC_MODE) { indexFields(); lockFields(!code); }

    var ready = code
      ? get('action=check&code=' + encodeURIComponent(code)).then(function (d) {
          if (!d || !d.editor) {
            code = '';
            try { localStorage.removeItem(CODE_KEY); } catch (e) {}
            if (!DOC_MODE) lockFields(true);
          }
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
          if (applyDoc(json)) {
            pill(locked ? 'view only - click to edit' : 'editing', true, locked);
          } else {
            setTimeout(function () { if (applyDoc(json)) pill(locked ? 'view only - click to edit' : 'editing', true, locked); }, 600);
          }
        } else if (code) {
          seedDoc();
          pill('editing', true, false);
        } else {
          pill('view only - click to edit', true, true);
        }
      } else {
        applyFields(rows);
        pill(locked ? 'view only - click to edit' : 'editing', true, locked);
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
    set: function (key, value) { pending[key] = String(value); return flush(); },
    rev: function () { return rev; },
    editing: function () { return !!code; },
    askCode: askCode
  };
})();

// Preview shim, loaded first into every page shown on the shelf. The preview runs in a sandbox
// with no origin, no network and no storage, so the parts of the `hatch` API that need the
// desktop runtime answer with a clear message instead of breaking the page.
(function () {
  'use strict';
  // Trusted Types, enforced by the browser itself (require-trusted-types-for 'script' in the
  // response's CSP): every place a string becomes markup or script goes through the policies
  // created here, first, before any page code runs. The page cannot create its own policies
  // (the CSP allows only these two names, once each), cannot reach the raw one, and cannot
  // change how the browser calls them. Markup that could build a child document or a hidden
  // shadow root is refused outright, by its text: no parsing trick can make the parser build
  // an iframe, a srcdoc or a shadow root out of text that does not spell them.
  var TT = window.trustedTypes;
  if (!TT || !TT.createPolicy) { document.documentElement.textContent = 'This browser cannot show shelf previews safely. Install the app to run it.'; return; }
  // The default policy runs whenever page code writes markup, so it uses nothing the page
  // could replace later: only functions captured right now, and a plain scanner, no RegExp.
  var applyF = Reflect.apply;
  var charCodeAt = String.prototype.charCodeAt;
  var lowerAt = function (v, i) { var c = applyF(charCodeAt, v, [i]); return c >= 65 && c <= 90 ? c + 32 : c; };
  var startsAt = function (v, i, word) {
    if (i + word.length > v.length) return false;
    for (var k = 0; k < word.length; k++) if (lowerAt(v, i + k) !== applyF(charCodeAt, word, [k])) return false;
    return true;
  };
  var isSpace = function (c) { return c === 32 || c === 9 || c === 10 || c === 12 || c === 13 || c === 47; };
  var risky = function (v) {
    for (var i = 0; i < v.length; i++) {
      if (startsAt(v, i, 'srcdoc') || startsAt(v, i, 'shadowroot')) return true;
      if (applyF(charCodeAt, v, [i]) === 60) {
        var j = i + 1;
        while (j < v.length && isSpace(applyF(charCodeAt, v, [j]))) j++;
        if (startsAt(v, j, 'iframe') || startsAt(v, j, 'frame') || startsAt(v, j, 'object') || startsAt(v, j, 'embed') ||
            startsAt(v, j, 'fencedframe') || startsAt(v, j, 'portal') || startsAt(v, j, 'link')) return true;
      }
    }
    return false;
  };
  var Refuse = TypeError;
  var raw = TT.createPolicy('deskhatch-raw', {
    createHTML: function (v) { return v; }, createScript: function (v) { return v; }, createScriptURL: function (v) { return v; },
  });
  TT.createPolicy('default', {
    createHTML: function (v, type, sink) {
      if (typeof v !== 'string' || typeof sink !== 'string' || risky(sink) || risky(v)) {
        throw new Refuse('The shelf preview does not allow frames or shadow roots in written markup.');
      }
      return v;
    },
    createScript: function (v) { return v; },
    createScriptURL: function (v) { return v; },
  });
  function memoryStorage() {
    var data = {};
    return {
      get length() { return Object.keys(data).length; },
      key: function (i) { return Object.keys(data)[i] || null; },
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
      setItem: function (k, v) { data[String(k)] = String(v); },
      removeItem: function (k) { delete data[k]; },
      clear: function () { data = {}; },
    };
  }
  ['localStorage', 'sessionStorage'].forEach(function (name) {
    try { window[name].length; } catch (_) {
      try { Object.defineProperty(window, name, { value: memoryStorage(), configurable: true }); } catch (_) {}
    }
  });

  // WebRTC is the one way out that the content-security-policy does not cover in browsers
  // today, so the preview takes it away: from this window, and from every frame the page
  // makes, because a fresh frame would hand back fresh constructors.
  var RTC = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'RTCDataChannel',
    'RTCIceCandidate', 'RTCSessionDescription', 'RTCRtpSender', 'RTCRtpReceiver', 'RTCRtpTransceiver'];
  function strip(w) {
    if (!w) return w;
    RTC.forEach(function (name) {
      try { Object.defineProperty(w, name, { value: undefined, writable: false, configurable: false }); } catch (_) {
        try { delete w[name]; w[name] = undefined; } catch (_) {}
      }
    });
    try {
      if (w.navigator && w.navigator.mediaDevices) {
        Object.defineProperty(w.navigator, 'mediaDevices', { value: undefined, configurable: false });
      }
    } catch (_) {}
    return w;
  }
  strip(window);
  // Frames from any URL are refused by the content-security-policy, and child windows get
  // origins of their own. The exception is srcdoc, a child document written inline, which
  // would run without this shim. The preview does not support srcdoc at all: it is dropped
  // however it is set, in the document and in every shadow root, closed ones included.
  // Everything below uses functions captured now, so a page that rewrites built-in
  // prototypes later cannot change what the shim does.
  try {
    var apply = Reflect.apply;
    var EP = Element.prototype;
    var removeAttr = EP.removeAttribute;
    var setA = EP.setAttribute;
    var setANS = EP.setAttributeNS;
    var setNode = EP.setAttributeNode;
    var setNodeNS = EP.setAttributeNodeNS;
    var attachShadow = EP.attachShadow;
    var qsa = EP.querySelectorAll;
    var dqsa = Document.prototype.querySelectorAll;
    var sfqsa = DocumentFragment.prototype.querySelectorAll;
    var toLower = String.prototype.toLowerCase;
    var attrName = Object.getOwnPropertyDescriptor(Attr.prototype, 'name').get;
    var nodeType = Object.getOwnPropertyDescriptor(Node.prototype, 'nodeType').get;
    var MO = MutationObserver;
    var observe = MO.prototype.observe;
    var MR = MutationRecord.prototype;
    var recType = Object.getOwnPropertyDescriptor(MR, 'type').get;
    var recTarget = Object.getOwnPropertyDescriptor(MR, 'target').get;
    var recAdded = Object.getOwnPropertyDescriptor(MR, 'addedNodes').get;
    var listLen = Object.getOwnPropertyDescriptor(NodeList.prototype, 'length').get;
    var listItem = NodeList.prototype.item;
    var isSrcdoc = function (n) { try { return apply(toLower, String(n), []).split(':').pop() === 'srcdoc'; } catch (_) { return true; } };

    Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', { get: function () { return ''; }, set: function () {}, configurable: false });
    Object.defineProperty(EP, 'setAttribute', { value: function (n, v) { if (isSrcdoc(n)) return; return apply(setA, this, [n, v]); }, configurable: false, writable: false });
    Object.defineProperty(EP, 'setAttributeNS', { value: function (ns, n, v) { if (isSrcdoc(n)) return; return apply(setANS, this, [ns, n, v]); }, configurable: false, writable: false });
    Object.defineProperty(EP, 'setAttributeNode', { value: function (a) { if (isSrcdoc(apply(attrName, a, []))) return null; return apply(setNode, this, [a]); }, configurable: false, writable: false });
    Object.defineProperty(EP, 'setAttributeNodeNS', { value: function (a) { if (isSrcdoc(apply(attrName, a, []))) return null; return apply(setNodeNS, this, [a]); }, configurable: false, writable: false });

    var scrub = function (node) {
      var t;
      try { t = apply(nodeType, node, []); } catch (_) { return; }
      if (t === 1) apply(removeAttr, node, ['srcdoc']);
      var q = t === 1 ? qsa : t === 9 ? dqsa : t === 11 ? sfqsa : null;
      if (!q) return;
      var list = apply(q, node, ['iframe[srcdoc]']);
      var n = apply(listLen, list, []);
      for (var i = 0; i < n; i++) apply(removeAttr, apply(listItem, list, [i]), ['srcdoc']);
    };
    var watch = function (root) {
      apply(observe, new MO(function (records) {
        for (var i = 0; i < records.length; i++) {
          var r = records[i];
          if (apply(recType, r, []) === 'attributes') { apply(removeAttr, apply(recTarget, r, []), ['srcdoc']); continue; }
          var added = apply(recAdded, r, []);
          var n = apply(listLen, added, []);
          for (var j = 0; j < n; j++) scrub(apply(listItem, added, [j]));
        }
      }), [root, { childList: true, subtree: true, attributes: true, attributeFilter: ['srcdoc'] }]);
    };
    watch(document);
    Object.defineProperty(EP, 'attachShadow', {
      value: function (o) { var root = apply(attachShadow, this, [o]); watch(root); return root; },
      configurable: false, writable: false,
    });
    // Ways to parse markup with declarative shadow roots, which attachShadow never sees.
    ['setHTMLUnsafe'].forEach(function (k) {
      [Element.prototype, ShadowRoot.prototype].forEach(function (pr) {
        if (pr[k]) Object.defineProperty(pr, k, { value: undefined, configurable: false, writable: false });
      });
    });
    if (Document.parseHTMLUnsafe) Object.defineProperty(Document, 'parseHTMLUnsafe', { value: undefined, configurable: false, writable: false });
  } catch (_) {}

  var NEEDS = 'Install the app with deskhatch to use this: the shelf preview has no model, files or notifications.';
  var no = function () { return Promise.reject(NEEDS); };
  var ok = function () { return Promise.resolve(); };
  var store = {};
  var app = { id: 'preview', name: document.title || 'Preview', version: '0', permissions: 'web', platform: 'preview',
    llm: { provider: null, model: null, endpoint: null, has_key: false }, hotkeys: {}, dev: false, preview: true };
  var hatch = {
    ready: Promise.resolve(app),
    app: app,
    llm: { chat: no, chatFull: no, models: function () { return Promise.resolve([]); } },
    store: {
      get: function (k) { return Promise.resolve(Object.prototype.hasOwnProperty.call(store, k) ? JSON.parse(store[k]) : null); },
      set: function (k, v) { store[k] = JSON.stringify(v); return Promise.resolve(); },
      remove: function (k) { delete store[k]; return Promise.resolve(); },
      all: function () { var o = {}; Object.keys(store).forEach(function (k) { o[k] = JSON.parse(store[k]); }); return Promise.resolve(o); },
    },
    notify: no, openUrl: no,
    fs: { pickFolder: no, pickFile: no, grants: function () { return Promise.resolve([]); }, list: no, readText: no, writeText: no, exists: no, mkdir: no, remove: no },
    window: {
      setTitle: function (t) { document.title = t; return ok(); },
      minimize: ok, hide: ok, show: ok, toggle: ok, setAlwaysOnTop: ok,
    },
    on: function () {},
    about: ok, quit: ok,
  };
  window.hatch = hatch;
  window.llm = hatch.llm;

  // --- Boot the app page --------------------------------------------------------------------
  // The server sends a small page: the app's HTML as data, then this script. Scripts run only
  // with that response's nonce, so nothing in the app's markup runs by itself: not its
  // scripts, not javascript: URLs, not documents written inline into child frames. Here the
  // browser's own parser reads the app's HTML; the shim then runs, in order, exactly the
  // elements the parser made into scripts, and turns inline on* handlers into properties.
  // A parsing surprise can break an app; it cannot give unshimmed code a way to run.
  var me = document.currentScript;
  var nonce = me && me.nonce;
  var dataEl = document.getElementById('__deskhatch_page');
  if (!nonce || !dataEl) return;
  // The nonce is on one element only, this script, where the browser has already hidden it.
  // The app's scripts are started by the shim and admitted by 'strict-dynamic', without the
  // nonce, so page code never sees it: a child document the page might somehow build could
  // not run a single script. The getters below are a second guard.
  [window.HTMLElement, window.SVGElement, window.MathMLElement].forEach(function (C) {
    if (!C) return;
    try { Object.defineProperty(C.prototype, 'nonce', { get: function () { return ''; }, set: function () {}, configurable: false }); } catch (_) {}
  });
  (function () {
    var getA = Element.prototype.getAttribute;
    var getANS = Element.prototype.getAttributeNS;
    var isNonce = function (n) { return String(n).toLowerCase() === 'nonce'; };
    Object.defineProperty(Element.prototype, 'getAttribute', { value: function (n) { return isNonce(n) ? (Reflect.apply(getA, this, [n]) === null ? null : '') : Reflect.apply(getA, this, [n]); }, configurable: false, writable: false });
    Object.defineProperty(Element.prototype, 'getAttributeNS', { value: function (ns, n) { return isNonce(n) ? '' : Reflect.apply(getANS, this, [ns, n]); }, configurable: false, writable: false });
  })();
  // The CSP text, which holds the nonce, is otherwise readable from violation events.
  if (window.SecurityPolicyViolationEvent) {
    ['originalPolicy', 'sample', 'blockedURI', 'documentURI', 'sourceFile'].forEach(function (k) {
      try { Object.defineProperty(SecurityPolicyViolationEvent.prototype, k, { get: function () { return ''; }, configurable: false }); } catch (_) {}
    });
  }
  // XSLT builds elements and attributes from a stylesheet, outside the markup sinks that
  // Trusted Types guard; the preview has no use for it.
  if (window.XSLTProcessor) try { Object.defineProperty(window, 'XSLTProcessor', { value: undefined, configurable: false, writable: false }); } catch (_) {}
  if (window.ReportingObserver) try { Object.defineProperty(window, 'ReportingObserver', { value: undefined, configurable: false, writable: false }); } catch (_) {}
  // The main parser builds declarative shadow roots that no observer can see; the page may
  // not call it again. Other APIs that parse with shadow roots are removed too.
  var refuse = function () { throw new Error('document.open and document.write are not available in the shelf preview'); };
  ['open', 'write', 'writeln'].forEach(function (k) {
    try { Object.defineProperty(Document.prototype, k, { value: refuse, configurable: false, writable: false }); } catch (_) {}
    try { Object.defineProperty(document, k, { value: refuse, configurable: false, writable: false }); } catch (_) {}
  });
  ['setHTML', 'setHTMLUnsafe'].forEach(function (k) {
    [Element.prototype, window.ShadowRoot && ShadowRoot.prototype].forEach(function (pr) {
      if (pr && k in pr) try { Object.defineProperty(pr, k, { value: undefined, configurable: false, writable: false }); } catch (_) {}
    });
  });
  ['parseHTML', 'parseHTMLUnsafe'].forEach(function (k) {
    if (k in Document) try { Object.defineProperty(Document, k, { value: undefined, configurable: false, writable: false }); } catch (_) {}
  });
  var source = JSON.parse(dataEl.textContent);
  var start = function () { try { boot(source, nonce); } catch (e) { console.error(e); } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();

  function boot(html, nonce) {
    var doc = new DOMParser().parseFromString(raw.createHTML(html), 'text/html');
    var handlers = [];
    var all = doc.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var drop = [];
      for (var j = 0; j < el.attributes.length; j++) {
        var a = el.attributes[j];
        var n = a.name.toLowerCase();
        if (n === 'srcdoc' || n === 'shadowrootmode' || n === 'shadowroot' || n === 'nonce') drop.push(a.name);
        else if (n.length > 2 && n.slice(0, 2) === 'on') { handlers.push([el, n, a.value]); drop.push(a.name); }
      }
      for (var k = 0; k < drop.length; k++) el.removeAttribute(drop[k]);
    }
    // Resource hints reach DNS and servers outside the content-security-policy.
    [].slice.call(doc.querySelectorAll('link[rel]')).forEach(function (l) {
      if (/dns-prefetch|preconnect|prefetch|prerender/i.test(l.getAttribute('rel'))) l.remove();
    });
    [].slice.call(doc.querySelectorAll('script[type=speculationrules]')).forEach(function (x) { x.remove(); });
    // Inline handlers, compiled in this window, where the shim is already in force.
    var windowEvents = /^on(load|unload|beforeunload|hashchange|popstate|resize|message|storage|online|offline|pageshow|pagehide|error|focus|blur)$/;
    var compiled = handlers.map(function (h) {
      try { return [h[0], h[1], new Function('event', h[2])]; } catch (e) { console.error(e); return null; }
    });
    var root = document.importNode(doc.documentElement, true);
    document.replaceChild(root, document.documentElement);
    // importNode keeps element order, so walk both trees together to find the copies.
    var srcAll = doc.documentElement.querySelectorAll('*');
    var dstAll = root.querySelectorAll('*');
    var copyOf = new Map();
    copyOf.set(doc.documentElement, root);
    for (var m = 0; m < srcAll.length; m++) copyOf.set(srcAll[m], dstAll[m]);
    compiled.forEach(function (c) {
      if (!c) return;
      var target = copyOf.get(c[0]);
      if (!target) return;
      if ((target.tagName === 'BODY' || target.tagName === 'FRAMESET') && windowEvents.test(c[1])) window[c[1]] = c[2];
      else target[c[1]] = c[2];
    });
    // Imported scripts never run by themselves; run each one now, in document order, waiting
    // for external ones as the parser would.
    var scripts = [].slice.call(root.querySelectorAll('script'));
    var next = function (i) {
      if (i >= scripts.length) {
        document.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true }));
        // The bootstrap's own load event has not fired yet if the page is still loading;
        // then that one reaches the app's handlers, and a second one would run them twice.
        if (document.readyState === 'complete') window.dispatchEvent(new Event('load'));
        return;
      }
      var old = scripts[i];
      var s = document.createElement('script');
      for (var a = 0; a < old.attributes.length; a++) {
        var an = old.attributes[a].name, av = old.attributes[a].value;
        s.setAttribute(an, an.toLowerCase() === 'src' ? raw.createScriptURL(av) : av);
      }
      s.text = raw.createScript(old.text);
      var external = s.hasAttribute('src') && !s.hasAttribute('async') && s.type !== 'module';
      if (external) {
        s.async = false;
        s.onload = s.onerror = function () { next(i + 1); };
        old.parentNode.replaceChild(s, old);
      } else {
        old.parentNode.replaceChild(s, old);
        next(i + 1);
      }
    };
    next(0);
  }
})();

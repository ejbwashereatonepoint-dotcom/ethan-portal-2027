/* ETHAN PROXY v4 — in-page bridge. Injected inline into every proxied document. */
(function () {
  if (window.__ethanProxy) return;
  window.__ethanProxy = true;

  var PREFIX = window.__EP_PREFIX || "/p/";
  var PAGE = window.__EP_PAGE || location.href;

  function isSpecial(u) {
    return /^(data:|blob:|javascript:|mailto:|tel:|sms:|about:|chrome:|file:)/i.test(u);
  }

  function abs(u) {
    if (u === undefined || u === null) return u;
    u = String(u);
    if (!u) return u;
    if (u.charAt(0) === "#" || isSpecial(u)) return u;
    if (u.indexOf(PREFIX) === 0) return u;
    try {
      var a = new URL(u, PAGE);
      if (a.protocol !== "http:" && a.protocol !== "https:") return u;
      return PREFIX + a.protocol.slice(0, -1) + "/" + a.host + (a.pathname || "/") + (a.search || "") + (a.hash || "");
    } catch (e) { return u; }
  }

  function wsUrl(u) {
    var a;
    try { a = new URL(String(u), PAGE); } catch (e) { return u; }
    var proto = a.protocol;
    if (proto === "http:") proto = "ws:";
    else if (proto === "https:") proto = "wss:";
    if (proto !== "ws:" && proto !== "wss:") return u;
    var s = location.protocol === "https:" ? "wss:" : "ws:";
    return s + "//" + location.host + "/ws/" + proto.replace(":", "") + "/" + a.host +
      (a.pathname || "/") + (a.search || "");
  }

  function unwrap(u) {
    u = String(u || "");
    var i = u.indexOf(PREFIX);
    if (i === 0) {
      var rest = u.slice(PREFIX.length);
      var m = rest.match(/^(https?)\/([^\/]+)(\/.*)?$/i);
      if (m) return m[1] + "://" + m[2] + (m[3] || "/");
    }
    return u;
  }

  window.__ethanAbs = abs;
  window.__ethanUnwrap = unwrap;

  /* ---- fetch ---- */
  var _fetch = window.fetch;
  if (_fetch) {
    window.fetch = function (input, init) {
      try {
        if (typeof input === "string") input = abs(input);
        else if (input && typeof Request !== "undefined" && input instanceof Request) {
          input = new Request(abs(input.url), input);
        }
      } catch (e) {}
      return _fetch.call(this, input, init);
    };
  }

  /* ---- XHR ---- */
  try {
    var _open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      try { arguments[1] = abs(url); } catch (e) {}
      return _open.apply(this, arguments);
    };
  } catch (e) {}

  /* ---- sendBeacon ---- */
  try {
    if (navigator.sendBeacon) {
      var _beacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (url, data) { return _beacon(abs(url), data); };
    }
  } catch (e) {}

  /* ---- EventSource ---- */
  try {
    var _ES = window.EventSource;
    if (_ES) {
      window.EventSource = function (url, config) { return new _ES(abs(url), config); };
      window.EventSource.prototype = _ES.prototype;
    }
  } catch (e) {}

  /* ---- WebSocket (tunnelled through /ws) ---- */
  try {
    var _WS = window.WebSocket;
    if (_WS) {
      var WrappedWS = function (url, protocols) {
        var target = wsUrl(url);
        return protocols !== undefined ? new _WS(target, protocols) : new _WS(target);
      };
      WrappedWS.prototype = _WS.prototype;
      ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (k) {
        try { WrappedWS[k] = _WS[k]; } catch (e) {}
      });
      window.WebSocket = WrappedWS;
    }
  } catch (e) {}

  /* ---- Workers ---- */
  try {
    var _Worker = window.Worker;
    if (_Worker) {
      window.Worker = function (url, opts) { return new _Worker(abs(url), opts); };
      window.Worker.prototype = _Worker.prototype;
    }
  } catch (e) {}
  try {
    var _Shared = window.SharedWorker;
    if (_Shared) {
      window.SharedWorker = function (url, opts) { return new _Shared(abs(url), opts); };
      window.SharedWorker.prototype = _Shared.prototype;
    }
  } catch (e) {}
  try {
    var _importScripts = window.importScripts;
    if (_importScripts) {
      window.importScripts = function () {
        var a = Array.prototype.map.call(arguments, abs);
        return _importScripts.apply(this, a);
      };
    }
  } catch (e) {}

  /* ---- Element URL properties ---- */
  function patchProp(proto, prop) {
    try {
      if (!proto) return;
      var d = Object.getOwnPropertyDescriptor(proto, prop);
      if (!d || !d.set) return;
      Object.defineProperty(proto, prop, {
        configurable: true,
        enumerable: d.enumerable,
        get: d.get,
        set: function (v) { d.set.call(this, abs(v)); }
      });
    } catch (e) {}
  }
  try {
    patchProp(HTMLImageElement.prototype, "src");
    patchProp(HTMLScriptElement.prototype, "src");
    patchProp(HTMLIFrameElement.prototype, "src");
    patchProp(HTMLSourceElement.prototype, "src");
    patchProp(HTMLMediaElement.prototype, "src");
    patchProp(HTMLEmbedElement.prototype, "src");
    patchProp(HTMLObjectElement.prototype, "data");
    patchProp(HTMLAnchorElement.prototype, "href");
    patchProp(HTMLLinkElement.prototype, "href");
    patchProp(HTMLFormElement.prototype, "action");
  } catch (e) {}

  /* ---- Element.setAttribute hook ---- */
  var _setAttr = null;
  try {
    _setAttr = Element.prototype.setAttribute;
    var URL_ATTRS = /^(?:href|src|action|poster|data|formaction|cite|srcset)$/i;
    Element.prototype.setAttribute = function (name, value) {
      try {
        if (name && URL_ATTRS.test(String(name)) && value) {
          if (String(name).toLowerCase() === "srcset") {
            value = String(value).split(",").map(function (p) {
              var b = p.trim().split(/\s+/);
              if (b[0] && !isSpecial(b[0])) b[0] = abs(b[0]);
              return b.join(" ");
            }).join(", ");
          } else {
            value = abs(value);
          }
        }
      } catch (e) {}
      return _setAttr.call(this, name, value);
    };
  } catch (e) {}

  /* ---- MutationObserver for dynamic elements ---- */
  try {
    var mo = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var added = muts[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var n = added[j];
          if (!n || n.nodeType !== 1) continue;
          ["src", "href", "action", "poster", "data"].forEach(function (attr) {
            try {
              var v = n.getAttribute && n.getAttribute(attr);
              if (v && v.indexOf(PREFIX) !== 0 && !isSpecial(v) && v.charAt(0) !== "#") {
                if (_setAttr) _setAttr.call(n, attr, abs(v));
                else n.setAttribute(attr, abs(v));
              }
            } catch (e) {}
          });
        }
      }
    });
    if (document.documentElement) {
      mo.observe(document.documentElement, { childList: true, subtree: true });
    }
  } catch (e) {}

  /* ---- Location navigation ---- */
  try {
    var LP = Location.prototype;
    var _assign = LP.assign, _replace = LP.replace;
    LP.assign = function (u) { return _assign.call(this, abs(u)); };
    LP.replace = function (u) { return _replace.call(this, abs(u)); };
    var hd = Object.getOwnPropertyDescriptor(LP, "href");
    if (hd && hd.set) {
      Object.defineProperty(LP, "href", {
        configurable: true,
        enumerable: hd.enumerable,
        get: hd.get,
        set: function (v) { hd.set.call(this, abs(v)); }
      });
    }
  } catch (e) {}

  /* ---- History ---- */
  try {
    var _push = history.pushState, _replaceState = history.replaceState;
    history.pushState = function (state, title, url) {
      try { if (url) url = abs(url); } catch (e) {}
      return _push.call(this, state, title, url);
    };
    history.replaceState = function (state, title, url) {
      try { if (url) url = abs(url); } catch (e) {}
      return _replaceState.call(this, state, title, url);
    };
  } catch (e) {}

  /* ---- window.open ---- */
  try {
    var _windowOpen = window.open;
    window.open = function (url) {
      var args = Array.prototype.slice.call(arguments);
      if (url) args[0] = abs(url);
      return _windowOpen.apply(window, args);
    };
  } catch (e) {}

  /* ---- Anchor clicks & form submits ---- */
  document.addEventListener("click", function (e) {
    var t = e.target && e.target.closest && e.target.closest("a[href]");
    if (!t) return;
    var h = t.getAttribute("href");
    if (!h || h.charAt(0) === "#" || isSpecial(h)) return;
    if (t.target === "_blank" || t.hasAttribute("download")) return;
    try {
      e.preventDefault();
      location.href = abs(h);
    } catch (err) {}
  }, true);

  document.addEventListener("submit", function (e) {
    var f = e.target;
    if (!f || !f.getAttribute) return;
    try {
      var action = f.getAttribute("action") || PAGE;
      f.setAttribute("action", abs(action));
    } catch (err) {}
  }, true);

  /* ---- Frame busting & service worker guards ---- */
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.register) {
      navigator.serviceWorker.register = function () {
        return Promise.reject(new Error("blocked by ethan-proxy"));
      };
    }
  } catch (e) {}
  try {
    Object.defineProperty(window, "top", { configurable: true, get: function () { return window; } });
    Object.defineProperty(window, "parent", { configurable: true, get: function () { return window; } });
  } catch (e) {}
  try {
    Object.defineProperty(Document.prototype, "domain", {
      configurable: true,
      get: function () { return location.hostname; },
      set: function () {}
    });
  } catch (e) {}

  try {
    var real = unwrap(location.pathname + location.search + location.hash);
    if (real && real !== location.href && /^https?:/.test(real)) {
      window.__EP_TARGET = real;
    }
  } catch (e) {}
})();

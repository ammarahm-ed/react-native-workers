
(function () {
  'use strict';
  var g = globalThis;

  // A worker runtime has no batched bridge — TurboModules are reached through
  // the module proxy directly. RN's setUpBatchedBridge checks exactly this flag
  // (`if (!(global.RN$Bridgeless === true))`) and otherwise wires up the legacy
  // bridge, whose natives do not exist here: any worker importing a library
  // that pulls in RN's environment bootstrap then died with
  // "TypeError: undefined is not a function" inside
  // setUpDefaultReactNativeEnvironment. Declaring what is already true fixes it.
  g.RN$Bridgeless = true;

  // The bridgeless path then calls global.RN$registerCallableModule, which the
  // host installs from native and a worker does not have. Callable modules are
  // how NATIVE calls into JS by module name; nothing does that in a worker, so
  // recording the registrations is enough to satisfy RN's bootstrap. Keeping
  // them addressable also means a caller could invoke one if we ever need it.
  var callableModules = Object.create(null);
  g.RN$registerCallableModule = function (name, moduleOrFactory) {
    callableModules[name] = moduleOrFactory;
  };
  g.__rnworkersGetCallableModule = function (name) {
    var m = callableModules[name];
    return typeof m === 'function' ? m() : m;
  };

  // ---- EventTarget (minimal, spec-shaped for message/error events) ----
  function EventTargetImpl() {
    this.__listeners = Object.create(null);
  }
  EventTargetImpl.prototype.addEventListener = function (type, cb) {
    if (typeof cb !== 'function') return;
    (this.__listeners[type] || (this.__listeners[type] = [])).push(cb);
  };
  EventTargetImpl.prototype.removeEventListener = function (type, cb) {
    var arr = this.__listeners[type];
    if (!arr) return;
    var i = arr.indexOf(cb);
    if (i !== -1) arr.splice(i, 1);
  };
  EventTargetImpl.prototype.dispatchEvent = function (event) {
    var type = event && event.type;
    // Fire on* handler first (spec order: registered order; on* acts like a listener).
    var on = this['on' + type];
    if (typeof on === 'function') {
      try { on.call(this, event); } catch (e) { g.__rnworkersReportError(e); }
    }
    var arr = this.__listeners[type];
    if (arr) {
      var copy = arr.slice();
      for (var i = 0; i < copy.length; i++) {
        try { copy[i].call(this, event); } catch (e) { g.__rnworkersReportError(e); }
      }
    }
    return true;
  };

  // Make globalThis an EventTarget.
  var proto = EventTargetImpl.prototype;
  for (var k in proto) g[k] = proto[k];
  g.__listeners = Object.create(null);

  g.self = g;
  g.location = g.location || { href: g.__rnworkersSourceURL || '' };

  function MessageEvent(type, init) {
    this.type = type;
    this.data = init ? init.data : undefined;
    this.ports = init && init.ports ? init.ports : [];
    this.origin = '';
    this.lastEventId = '';
  }
  function ErrorEvent(type, init) {
    init = init || {};
    this.type = type;
    this.message = init.message || '';
    this.filename = init.filename || '';
    this.lineno = init.lineno || 0;
    this.colno = init.colno || 0;
    this.error = init.error;
    this.stack = init.stack || (init.error && init.error.stack) || '';
    this.__defaultPrevented = false;
  }
  ErrorEvent.prototype.preventDefault = function () { this.__defaultPrevented = true; };
  g.MessageEvent = MessageEvent;
  g.ErrorEvent = ErrorEvent;

  // ---- messaging ----
  g.postMessage = function (data, transferOrOptions) {
    var transfer = Array.isArray(transferOrOptions)
      ? transferOrOptions
      : (transferOrOptions && transferOrOptions.transfer) || [];
    g.__workerPostMessage(data, transfer);
  };
  g.close = function () { g.__workerClose(); };

  // Called by native when a message arrives from the host.
  g.__rnworkersDispatchMessage = function (data) {
    g.dispatchEvent(new MessageEvent('message', { data: data }));
  };
  g.__rnworkersDispatchMessageError = function () {
    g.dispatchEvent(new MessageEvent('messageerror', {}));
  };


  // ---- MessageChannel / MessagePort (src/ports.ts) ----
  // The module above is a build of src/ports.ts; here it is bound to this
  // runtime and to the native port router (cpp/bindings/WorkerPorts.cpp). A port
  // in a transfer list is moved by the codec like any other transferable, so
  // postMessage below needs to know nothing about it.
  var __ports = __rnwPortsModule.createPorts({
    setTimeout: function (fn, ms) { return g.setTimeout(fn, ms); },
    native: {
      create: function () { return g.__rnwpCreate(); },
      track: function (port, id) { g.__rnwpTrack(port, id); },
      start: function (id) { g.__rnwpStart(id); },
      post: function (to, value, transfer) { g.__rnwpPost(to, value, transfer); },
      close: function (id) { g.__rnwpClose(id); },
    },
  });
  g.__rnwpDeliver = __ports.deliver;
  g.__rnwpClosed = __ports.closed;
  g.__rnwpMessageError = __ports.messageError;
  g.__rnwpRevive = __ports.revive;
  g.MessageChannel = __ports.MessageChannel;
  g.MessagePort = __ports.MessagePort;
  g.postMessage = function (data, transferOrOptions) {
    var transfer = Array.isArray(transferOrOptions)
      ? transferOrOptions
      : (transferOrOptions && transferOrOptions.transfer) || [];
    try { g.__workerPostMessage(data, transfer); }
    catch (e) { throw __ports.asDataCloneError(e); }
  };
  g.__rnworkersDispatchMessage = function (data, transferred) {
    g.dispatchEvent(
      new MessageEvent('message', { data: data, ports: __ports.portsOf(transferred) })
    );
  };
  // Replaces the one above: whatever was rebuilt of the message before it failed
  // is closed.
  g.__rnworkersDispatchMessageError = function (transferred) {
    __ports.dispose(transferred);
    g.dispatchEvent(new MessageEvent('messageerror', {}));
  };

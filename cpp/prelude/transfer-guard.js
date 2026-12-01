
(function () {
  var g = globalThis;
  if (g.__rnworkersTransferGuardInstalled) return;
  g.__rnworkersTransferGuardInstalled = true;

  var MARK = '__rnworkersTransferred';
  function transferred(b) {
    return !!(b && typeof b === 'object' && b[MARK] === true);
  }
  function refuse(what) {
    throw new TypeError(
      'Cannot ' + what + ' a transferred ArrayBuffer: ownership moved to the ' +
      'receiving thread when it was passed in a postMessage transfer list.'
    );
  }

  var proto = g.ArrayBuffer && g.ArrayBuffer.prototype;
  if (proto) {
    // Report 0 like a detached buffer. Observable to user code even though the
    // engine's internal slot is unchanged.
    var d = Object.getOwnPropertyDescriptor(proto, 'byteLength');
    if (d && typeof d.get === 'function') {
      var nativeByteLength = d.get;
      Object.defineProperty(proto, 'byteLength', {
        configurable: true,
        enumerable: false,
        get: function () {
          return transferred(this) ? 0 : nativeByteLength.call(this);
        },
      });
    }
    if (typeof proto.slice === 'function') {
      var nativeSlice = proto.slice;
      proto.slice = function () {
        if (transferred(this)) refuse('slice');
        return nativeSlice.apply(this, arguments);
      };
    }
  }

  // Views that ALREADY existed when the transfer happened cannot be rebuilt, so
  // guard what can be guarded on them: every %TypedArray%.prototype and
  // DataView.prototype method checks the buffer it is about to touch.
  //
  // Indexed access (`view[0]`) remains unguardable — integer-indexed exotic slots
  // are not interceptable without turning every view into a Proxy, which would
  // cost a trap per element and hand native modules something that is not a real
  // TypedArray. That is the documented limit of this guard.
  function guardMethods(target, names) {
    if (!target) return;
    names.forEach(function (m) {
      var native = target[m];
      if (typeof native !== 'function') return;
      target[m] = function () {
        if (this && transferred(this.buffer)) refuse('use');
        return native.apply(this, arguments);
      };
    });
  }
  var typedProto =
    g.Uint8Array && Object.getPrototypeOf(g.Uint8Array.prototype);
  guardMethods(typedProto, [
    'set', 'subarray', 'slice', 'fill', 'copyWithin', 'sort', 'reverse',
    'indexOf', 'lastIndexOf', 'includes', 'join', 'forEach', 'map', 'filter',
    'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex', 'at',
  ]);
  guardMethods(g.DataView && g.DataView.prototype, [
    'getInt8', 'getUint8', 'getInt16', 'getUint16', 'getInt32', 'getUint32',
    'getFloat32', 'getFloat64', 'getBigInt64', 'getBigUint64',
    'setInt8', 'setUint8', 'setInt16', 'setUint16', 'setInt32', 'setUint32',
    'setFloat32', 'setFloat64', 'setBigInt64', 'setBigUint64',
  ]);

  // The chokepoint: refuse to build a view over transferred memory.
  var VIEWS = [
    'Uint8Array', 'Int8Array', 'Uint8ClampedArray',
    'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
    'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
    'DataView',
  ];
  VIEWS.forEach(function (name) {
    var Native = g[name];
    if (typeof Native !== 'function') return;
    function Guarded(buffer) {
      if (transferred(buffer)) refuse('create a view on');
      // Reflect.construct keeps subclassing and new.target intact.
      return Reflect.construct(Native, arguments, new.target || Guarded);
    }
    // Same prototype, so `instanceof` and every method keep working.
    Guarded.prototype = Native.prototype;
    Object.getOwnPropertyNames(Native).forEach(function (key) {
      if (key === 'prototype' || key === 'length' || key === 'name') return;
      try {
        Guarded[key] = Native[key];
      } catch (e) {
        // read-only static: nothing to carry over
      }
    });
    Object.defineProperty(Guarded, 'name', { value: name, configurable: true });
    g[name] = Guarded;
  });
})();

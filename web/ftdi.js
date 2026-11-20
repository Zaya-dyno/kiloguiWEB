/* WebUSB stand-in for the desktop app's libftdi open of the overhead controller.

   The controller is an FT232R, USB id 0403:6001. These control transfers match
   libftdi 1.5 for that chip: reset, 38400 baud, no flow control, 8N1, and
   DTR and RTS left off so the board does not reset. Bulk writes go to
   endpoint 2. Bulk reads come from endpoint 1, and each USB packet starts
   with two status bytes that are not controller text.
*/

var KiloFtdi = (function () {
  var VENDOR = 0x0403;
  var PRODUCT = 0x6001;
  /* libftdi INTERFACE_A. The chip's bInterfaceNumber is still 0. */
  var CONTROL_INDEX = 1;
  /* libftdi ftdi_to_clkbits(38400, 48 MHz, 16) for an FT232R. */
  var BAUD_VALUE = 0xc04e;
  var BAUD_INDEX = 0;
  var LINE_8N1 = 8;
  /* SIO_SET_DTR_LOW | SIO_SET_RTS_LOW */
  var MODEM_IDLE = 0x0300;
  var PACKET = 64;

  function vendor(device, request, value, index) {
    return device.controlTransferOut({
      requestType: "vendor",
      recipient: "device",
      request: request,
      value: value,
      index: index
    }).then(function (result) {
      if (!result || result.status !== "ok") throw new Error("FTDI setup failed");
    });
  }

  function payload(data) {
    var bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    var parts = [];
    var total = 0;
    var offset = 0;
    while (offset < bytes.length) {
      var end = Math.min(offset + PACKET, bytes.length);
      if (end - offset > 2) {
        parts.push(bytes.subarray(offset + 2, end));
        total += end - offset - 2;
      }
      offset = end;
    }
    if (!parts.length) return null;
    if (parts.length === 1) return parts[0];
    var out = new Uint8Array(total);
    var at = 0;
    for (var i = 0; i < parts.length; i++) {
      out.set(parts[i], at);
      at += parts[i].length;
    }
    return out;
  }

  function claimError(err) {
    var message = err && err.message ? err.message : "USB open failed";
    if (err && (err.name === "NetworkError" || err.name === "SecurityError" || /claim|access|busy|protected|denied/i.test(message))) {
      return new Error("USB could not claim the controller. Choose its serial port instead. On Ubuntu, stop brltty if it has taken this device.");
    }
    return new Error(message);
  }

  function open(device, onBytes, onError) {
    var reading = false;

    function shut() {
      reading = false;
      if (!device.opened) return Promise.resolve();
      return device.close().catch(function () {});
    }

    function readLoop() {
      if (!reading) return;
      device.transferIn(1, PACKET).then(function (result) {
        if (!reading) return;
        if (result && result.data) {
          var bytes = payload(result.data);
          if (bytes) onBytes(bytes);
        }
        readLoop();
      }, function (err) {
        if (!reading) return;
        reading = false;
        if (onError) onError(err);
      });
    }

    var opened = device.opened ? device.close() : Promise.resolve();
    return opened.then(function () {
      return device.open();
    }).then(function () {
      if (device.configuration) return;
      var value = 1;
      if (device.configurations && device.configurations.length) value = device.configurations[0].configurationValue;
      return device.selectConfiguration(value);
    }).then(function () {
      var number = 0;
      if (device.configuration && device.configuration.interfaces.length) {
        number = device.configuration.interfaces[0].interfaceNumber;
      }
      return device.claimInterface(number);
    }).then(function () {
      return vendor(device, 0, 0, CONTROL_INDEX);
    }).then(function () {
      return vendor(device, 3, BAUD_VALUE, BAUD_INDEX);
    }).then(function () {
      return vendor(device, 2, 0, CONTROL_INDEX);
    }).then(function () {
      return vendor(device, 4, LINE_8N1, CONTROL_INDEX);
    }).then(function () {
      /* 1 ms latency so the tail of a 132-byte packet is not held in the chip. */
      return vendor(device, 0x09, 1, CONTROL_INDEX);
    }).then(function () {
      return vendor(device, 1, MODEM_IDLE, CONTROL_INDEX);
    }).then(function () {
      return vendor(device, 0, 1, CONTROL_INDEX);
    }).then(function () {
      return vendor(device, 0, 2, CONTROL_INDEX);
    }).then(function () {
      reading = true;
      readLoop();
      return {
        write: function (bytes) {
          var view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          var offset = 0;
          function next() {
            if (offset >= view.length) return Promise.resolve();
            var end = Math.min(offset + PACKET, view.length);
            var chunk = new Uint8Array(view.subarray(offset, end));
            offset = end;
            return device.transferOut(2, chunk).then(function (result) {
              if (!result || result.status !== "ok") throw new Error("USB write failed");
              if (typeof result.bytesWritten === "number" && result.bytesWritten !== chunk.byteLength) {
                throw new Error("USB write was short");
              }
              return next();
            });
          }
          return next();
        },
        close: shut
      };
    }).catch(function (err) {
      return shut().then(function () {
        throw claimError(err);
      });
    });
  }

  return {
    vendorId: VENDOR,
    productId: PRODUCT,
    open: open
  };
})();

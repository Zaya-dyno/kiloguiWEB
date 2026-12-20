/* Browser side of the overhead-controller link.

   Packet bytes come from the WebAssembly module (kiloprotocol.js).
   Web Serial is used when the operating system already exposes the
   controller as a serial port. Otherwise ftdi.js talks to the FT232R
   over WebUSB. This file writes the packet bytes and draws the page.
*/

(function () {
  var FTDI_VENDOR = 0x0403;
  var FTDI_PRODUCT = 0x6001;
  var link = null;
  var idleStatus = "connected.";
  var preferUsb = false;
  var usbOnNextClick = false;
  var ignoredSerial = [];
  var ignoredUsb = [];
  var connecting = false;
  var session = 0;
  var latched = null;
  var hexLoaded = false;
  var types = null;
  var writeChain = Promise.resolve();
  var controls = [];
  var started = false;

  var statusEl = document.getElementById("status");
  var connectBtn = document.getElementById("connect");
  var disconnectBtn = document.getElementById("disconnect");
  var bootloadBtn = document.getElementById("bootload");
  var uploadBtn = document.getElementById("upload");
  var stopBtn = document.getElementById("stop");
  var programName = document.getElementById("program-name");
  var logEl = document.getElementById("log");

  function setStatus(text) {
    statusEl.textContent = text;
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function enqueueWrite(fn) {
    var run = writeChain.then(fn, fn);
    writeChain = run.then(function () {}, function () {});
    return run;
  }

  function packetFrom(fill) {
    var size = Module._kilo_packet_size();
    var ptr = Module._malloc(size);
    try {
      var n = fill(ptr);
      if (n < 0) throw new Error("protocol module refused the packet");
      return Module.HEAPU8.slice(ptr, ptr + size);
    } finally {
      Module._free(ptr);
    }
  }

  function commandPacket(type) {
    return packetFrom(function (ptr) {
      return Module._kilo_command_packet(type, ptr);
    });
  }

  function uploadPacket(index) {
    return packetFrom(function (ptr) {
      return Module._kilo_upload_packet(index, ptr);
    });
  }

  function calibPacket(mode, value) {
    return packetFrom(function (ptr) {
      return Module._kilo_calib_packet(mode, value, ptr);
    });
  }

  function connected() {
    return link !== null;
  }

  function setPressed() {
    var buttons = document.querySelectorAll("button[data-latch]");
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].setAttribute("aria-pressed", buttons[i].dataset.latch === latched ? "true" : "false");
    }
  }

  function setEnabled() {
    var on = connected();
    for (var i = 0; i < controls.length; i++) controls[i].disabled = !on;
    connectBtn.disabled = on;
    disconnectBtn.disabled = !on;
    uploadBtn.disabled = !on;
  }

  async function writePacket(bytes) {
    if (!link) throw new Error("disconnected");
    await link.write(bytes);
  }

  function stopSending() {
    session++;
    latched = null;
    setPressed();
    return enqueueWrite(function () {
      if (!link) return;
      return writePacket(commandPacket(types.stop)).then(function () {
        if (connected()) setStatus(idleStatus);
      });
    });
  }

  async function latchCommand(name, type) {
    if (!connected()) return;
    if (latched) {
      await stopSending();
      return;
    }
    if (type === types.ledtoggle) {
      await enqueueWrite(function () {
        if (!link) return;
        return writePacket(commandPacket(type));
      });
      setStatus(idleStatus);
      return;
    }
    /* The controller ignores a packet until 132 bytes line up in its circular
       buffer, then it repeats that message over infrared until STOP. Send a
       short burst so the first packet can land, then leave the controller in
       that repeat loop. */
    var mine = ++session;
    latched = name;
    setPressed();
    setStatus("sending " + name + ".");
    var delay = Module._kilo_page_delay_ms();
    var sent = 0;
    while (mine === session && latched === name && sent < 4) {
      await enqueueWrite(function () {
        if (mine !== session || !link) return;
        return writePacket(commandPacket(type));
      });
      sent++;
      if (mine !== session || latched !== name) break;
      await sleep(delay);
    }
  }

  async function startUpload() {
    if (!connected()) return;
    if (!hexLoaded) {
      setStatus("Select a program file first.");
      return;
    }
    if (latched === "upload") {
      await stopSending();
      return;
    }
    /* Bootload and the other commands stay latched while the controller
       repeats them. One Upload click stops that broadcast, then starts
       sending the program. */
    var replace = latched !== null;
    if (replace) {
      session++;
      latched = null;
      setPressed();
    }
    var mine = ++session;
    latched = "upload";
    setPressed();
    var delay = Module._kilo_page_delay_ms();
    var length = Module._kilo_upload_length();
    var index = 0;
    setStatus("uploading.");
    if (replace) {
      await enqueueWrite(function () {
        if (mine !== session || !link) return;
        return writePacket(commandPacket(types.stop));
      });
    }
    while (mine === session && latched === "upload") {
      await sleep(delay);
      if (mine !== session || latched !== "upload") break;
      await enqueueWrite(function () {
        if (mine !== session || !link) return;
        return writePacket(uploadPacket(index % length)).then(function () {
          index++;
          if (mine === session) setStatus("uploading, packet " + index + ".");
        });
      });
    }
  }

  function sendCalib(mode, value) {
    if (!connected()) return Promise.resolve();
    var replace = latched !== null;
    if (replace) {
      session++;
      latched = null;
      setPressed();
    }
    return enqueueWrite(function () {
      if (!link) return;
      var prelude = replace ? writePacket(commandPacket(types.stop)) : Promise.resolve();
      return prelude.then(function () {
        return writePacket(calibPacket(mode, value));
      }).then(function () {
        latched = "calib";
        setPressed();
        setStatus("sending calibration.");
      });
    });
  }

  function appendLog(bytes) {
    var text = "";
    for (var i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
    logEl.value += text;
    logEl.scrollTop = logEl.scrollHeight;
  }

  function userClosedChooser(err) {
    return err && err.name === "NotFoundError";
  }

  function gestureBlocked(err) {
    return err && (err.name === "SecurityError" || err.name === "NotAllowedError");
  }

  function hasUsb() {
    return "usb" in navigator && typeof KiloFtdi !== "undefined";
  }

  function isOverheadPort(port) {
    if (!port.getInfo) return false;
    var info = port.getInfo();
    return info.usbVendorId === FTDI_VENDOR && info.usbProductId === FTDI_PRODUCT;
  }

  function isOverheadDevice(device) {
    return device.vendorId === FTDI_VENDOR && device.productId === FTDI_PRODUCT;
  }

  function openSerial(selected) {
    return enqueueWrite(function () {
      return selected.open({
        baudRate: 38400,
        dataBits: 8,
        stopBits: 1,
        parity: "none",
        flowControl: "none",
        bufferSize: 1024
      }).then(function () {
        /* Leave DTR and RTS off. Asserting them resets the controller and the
           bootload packet is lost while it reboots. Some drivers reject this
           call; the port is still usable at 38400 8N1. */
        return selected.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(function () {});
      }).then(function () {
        /* Opening the port can pulse DTR and enter the board bootloader for
           about a second. Wait that out before accepting commands. */
        return sleep(1200);
      }).then(function () {
        var writer = selected.writable.getWriter();
        var reader = null;
        var readerPaused = false;
        var stopped = false;

        /* A pending read keeps the USB serial driver from flushing a write on
           some FTDI adapters, so the one bootload packet never reaches the
           controller. */
        async function readLoop() {
          while (!stopped && selected.readable) {
            if (readerPaused) {
              await sleep(20);
              continue;
            }
            reader = selected.readable.getReader();
            try {
              for (;;) {
                if (readerPaused || stopped) break;
                var result = await reader.read();
                if (result.done) break;
                if (result.value) appendLog(result.value);
              }
            } catch (err) {
              if (!readerPaused && !stopped) {
                setStatus(err.message || "serial read failed");
                break;
              }
            } finally {
              if (reader) {
                reader.releaseLock();
                reader = null;
              }
            }
          }
        }

        function onUnplug() {
          if (stopped) return;
          stopped = true;
          if (link) {
            link = null;
            session++;
            latched = null;
            setPressed();
            setEnabled();
            setStatus("Controller disconnected.");
          }
        }
        selected.addEventListener("disconnect", onUnplug);

        link = {
          write: async function (bytes) {
            readerPaused = true;
            if (reader) {
              try { await reader.cancel(); } catch (err) { /* read loop releases the lock */ }
            }
            var spins = 0;
            while (reader && spins < 50) {
              await sleep(10);
              spins++;
            }
            try {
              await writer.write(new Uint8Array(bytes));
            } finally {
              readerPaused = false;
            }
          },
          close: function () {
            stopped = true;
            readerPaused = true;
            selected.removeEventListener("disconnect", onUnplug);
            var cancel = reader ? reader.cancel() : Promise.resolve();
            return cancel.catch(function () {}).then(function () {
              try { writer.releaseLock(); } catch (err) { /* already released */ }
              return selected.close();
            });
          }
        };
        preferUsb = false;
        idleStatus = "connected.";
        readLoop();
        setEnabled();
        setStatus(idleStatus);
      });
    });
  }

  function openUsb(device) {
    return enqueueWrite(function () {
      return KiloFtdi.open(device, appendLog, function (err) {
        if (link) setStatus(err && err.message ? err.message : "USB read failed");
      }).then(function (opened) {
        function onUsbUnplug(event) {
          if (!event.device || event.device !== device || !link) return;
          link = null;
          session++;
          latched = null;
          setPressed();
          setEnabled();
          setStatus("Controller disconnected.");
          navigator.usb.removeEventListener("disconnect", onUsbUnplug);
        }
        navigator.usb.addEventListener("disconnect", onUsbUnplug);
        var originalClose = opened.close;
        opened.close = function () {
          navigator.usb.removeEventListener("disconnect", onUsbUnplug);
          return originalClose();
        };
        link = opened;
        preferUsb = true;
        usbOnNextClick = false;
        idleStatus = "connected over USB.";
        setEnabled();
        setStatus(idleStatus);
      }).catch(function (err) {
        preferUsb = false;
        throw err;
      });
    });
  }

  function requestUsb() {
    if (!hasUsb()) {
      setStatus("No serial port for the controller, and this browser has no WebUSB.");
      return Promise.resolve();
    }
    return navigator.usb.requestDevice({
      filters: [{ vendorId: FTDI_VENDOR, productId: FTDI_PRODUCT }]
    }).then(function (device) {
      preferUsb = true;
      return openUsb(device);
    }, function (err) {
      if (userClosedChooser(err)) {
        preferUsb = false;
        return;
      }
      throw err;
    });
  }

  function useUsb() {
    return navigator.usb.getDevices().then(function (devices) {
      for (var i = 0; i < devices.length; i++) {
        if (ignoredUsb.indexOf(devices[i]) === -1 && isOverheadDevice(devices[i])) {
          return openUsb(devices[i]).catch(function (err) {
            ignoredUsb.push(devices[i]);
            throw err;
          });
        }
      }
      return requestUsb();
    });
  }

  function requestSerial() {
    if (!("serial" in navigator)) return useUsb();
    return navigator.serial.requestPort({
      filters: [{ usbVendorId: FTDI_VENDOR, usbProductId: FTDI_PRODUCT }]
    }).then(openSerial, function (err) {
      if (!userClosedChooser(err) || !hasUsb()) throw err;
      /* An empty serial list is how the browser reports that the OS has no
         FTDI serial driver. The chooser consumes the click, so a second USB
         prompt on this same click can be blocked. */
      return useUsb().catch(function (usbErr) {
        if (gestureBlocked(usbErr)) {
          usbOnNextClick = true;
          setStatus("No serial port for the controller. Press Connect again to use USB.");
          return;
        }
        throw usbErr;
      });
    });
  }

  function connect() {
    if (connected() || connecting) return;
    if (!("serial" in navigator) && !hasUsb()) {
      setStatus("This browser has no Web Serial or WebUSB. Open this page in Chrome or Edge.");
      return;
    }
    connecting = true;
    if (usbOnNextClick && hasUsb()) {
      usbOnNextClick = false;
      useUsb().catch(function (err) {
        if (!userClosedChooser(err)) fail(err);
      }).then(function () {
        connecting = false;
      });
      return;
    }
    var portsPromise = ("serial" in navigator) ? navigator.serial.getPorts() : Promise.resolve([]);
    portsPromise.then(function (ports) {
      var port = null;
      for (var i = 0; i < ports.length; i++) {
        if (ignoredSerial.indexOf(ports[i]) === -1 && isOverheadPort(ports[i])) port = ports[i];
      }
      if (port) {
        return openSerial(port).catch(function () {
          ignoredSerial.push(port);
          return requestSerial();
        });
      }
      if (preferUsb || !("serial" in navigator)) return useUsb();
      return requestSerial();
    }).catch(function (err) {
      if (userClosedChooser(err)) return;
      fail(err);
    }).then(function () {
      connecting = false;
    });
  }

  function disconnect() {
    session++;
    latched = null;
    setPressed();
    return enqueueWrite(function () {
      var closing = link;
      link = null;
      var done = closing ? closing.close() : Promise.resolve();
      return Promise.resolve(done).catch(function () {}).then(function () {
        setEnabled();
        setStatus("disconnected.");
      });
    });
  }

  function addCommand(label, type) {
    var button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.dataset.latch = label;
    button.disabled = true;
    controls.push(button);
    button.addEventListener("click", function () {
      latchCommand(label, type).catch(fail);
    });
    document.getElementById("commands").appendChild(button);
  }

  function fail(err) {
    setStatus(err && err.message ? err.message : "connection error");
  }

  window.startApp = function () {
    if (started) return;
    started = true;
    types = {
      boot: Module._kilo_type_boot(),
      reset: Module._kilo_type_reset(),
      sleep: Module._kilo_type_sleep(),
      wakeup: Module._kilo_type_wakeup(),
      voltage: Module._kilo_type_voltage(),
      run: Module._kilo_type_run(),
      stop: Module._kilo_type_stop(),
      ledtoggle: Module._kilo_type_ledtoggle(),
      calibSave: Module._kilo_type_calib_save(),
      calibUid: Module._kilo_type_calib_uid(),
      calibLeft: Module._kilo_type_calib_left(),
      calibRight: Module._kilo_type_calib_right(),
      calibStraight: Module._kilo_type_calib_straight()
    };

    addCommand("Reset", types.reset);
    addCommand("Run", types.run);
    addCommand("Pause", types.wakeup);
    addCommand("Sleep", types.sleep);
    addCommand("Voltage", types.voltage);
    addCommand("LedToggle", types.ledtoggle);

    bootloadBtn.dataset.latch = "Bootload";
    uploadBtn.dataset.latch = "upload";
    controls.push(bootloadBtn, stopBtn, document.getElementById("test-uid"),
      document.getElementById("test-left"), document.getElementById("test-right"),
      document.getElementById("test-straight"), document.getElementById("calib-save"));

    connectBtn.addEventListener("click", connect);
    disconnectBtn.addEventListener("click", function () {
      disconnect().catch(fail);
    });
    bootloadBtn.addEventListener("click", function () {
      latchCommand("Bootload", types.boot).catch(fail);
    });
    uploadBtn.addEventListener("click", function () {
      startUpload().catch(fail);
    });
    stopBtn.addEventListener("click", function () {
      stopSending().catch(fail);
    });
    document.getElementById("clear-log").addEventListener("click", function () {
      logEl.value = "";
    });

    document.getElementById("hex").addEventListener("change", function () {
      var file = this.files && this.files[0];
      if (!file) return;
      file.text().then(function (text) {
        var rc = Module.ccall("kilo_load_hex", "number", ["string"], [text]);
        if (rc !== 0) {
          hexLoaded = false;
          programName.textContent = "Could not read that file.";
          setStatus("Hex file was not usable.");
          return;
        }
        hexLoaded = true;
        programName.textContent = file.name + " (" + Module._kilo_page_total() + " pages)";
        setStatus("loaded " + file.name + ".");
      }).catch(fail);
    });

    function numberValue(id) {
      return Number(document.getElementById(id).value) || 0;
    }
    document.getElementById("test-uid").addEventListener("click", function () {
      sendCalib(types.calibUid, numberValue("uid")).catch(fail);
    });
    document.getElementById("test-left").addEventListener("click", function () {
      sendCalib(types.calibLeft, numberValue("left")).catch(fail);
    });
    document.getElementById("test-right").addEventListener("click", function () {
      sendCalib(types.calibRight, numberValue("right")).catch(fail);
    });
    document.getElementById("test-straight").addEventListener("click", function () {
      var packed = (numberValue("straight-left") & 0xff) | ((numberValue("straight-right") & 0xff) << 8);
      sendCalib(types.calibStraight, packed).catch(fail);
    });
    document.getElementById("calib-save").addEventListener("click", function () {
      sendCalib(types.calibSave, 0).catch(fail);
    });

    setEnabled();
    setStatus("disconnected.");
  };

  if (Module && Module.calledRun) window.startApp();
})();

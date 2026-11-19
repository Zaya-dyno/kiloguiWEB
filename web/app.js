/* Browser side of the overhead-controller link.

   Packet bytes come from the WebAssembly module (kiloprotocol.js).
   This file only opens the serial port, writes those bytes, and draws the page.
*/

(function () {
  var port = null;
  var writer = null;
  var reader = null;
  var readerPaused = false;
  var readGeneration = 0;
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
    return writer !== null;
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
    if (!writer) throw new Error("disconnected");
    /* A pending read keeps the USB serial driver from flushing a write on some
       FTDI adapters, so the one bootload packet never reaches the controller. */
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
  }

  function stopSending() {
    session++;
    latched = null;
    setPressed();
    return enqueueWrite(function () {
      if (!writer) return;
      return writePacket(commandPacket(types.stop)).then(function () {
        if (connected()) setStatus("connected.");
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
        if (!writer) return;
        return writePacket(commandPacket(type));
      });
      setStatus("connected.");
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
        if (mine !== session || !writer) return;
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
    if (latched) {
      await stopSending();
      return;
    }
    var mine = ++session;
    latched = "upload";
    setPressed();
    var delay = Module._kilo_page_delay_ms();
    var length = Module._kilo_upload_length();
    var index = 0;
    setStatus("uploading.");
    while (mine === session && latched === "upload") {
      await sleep(delay);
      if (mine !== session || latched !== "upload") break;
      await enqueueWrite(function () {
        if (mine !== session || !writer) return;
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
      if (!writer) return;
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

  async function readLoop(generation) {
    while (port && port.readable && generation === readGeneration) {
      if (readerPaused) {
        await sleep(20);
        continue;
      }
      reader = port.readable.getReader();
      try {
        for (;;) {
          if (readerPaused) break;
          var result = await reader.read();
          if (result.done) break;
          if (result.value) appendLog(result.value);
        }
      } catch (err) {
        if (!readerPaused && generation === readGeneration) {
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

  function openPort(selected) {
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
           bootload packet is lost while it reboots. */
        return selected.setSignals({ dataTerminalReady: false, requestToSend: false });
      }).then(function () {
        port = selected;
        writer = port.writable.getWriter();
        readGeneration++;
        readLoop(readGeneration);
        setEnabled();
        setStatus("connected.");
      });
    });
  }

  function disconnect() {
    session++;
    latched = null;
    setPressed();
    readGeneration++;
    return enqueueWrite(function () {
      var closing = port;
      var cancel = reader ? reader.cancel() : Promise.resolve();
      return cancel.catch(function () {}).then(function () {
        if (writer) {
          try { writer.releaseLock(); } catch (err) { /* already released */ }
          writer = null;
        }
        port = null;
        if (!closing) return;
        return closing.close();
      }).catch(function () {}).then(function () {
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
    setStatus(err && err.message ? err.message : "serial error");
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

    connectBtn.addEventListener("click", function () {
      if (!("serial" in navigator)) {
        setStatus("This browser has no Web Serial. Open this page in Chrome or Edge from http://localhost.");
        return;
      }
      navigator.serial.requestPort().then(openPort).catch(function (err) {
        if (err && err.name === "NotFoundError") return;
        fail(err);
      });
    });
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

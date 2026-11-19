#!/bin/bash
# Build the protocol module. The native test checks packet bytes.
# The .js/.wasm pair is what index.html loads.
set -euo pipefail
cd "$(dirname "$0")/.."

c++ -std=c++17 -I src web/kilo_protocol.cpp src/intelhex.cpp web/protocol_test.cpp -o web/protocol_test
./web/protocol_test
rm -f web/protocol_test

if ! command -v emcc >/dev/null 2>&1; then
  echo "emcc is not on PATH. Install Emscripten, then run web/build.sh again."
  exit 1
fi

em++ -O2 -std=c++17 -I src \
  web/kilo_protocol.cpp src/intelhex.cpp \
  -o web/kiloprotocol.js \
  -s EXPORTED_FUNCTIONS='["_kilo_packet_size","_kilo_page_delay_ms","_kilo_load_hex","_kilo_page_total","_kilo_upload_length","_kilo_upload_packet","_kilo_command_packet","_kilo_calib_packet","_kilo_type_boot","_kilo_type_reset","_kilo_type_sleep","_kilo_type_wakeup","_kilo_type_voltage","_kilo_type_run","_kilo_type_stop","_kilo_type_ledtoggle","_kilo_type_calib_save","_kilo_type_calib_uid","_kilo_type_calib_left","_kilo_type_calib_right","_kilo_type_calib_straight","_malloc","_free"]' \
  -s EXPORTED_RUNTIME_METHODS='["ccall","HEAPU8"]' \
  -s ALLOW_MEMORY_GROWTH=1 \
  -s ENVIRONMENT=web,node \
  -s MODULARIZE=0

node --input-type=commonjs <<'EOF'
const Module = require("./web/kiloprotocol.js");
Module.onRuntimeInitialized = function () {
  const rc = Module.ccall("kilo_load_hex", "number", ["string"], [":020000000102FB\n:00000001FF\n"]);
  if (rc !== 0 || Module._kilo_page_total() !== 1) throw new Error("wasm hex load failed");
  const size = Module._kilo_packet_size();
  const ptr = Module._malloc(size);
  Module._kilo_command_packet(Module._kilo_type_boot(), ptr);
  const boot = Module.HEAPU8[ptr + 11];
  Module._free(ptr);
  if (boot !== 0x80) throw new Error("wasm boot packet failed");
  console.log("wasm ok");
};
EOF
echo "wrote web/kiloprotocol.js and web/kiloprotocol.wasm"

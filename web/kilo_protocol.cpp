/* Packet builder for the Kilobot overhead controller.

   The byte layout matches the desktop program in src/kilowindow.cpp and
   src/ftdiconn.cpp. This file does not open a serial port or a USB device.
   The browser writes the packets this module returns.
*/

#include <stdint.h>
#include <sstream>
#include <cstring>
#include <string>

/* Emscripten's libc defines PAGE_SIZE as the CPU page size. The Kilobot packet format uses the same name for a 128-byte program page. */
#ifdef PAGE_SIZE
#undef PAGE_SIZE
#endif
#include "packet.h"
#include "intelhex.h"

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#define KILO_EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define KILO_EXPORT
#endif

namespace {

const int COMMAND_STOP = 250;
const int COMMAND_LEDTOGGLE = 251;

intelhex::hex_data g_hex;
int g_page_total = 0;
bool g_loaded = false;

void write_command(int type, uint8_t* out) {
    std::memset(out, 0, PACKET_SIZE);
    if (type == COMMAND_STOP) {
        out[0] = PACKET_HEADER;
        out[1] = PACKET_STOP;
        out[PACKET_SIZE - 1] = PACKET_HEADER ^ PACKET_STOP;
    } else if (type == COMMAND_LEDTOGGLE) {
        out[0] = PACKET_HEADER;
        out[1] = PACKET_LEDTOGGLE;
        out[PACKET_SIZE - 1] = PACKET_HEADER ^ PACKET_LEDTOGGLE;
    } else {
        out[0] = PACKET_HEADER;
        out[1] = PACKET_FORWARDMSG;
        out[11] = (uint8_t)type;
        out[PACKET_SIZE - 1] = PACKET_HEADER ^ PACKET_FORWARDMSG ^ (uint8_t)type;
    }
}

}  // namespace

extern "C" {

KILO_EXPORT int kilo_packet_size(void) { return PACKET_SIZE; }

KILO_EXPORT int kilo_page_delay_ms(void) { return 130; }

KILO_EXPORT int kilo_type_boot(void) { return BOOT; }
KILO_EXPORT int kilo_type_reset(void) { return RESET; }
KILO_EXPORT int kilo_type_sleep(void) { return SLEEP; }
KILO_EXPORT int kilo_type_wakeup(void) { return WAKEUP; }
KILO_EXPORT int kilo_type_voltage(void) { return VOLTAGE; }
KILO_EXPORT int kilo_type_run(void) { return RUN; }
KILO_EXPORT int kilo_type_stop(void) { return COMMAND_STOP; }
KILO_EXPORT int kilo_type_ledtoggle(void) { return COMMAND_LEDTOGGLE; }
KILO_EXPORT int kilo_type_calib_save(void) { return CALIB_SAVE; }
KILO_EXPORT int kilo_type_calib_uid(void) { return CALIB_UID; }
KILO_EXPORT int kilo_type_calib_left(void) { return CALIB_TURN_LEFT; }
KILO_EXPORT int kilo_type_calib_right(void) { return CALIB_TURN_RIGHT; }
KILO_EXPORT int kilo_type_calib_straight(void) { return CALIB_STRAIGHT; }

KILO_EXPORT int kilo_load_hex(const char* text) {
    g_hex.clear();
    g_loaded = false;
    g_page_total = 0;
    if (text == NULL)
        return -1;

    const char* start = text;
    while (*start == ' ' || *start == '\t' || *start == '\n' || *start == '\r')
        start++;
    if (*start != ':')
        return -1;

    std::istringstream in(start);
    g_hex.read(in);

    int pages = (int)(g_hex.size() / PAGE_SIZE) + 1;
    if (pages > 220)
        pages = 220;
    g_page_total = pages;
    g_loaded = true;
    return 0;
}

KILO_EXPORT int kilo_page_total(void) { return g_loaded ? g_page_total : 0; }

/* Size packet plus one packet per page. The desktop sender repeats this sequence until STOP. */
KILO_EXPORT int kilo_upload_length(void) {
    return g_loaded ? g_page_total + 1 : 0;
}

KILO_EXPORT int kilo_upload_packet(int index, uint8_t* out) {
    if (!g_loaded || out == NULL || g_page_total <= 0 || index < 0)
        return -1;

    const int sequence = g_page_total + 1;
    index %= sequence;
    std::memset(out, 0, PACKET_SIZE);

    if (index == 0) {
        out[0] = PACKET_HEADER;
        out[1] = PACKET_FORWARDMSG;
        out[2] = (uint8_t)g_page_total;
        out[11] = BOOTPGM_SIZE;
        out[PACKET_SIZE - 1] = PACKET_HEADER ^ PACKET_FORWARDMSG ^ (uint8_t)g_page_total ^ BOOTPGM_SIZE;
    } else {
        const int page = index - 1;
        out[0] = PACKET_HEADER;
        out[1] = PACKET_BOOTPAGE;
        out[2] = (uint8_t)page;
        uint8_t checksum = PACKET_HEADER ^ PACKET_BOOTPAGE ^ (uint8_t)page;
        for (int i = 0; i < PAGE_SIZE; i++) {
            const uint8_t data_byte = g_hex.get((intelhex::address_type)(page * PAGE_SIZE + i));
            out[i + 3] = data_byte;
            checksum ^= data_byte;
        }
        out[PACKET_SIZE - 1] = checksum;
    }
    return PACKET_SIZE;
}

KILO_EXPORT int kilo_command_packet(int type, uint8_t* out) {
    if (out == NULL)
        return -1;
    write_command(type, out);
    return PACKET_SIZE;
}

KILO_EXPORT int kilo_calib_packet(int mode, int value, uint8_t* out) {
    if (out == NULL)
        return -1;

    calibmsg_t msg;
    std::memset(&msg, 0, sizeof(msg));
    msg.mode = (uint8_t)mode;
    if (mode == CALIB_UID)
        msg.uid = (uint16_t)value;
    else if (mode == CALIB_TURN_LEFT)
        msg.turn_left = (uint8_t)value;
    else if (mode == CALIB_TURN_RIGHT)
        msg.turn_right = (uint8_t)value;
    else if (mode == CALIB_STRAIGHT) {
        msg.straight_left = (uint8_t)(value & 0xFF);
        msg.straight_right = (uint8_t)((value >> 8) & 0xFF);
    }

    std::memset(out, 0, PACKET_SIZE);
    uint8_t checksum = PACKET_HEADER ^ PACKET_FORWARDMSG ^ CALIB;
    out[0] = PACKET_HEADER;
    out[1] = PACKET_FORWARDMSG;
    const uint8_t* payload = (const uint8_t*)&msg;
    for (int i = 0; i < 9; i++) {
        out[2 + i] = payload[i];
        checksum ^= payload[i];
    }
    out[11] = CALIB;
    out[PACKET_SIZE - 1] = checksum;
    return PACKET_SIZE;
}

}

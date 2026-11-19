#include <stdio.h>
#include <stdint.h>
#include <string.h>

extern "C" {
int kilo_packet_size(void);
int kilo_page_delay_ms(void);
int kilo_load_hex(const char* text);
int kilo_page_total(void);
int kilo_upload_length(void);
int kilo_upload_packet(int index, uint8_t* out);
int kilo_command_packet(int type, uint8_t* out);
int kilo_calib_packet(int mode, int value, uint8_t* out);
int kilo_type_boot(void);
int kilo_type_run(void);
int kilo_type_stop(void);
int kilo_type_ledtoggle(void);
int kilo_type_calib_uid(void);
}

static int failures = 0;

static void expect(int cond, const char* message) {
    if (!cond) {
        fprintf(stderr, "FAIL %s\n", message);
        failures++;
    }
}

int main(void) {
    uint8_t packet[132];
    const char* hex =
        ":020000000102FB\n"
        ":00000001FF\n";

    expect(kilo_packet_size() == 132, "packet size");
    expect(kilo_page_delay_ms() == 130, "page delay");
    expect(kilo_load_hex("not hex") == -1, "reject plain text");
    expect(kilo_load_hex(hex) == 0, "load hex");
    expect(kilo_page_total() == 1, "one page");
    expect(kilo_upload_length() == 2, "size packet plus one page");

    expect(kilo_upload_packet(0, packet) == 132, "size packet length");
    expect(packet[0] == 0x55, "size header");
    expect(packet[1] == 2, "size forward");
    expect(packet[2] == 1, "page count");
    expect(packet[11] == 0x82, "BOOTPGM_SIZE");
    expect(packet[131] == (uint8_t)(0x55 ^ 2 ^ 1 ^ 0x82), "size checksum");

    memset(packet, 0xAB, sizeof(packet));
    expect(kilo_upload_packet(1, packet) == 132, "page packet length");
    expect(packet[0] == 0x55 && packet[1] == 4 && packet[2] == 0, "page header");
    expect(packet[3] == 0x01 && packet[4] == 0x02 && packet[5] == 0x00, "page data");
    uint8_t checksum = 0x55 ^ 4 ^ 0;
    checksum ^= 0x01;
    checksum ^= 0x02;
    expect(packet[131] == checksum, "page checksum");

    expect(kilo_upload_packet(2, packet) == 132 && packet[1] == 2, "sequence wraps to size packet");

    expect(kilo_command_packet(kilo_type_stop(), packet) == 132, "stop length");
    expect(packet[0] == 0x55 && packet[1] == 0 && packet[131] == 0x55, "stop packet");

    expect(kilo_command_packet(kilo_type_ledtoggle(), packet) == 132, "led length");
    expect(packet[1] == 1 && packet[131] == (uint8_t)(0x55 ^ 1), "led packet");

    expect(kilo_command_packet(kilo_type_boot(), packet) == 132, "boot length");
    expect(packet[1] == 2 && packet[11] == 0x80, "boot type");
    expect(packet[131] == (uint8_t)(0x55 ^ 2 ^ 0x80), "boot checksum");

    expect(kilo_command_packet(kilo_type_run(), packet) == 132, "run length");
    expect(packet[11] == 0x88, "RUN enum value");

    expect(kilo_calib_packet(kilo_type_calib_uid(), 0x1234, packet) == 132, "calib length");
    expect(packet[1] == 2 && packet[2] == 1, "calib mode uid");
    expect(packet[3] == 0x34 && packet[4] == 0x12, "calib uid little endian");
    expect(packet[11] == 0x8A, "CALIB message type");

    if (failures) {
        fprintf(stderr, "%d failure(s)\n", failures);
        return 1;
    }
    printf("ok\n");
    return 0;
}

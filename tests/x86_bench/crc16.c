#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>

int main(void) {
    uint8_t *data = malloc(8192);
    for (long i = 0; i < 8192; i++) data[i] = (uint8_t)(i * 37 + 11);
    long crc = 0;
    for (int rep = 0; rep < 200; rep++) {
        crc = 0;
        for (long i = 0; i < 8192; i++) {
            crc ^= (long)data[i] << 8;
            for (long j = 0; j < 8; j++) {
                long mix = crc & 32768;
                crc = (crc << 1) & 65535;
                if (mix == 32768) crc ^= 4129;
            }
        }
    }
    printf("%ld\n", crc);
    return 0;
}

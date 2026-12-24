#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>

int main(void) {
    uint8_t *flags = malloc(50000);
    long count = 0;
    for (int rep = 0; rep < 50; rep++) {
        for (long i = 0; i < 50000; i++) flags[i] = 1;
        count = 1;
        for (long i = 0; i < 50000; i++) {
            if (flags[i] == 1) {
                long prime = i + i + 3;
                for (long k = i + prime; k < 50000; k += prime) flags[k] = 0;
                count++;
            }
        }
    }
    printf("%ld\n", count);
    return 0;
}

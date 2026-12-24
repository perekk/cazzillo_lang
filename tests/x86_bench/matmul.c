#include <stdio.h>
#include <stdlib.h>

int main(void) {
    long *a = malloc(9216 * sizeof(long));
    long *b = malloc(9216 * sizeof(long));
    long *c = malloc(9216 * sizeof(long));
    for (long i = 0; i < 9216; i++) {
        a[i] = (i * 7 + 3) % 97;
        b[i] = (i * 13 + 5) % 89;
    }
    for (int rep = 0; rep < 20; rep++) {
        for (long i = 0; i < 96; i++) {
            for (long j = 0; j < 96; j++) {
                long sum = 0;
                for (long k = 0; k < 96; k++) {
                    sum += a[i * 96 + k] * b[k * 96 + j];
                }
                c[i * 96 + j] = sum;
            }
        }
    }
    long check = 0;
    for (long i = 0; i < 9216; i++) check += c[i] % 1000003;
    printf("%ld\n", check % 1000000007);
    return 0;
}

#include <stdio.h>
#include <stdlib.h>

int main(void) {
    long *arr = malloc(2000 * sizeof(long));
    for (int rep = 0; rep < 20; rep++) {
        long seed = 12345;
        for (long i = 0; i < 2000; i++) {
            seed = (seed * 1103515245 + 12345) & 2147483647;
            arr[i] = seed % 100000;
        }
        for (long i = 0; i < 1999; i++) {
            for (long j = 0; j < 1999 - i; j++) {
                if (arr[j] > arr[j + 1]) {
                    long tmp = arr[j];
                    arr[j] = arr[j + 1];
                    arr[j + 1] = tmp;
                }
            }
        }
    }
    long check = 0;
    for (long i = 0; i < 2000; i++) check += arr[i] * (i + 1);
    printf("%ld\n", check % 1000000007);
    return 0;
}

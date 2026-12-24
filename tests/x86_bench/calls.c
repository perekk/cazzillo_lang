#include <stdio.h>

static inline long step(long x) {
    return (x * 3 + 1) % 1000003;
}

int main(void) {
    long acc = 1;
    for (long i = 0; i < 5000000; i++) acc = step(acc);
    printf("%ld\n", acc);
    return 0;
}

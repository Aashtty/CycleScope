int kernel(void) {
    int values[4] = {2, 3, 7, 11};
    int sum = 0;
    for (int i = 0; i < 4; i++) {
        if (values[i] != 7) sum = sum + values[i] * 3;
    }
    return sum;
}

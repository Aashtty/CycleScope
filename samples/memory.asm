; The first access to word 12 is cold.
MOV  R1, 9
ST   [R0 + 12], R1
LD   R2, [R0 + 12]
ADDI R3, R2, 1
MOV  R4, 5
ADDI R5, R4, 3
LD   R6, [R0 + 12]
HALT

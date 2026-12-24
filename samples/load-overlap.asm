; Independent arithmetic can issue while the load waits.
LD   R1, [R0 + 12]
MOV  R2, 3
MUL  R3, R2, R2
ADDI R4, R3, 1
ADD  R5, R1, R4
HALT

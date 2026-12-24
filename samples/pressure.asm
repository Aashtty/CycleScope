; A cold load holds the head of a small ROB.
LD   R1, [R0 + 20]
MOV  R2, 3
MOV  R3, 5
MOV  R4, 7
ADD  R5, R2, R3
SUB  R6, R4, R2
ADDI R2, R2, 1
ADD  R7, R1, R5
ST   [R0 + 21], R7
HALT

; Independent execution
MOV  R1, 12
MOV  R2, 7
MUL  R3, R1, R2
ADD  R4, R1, R2
ADDI R5, R0, 4
SUB  R6, R2, R5
ADD  R7, R3, R4
ST   [R0 + 8], R7
HALT

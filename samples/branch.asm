; Loop back until the counter reaches zero.
MOV R1, 5
MOV R2, 0
loop:
ADDI R2, R2, 2
ADDI R1, R1, -1
BNE R1, R0, loop
ADD R3, R2, R0
HALT

; RUN: %lower --print-ir < %s | %filecheck %s --check-prefix=BASE
; RUN: %lower --multiply-to-add --print-ir < %s | %filecheck %s --check-prefix=PASS
; RUN: %lower --multiply-to-add < %s | %filecheck %s --check-prefix=ASM
define i32 @kernel() {
entry:
  %x = add i32 7, 4
  %v = mul i32 %x, 3
  ret i32 %v
}
; BASE: mul i32 %x, 3
; PASS: %cs.twice = add i32 %x, %x
; PASS-NEXT: %cs.product = add i32 %cs.twice, %x
; PASS-NEXT: ret i32 %cs.product
; ASM-NOT: MUL
; ASM: ADD
; ASM-NOT: MUL
; ASM: HALT

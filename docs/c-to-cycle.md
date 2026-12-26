# C to CycleScope

This guide covers the C frontend, the LLVM lowering pass, and the connection to the simulator. [Open C to CycleScope](https://cyclescope-ivory.vercel.app/#compiler)

## Compile and follow an instruction

1. Open **C to CycleScope** and enter the function below. Select **Compile C**.
2. Read the LLVM IR and CycleScope assembly side by side. Select a **C line** marker in the assembly to jump to the source line.
3. Select **Open in simulator**. Step through the program until it halts and check **R7** for the return value.
4. Return to the C view and select **Compare pass off and on**. Both traces use the same core settings and a 512-cycle budget. Compare cycles, IPC, stall cycles, and cache misses.

```c
int kernel(void) {
    int base = 7;
    int input = base + 4;
    return input * 3 + 1;
}
```

This program returns **34**. The **Small-multiply pass** toggle selects the IR and assembly you see and the variant that opens in the simulator. The precompiled sample picker loads C, IR, and assembly from a static asset. Run and compare those samples even when the compile endpoint is unavailable.

## Supported C

| Supported | Details |
| --- | --- |
| Function | One `int kernel(void)` definition with an integer return value |
| Values | 32-bit `int` and `unsigned int` locals, integer literals, and assignment |
| Operations | Addition, subtraction, multiplication, increments, and decrements |
| Arrays | One-dimensional fixed-size integer arrays. Use constant initializer lists or assign elements before reading them |
| Control flow | `if` and loops using equality or inequality. Counted loops with a unit increment and a constant less-than bound are accepted when LLVM can prove the induction value reaches the bound |

Signed arithmetic wraps with this compiler configuration. R7 displays the return as an unsigned 32-bit word. Keep array indexes inside the declared range. Arrays and spills share 64 memory words, and generated programs can have up to 128 instructions. A run that reaches its cycle limit produces a partial trace.

Clang's syntax tree is checked before IR generation. Unsupported constructs such as division, floating point, external calls, arbitrary pointer arithmetic, and general relational branches produce a diagnostic. The deployed compiler does not expose system headers.

## What LLVM does

1. **Validate and emit IR.** Clang produces a syntax tree. The lowerer validates it before Clang emits LLVM IR, so constant folding cannot hide an unsupported source operator.
2. **Prepare the IR.** The C++ lowerer reads IR through LLVM's libraries, promotes eligible locals from memory to SSA values, and uses scalar-evolution analysis to identify counted loop comparisons that can become `BNE`.
3. **Allocate registers and emit assembly.** Block-local values get registers by live interval. Up to two phi values can use reserved registers across edges. Other cross-block values and excess temporaries spill to simulator memory. Edge cycles can require temporary memory slots for parallel copies. R6 and R7 are scratch registers, and R7 holds the return value.

The optional pass replaces eligible multiplications by 2, 3, or 4 with short addition chains. This changes execution-unit use and dependency timing on the CycleScope core. The payoff depends on the kernel and core latencies. A multiply already folded to a literal may show no change. [Lowerer and LLVM pass](../compiler/cycle/lower.cpp) · [Measured examples](../README.md#one-optimization-two-traces)

## Run the compiler locally

Install matching Clang and LLVM development tools. The command below assumes `clang` and `llvm-config` are on your PATH.

```sh
make out/cyclescope-lower LLVM_CONFIG=llvm-config
CLANG=clang npm run dev
```

For a versioned installation, set `LLVM_CONFIG` and `CLANG` to the corresponding executable names or paths. The ordinary local app can step through assembly and precompiled C samples before the lowerer is built.

## Test and regenerate samples

```sh
make out/cyclescope out/cyclescope-lower LLVM_CONFIG=llvm-config
npm test
CLANG=clang node tests/cycle-native.mjs
FILECHECK=FileCheck lit -v tests/lit
CLANG=clang node tools/bake-cycle-samples.mjs
```

The native test suite compares the simulated return against local execution of trusted fixtures with the pass off and on. The `lit` test uses FileCheck to inspect the LLVM pass's IR and assembly output. The hosted app uses compiler and simulator executables to process input. User-generated C binaries are never executed by the server. [Native fixtures](../tests/cycle-native.mjs) · [LLVM pass test](../tests/lit/multiply.ll)

The root Dockerfile packages the compiler with the production app. [Deployment and smoke tests](deployment.md)

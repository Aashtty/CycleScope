# C to CycleScope

Open **C to CycleScope**, enter `int kernel(void)`, and select **Compile C**. Clang generates LLVM IR from your source. The C++ lowerer uses LLVM's IR reader, memory-to-register promotion, and scalar-evolution analysis, then generates CycleScope assembly. **Open in simulator** loads the generated program, which writes its result to R7 and halts. Source locations appear beside generated instructions when debug locations are available.

Use **Compare pass off and on** to run both versions with identical core settings and the same 512-cycle trace budget. Inspect total cycles, IPC, stall cycles, and cache misses. Cycle counts are simulated. A cycle-limited run is a partial trace. The toggle controls the displayed IR and assembly and the version opened in the simulator.

## Supported C

- One function with signature `int kernel(void)`. Values are 32-bit integers. Signed arithmetic wraps for this compiler configuration. R7 displays the result as an unsigned 32-bit word.
- Locals, assignment, integer literals, addition, subtraction, and multiplication. Increments also work as addition.
- Ordinary one-dimensional fixed-size integer arrays. Use constant initializer lists or assign the elements before reading them. Array indexes must stay inside the array.
- `if` and loops with equality or inequality conditions. Canonical counted loops using a unit increment and a constant less-than bound work when LLVM proves the induction range reaches that bound. The lowerer can then use BNE.
- A return statement that yields an integer.

Clang's syntax tree is checked before IR generation, so constant folding cannot hide an unsupported source operator. Operations outside the subset produce a compiler, validation, or lowering error. This prototype covers a bounded C subset. Division, external calls, floating point, arbitrary pointer arithmetic, and general relational branches are outside it. The deployed Clang filesystem has no include paths. The simulator's existing limits remain eight architectural registers including R0, 64 memory words shared by arrays and spills, and 128 instructions.

The lowerer assigns registers to block-local live intervals and keeps up to two phi values in reserved registers across edges. Other cross-block values and excess temporaries spill to simulator memory. Edge moves use temporary spill slots for parallel copies when needed. R6 and R7 are scratch registers, and R7 carries the return value.

## Custom LLVM pass

The optional pass changes multiplication by 2, 3, or 4 into a short addition chain. CycleScope uses different functional units for addition and multiplication, so this changes the instruction dependency graph and resource usage the simulator actually sees. Compare the arithmetic sample first. A multiply already folded to a literal, or a workload limited elsewhere, may show little change. More instructions or a different register-pressure pattern can also hurt performance.

The sample selector loads precompiled C, IR, and assembly from a static asset, so it still works if the compile endpoint becomes unavailable. Test fixtures may run native code locally to establish expected results. The deployed app only runs Clang, the lowerer, and the CycleScope simulator. It never runs native output from user C.

## Local development and deployment

Build the local lowerer with LLVM development libraries and `llvm-config`. The Clang version used for development should match the LLVM version used to build the lowerer.

```sh
make out/cyclescope-lower LLVM_CONFIG=llvm-config
CLANG=clang npm run dev
```

Vercel builds the root multi-stage Dockerfile using its Container Runtime. The final image includes only the web app, the simulator, the LLVM tools and their runtime libraries, and the HTTP handler. The build checks its payload against a 250 MB budget. No external compiler service is required. [Vercel Container Runtime](https://vercel.com/docs/functions/runtimes/container)

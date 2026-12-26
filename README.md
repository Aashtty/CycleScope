# CycleScope

**Write C or assembly and watch a CPU run it one cycle at a time.**

CycleScope is an interactive C++20 simulator of a single out-of-order core. It lets you follow instructions as they issue, wait, execute, and retire. For C programs, Clang and LLVM produce assembly for the same simulated CPU you can control in the browser.

[Open the simulator](https://cyclescope-ivory.vercel.app/) · [Try C to CycleScope](https://cyclescope-ivory.vercel.app/#compiler) · [Read the architecture guide](docs/model.md)

## Try it in two minutes

1. Open **C to CycleScope** and choose **Integer arithmetic** from the precompiled samples. Its C source, LLVM IR, and CycleScope assembly are ready to inspect.
2. Select **Compare pass off and on**. Both runs return **34** in `R7`, and the version with the pass enabled finishes in **18 simulated cycles** instead of 19.
3. Select **Open in simulator**. Step forward, rewind, or click an instruction to see what it was waiting for.

[View the full screenshot](docs/c-to-cycle.png)

<img src="docs/c-to-cycle.png" alt="CycleScope displaying the C source, LLVM IR, generated assembly, and pass comparison" width="720">

## What you can explore

| View | What it lets you inspect |
| --- | --- |
| **Simulator** | Fetch, decode, rename, dispatch, issue, execution, writeback, and retirement. Step or scrub through actual engine snapshots. Inspect the reorder buffer, issue queue, physical registers, branch recovery, and cache. |
| **Analyze my program** | Assemble your own code and see which instructions waited and why. Jump to the relevant cycle or run a suggested comparison with one core setting changed. |
| **C to CycleScope** | Compile a small C kernel, inspect the resulting LLVM IR and assembly, then run it on the simulated core. Trace generated instructions back to C source lines when debug locations are available. |
| **Compare runs** | Compare cycle counts, IPC, stalls, and cache misses. Select a cycle to inspect the events in each run. |

The workbench supports light and dark themes and remembers your choice.

## How it works

```mermaid
flowchart LR
    C["C kernel"] --> LLVM["Clang → LLVM IR"]
    LLVM --> Lower["C++ lowerer · optional LLVM pass"]
    Lower --> ASM["CycleScope assembly"]
    Editor["Assembly editor"] --> ASM
    ASM --> Engine["C++20 CPU simulator"]
    Engine --> Trace["Cycle snapshots"]
    Engine --> Check["Final-state check with an in-order interpreter"]
    Trace --> UI["Browser workbench"]
```

The core models register renaming, out-of-order issue, and in-order retirement. Completed runs are checked against a sequential interpreter. The browser displays snapshots from the same engine used by the CLI.

### One optimization, two traces

The optional **small-multiply pass** lowers eligible multiplications by 2, 3, or 4 into short addition chains. This changes the dependency chain and moves work from the multiplier to the integer ALUs. The comparison holds the simulator settings fixed so you can see the effect of that one compiler change.

| Program | Cycles off → on | IPC off → on | Stall cycles off → on | Cache misses off → on | Return value |
| --- | ---: | ---: | ---: | ---: | ---: |
| Integer arithmetic | 19 → 18 | 0.37 → 0.39 | 14 → 13 | 0 → 0 | 34 |
| Array loop and branch | 190 → 187 | 0.45 → 0.46 | 161 → 159 | 9 → 9 | 48 |

These measurements use the bundled programs, default core settings, and a 512-cycle trace budget. The timings are simulator output. The effect depends on the program and the configured latencies.

## Run locally

Install a C++20 compiler, Make, and Node.js 20 or later. On macOS, the Command Line Tools provide the compiler and Make. The web app has no npm dependencies.

```sh
npm run dev
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The assembly simulator and precompiled C samples work with this setup. To compile your own C locally, install matching Clang and LLVM development tools and build the lowerer. [C compiler setup](docs/c-to-cycle.md#run-the-compiler-locally)

The CLI is available on its own.

```sh
make
./out/cyclescope samples/parallel.asm > /tmp/cyclescope-trace.json
./out/cyclescope --help
```

## Limits and verification

- The model has **one core, eight architectural registers, 48 physical registers, 64 memory words, and a 128-instruction program limit**. Runs have a configurable budget of up to 512 cycles.
- The C frontend supports a documented subset centered on `int kernel(void)`, integer operations, locals, fixed arrays, and restricted conditions and loops. Arrays and register spills share the 64-word memory space. [Supported C and lowering rules](docs/c-to-cycle.md#supported-c)
- The live compiler emits IR and CycleScope assembly. The C++ simulator executes that assembly in the model. Native equivalence tests use trusted fixtures locally.
- `npm test` runs the engine and bundled-sample tests. The LLVM toolchain is needed for the separate native equivalence and `lit`/FileCheck checks. [Test commands](docs/c-to-cycle.md#test-and-regenerate-samples)

## Deployment and documentation

The live app runs the frontend, compiler, and simulator together in one Vercel Hobby container built from the root Dockerfile. Precompiled samples are served as static files. [Deployment and smoke tests](docs/deployment.md)

| Guide | Read it for |
| --- | --- |
| [Technical model](docs/model.md) | ISA semantics, pipeline timing, and engine invariants |
| [C to CycleScope](docs/c-to-cycle.md) | Supported C, LLVM lowering, register allocation, and the optimization pass |
| [CycleScope handbook](docs/handbook.md) | A guided introduction to assembly, CPU architecture, and trace debugging |

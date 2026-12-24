# CycleScope

CycleScope is an interactive model of a single out-of-order CPU core. Write assembly or compile a small C program with Clang and LLVM, then step through the generated instructions and inspect what the CPU actually does. Cycle counts are simulated.

## Run locally

Requires a C++20 compiler, Make, and Node.js 20 or later. The macOS Command Line Tools provide the compiler and Make. There are no npm dependencies.

```sh
npm run dev
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The simulator opens on cycle 8 of Independent execution so you can inspect live instructions immediately. Reset starts at cycle zero. Use the appearance control in the sidebar to switch between light and dark, and use Configuration to adjust the core or reduce motion.

**Analyze my program** explains waits and other events in the assembly you enter. If the trace points to a useful experiment, you can compare your original run with a second run that changes one simulator setting.

**C to CycleScope** takes a supported C function through LLVM IR and CycleScope assembly into the existing simulator. The small-multiply toggle changes the displayed program. The comparison runs with the pass off and on under identical settings. The precompiled sample picker works even when the compiler is unavailable. [C subset and local compiler setup](docs/c-to-cycle.md)

The website replays snapshots from the same executable as the command-line simulator. The local Node server serves the UI and passes assembly to that executable.

## CLI

```sh
make
./out/cyclescope samples/parallel.asm
./out/cyclescope samples/pressure.asm --rob-size 4 --issue-width 2 > pressure.json
./out/cyclescope samples/branch.asm --predictor taken > branch.json
./out/cyclescope --help
```

Pass `-` or omit the file to read from standard input. A simulation result contains the configuration, snapshots starting at cycle zero, an outcome, and the interpreter verification result. Parse and configuration errors go to stderr with exit code 2. A simulated fault or cycle limit is represented in the JSON. Internal invariant or interpreter mismatches produce exit code 1.

## Test and build

```sh
npm test
npm run build
npm start
```

The production build packages the website, docs, samples, local server, and native executable into `dist/`. Build it on the target OS and CPU architecture. The server defaults to loopback and port 3000. Set `PORT` when starting another instance.

## What changed in the simulation

| Sample | Small-multiply pass | Cycles | IPC | Stall cycles | Cache misses | R7 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Integer arithmetic | Off | 19 | 0.37 | 14 | 0 | 34 |
| Integer arithmetic | On | 18 | 0.39 | 13 | 0 | 34 |
| Array loop and branch | Off | 190 | 0.45 | 161 | 9 | 48 |
| Array loop and branch | On | 187 | 0.46 | 159 | 9 | 48 |

These results use the static sample outputs and default core widths and latencies, with a 512-cycle budget. The pass substitutes addition chains for selected small constant multiplies. It changes which execution units the program uses while producing the same return value. The simulator still has eight architectural registers, 64 memory words and a 128-instruction program limit.

![C to CycleScope with source, LLVM IR, assembly and the simulated result comparison](docs/c-to-cycle.png)

## Test the C lowerer

Build the lowerer with a Clang and LLVM development toolchain, then run the trusted native equivalence fixtures and the LLVM pass test.

```sh
make out/cyclescope-lower LLVM_CONFIG=llvm-config
node tests/cycle-native.mjs
lit -v tests/lit
```

Set `CLANG` and `FILECHECK` if their executable names differ on your machine. The test fixtures run native only on the development machine. The public compile endpoint generates IR and assembly without running native user code.

## Deploy to Vercel

Import the repository and deploy from its root. The repository selects Vercel's **Container Runtime** and builds the root Dockerfile. The frontend, LLVM compiler, and C++ simulator run in one Vercel deployment. Precompiled samples are shipped as static files. The build checks the final image payload against a 250 MB budget. No separate worker URL or paid add-on is required.

A protected Hobby preview verified Debian Clang 19.1.7 compiling a fixed C function in 56 ms, with a 243,861,608-byte payload for the smoke-test image. Try the C workflow on the live site. [Live CycleScope](https://cyclescope-ivory.vercel.app/#compiler) · [Vercel Container Runtime](https://vercel.com/docs/functions/runtimes/container)

- [Technical model and module diagram](docs/model.md)
- [CycleScope handbook](docs/handbook.md)
- [Sample programs](samples/)
- [Engine regression tests](tests/engine.test.mjs)

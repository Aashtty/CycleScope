# Archived x86-64 Compiler Lab prototype

The product now uses the LLVM-to-CycleScope workflow. [C to CycleScope](c-to-cycle.md)

Compiler Lab follows a C kernel through LLVM. Run A and Run B use the same source and x86-64 CPU target. Only the optimization level changes.

1. **Clang front end and LLVM passes.** Clang parses freestanding C17, runs the chosen optimization pipeline, and emits LLVM IR with line tables. Applied, missed, and analysis remarks are collected from Clang and link back to the source line. IR counters show stack allocations, loads and stores, and instructions that mention fixed-width vector types.
2. **Instruction selection and code generation.** Clang consumes that exact IR in a second invocation. The IR optimization pipeline is disabled for this invocation, so the displayed IR is the input to target lowering. Code generation follows the selected optimization level and CPU. The assembly pane includes Clang's labels and source-location directives.
3. **Block analysis.** The worker extracts bounded instruction blocks from generated assembly. It recognizes function entries, labels, loop annotations, and control-transfer boundaries. Choose a block under either optimization level. LLVM MCA repeats it 12 times using the same CPU's scheduling model. See reciprocal throughput, resource pressure per repetition, instruction timeline, and full tool output.

A vectorized block can process multiple source iterations. If you know the number of elements processed by the selected block, enter it under **Work items per block** to normalize its reciprocal throughput. Branches, calls, control-flow paths, cache misses, and hardware measurements are outside these block estimates. The modeled x86-64 code and CycleScope's custom assembly simulator have separate timing models.

[Clang optimization remarks](https://clang.llvm.org/docs/UsersManual.html#options-to-emit-optimization-reports) · [LLVM MCA command guide](https://llvm.org/docs/CommandGuide/llvm-mca.html)

## Try it locally

Install Clang and LLVM MCA, then start the worker and web server together. For example, macOS with Homebrew LLVM:

```sh
brew install llvm
llvm_bin="$(brew --prefix llvm)/bin"
CLANG="$llvm_bin/clang" LLVM_MCA="$llvm_bin/llvm-mca" npm run dev:llvm
```

Open [Compiler Lab](http://127.0.0.1:3000/#compiler). Paste a small C function or explicitly load the loop example. Compare **-O0** and **-O2**, then open **Optimization remarks**. Choose a loop block in each build if you want to study the generated work per repetition. The editor accepts freestanding C with up to 16 KiB of source. Use built-in types in place of library headers. Inline assembly makes block analysis unavailable for the affected compilation.

For Debian 13, install `clang-19` and `llvm-19` and set `CLANG=clang-19 LLVM_MCA=llvm-mca-19`. A worker with Clang alone can show IR, assembly, and remarks. The **What does a block cost?** section indicates when LLVM MCA is unavailable.

## Deploy with Vercel

The website, simulator, and compiler proxy are included in `npm run build:vercel`. Run the LLVM worker as a separate Linux container with the supplied Dockerfile. Build from the repository root.

```sh
docker build -f compiler/Dockerfile -t cyclescope-llvm .
docker run --rm --read-only --tmpfs /tmp:rw,noexec,size=32m \
  --memory=512m --cpus=1 --pids-limit=48 --cap-drop=ALL \
  --security-opt=no-new-privileges -p 127.0.0.1:4020:4020 \
  -e LLVM_WORKER_TOKEN cyclescope-llvm
```

Set `LLVM_WORKER_TOKEN` to a strong secret in the shell before starting the container. For a hosted deployment, set the same variable in the worker's environment, direct HTTPS traffic to its listener, and set the following Vercel environment variables:

| Variable | Value |
| --- | --- |
| `LLVM_WORKER_URL` | Base HTTPS URL of the worker |
| `LLVM_WORKER_TOKEN` | Same server-side token used on the worker |

The worker accepts a platform-provided `PORT` and exposes `GET /health` to check tool availability. Rebuild or redeploy the Vercel app after setting its environment variables. The browser calls the same-origin `/api/compiler` route and never receives the token. The existing simulator works independently of the worker.

The worker uses fixed compiler arguments, a closed header-search filesystem, bounded command time and output, and no loading or execution of the generated program. It runs under a non-root user in the provided image. Keep resource limits on the hosted worker and dedicate the container to compilation. [Vercel Build Output API](https://vercel.com/docs/build-output-api)

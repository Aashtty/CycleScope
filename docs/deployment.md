# Deploy CycleScope to Vercel

CycleScope's live build uses the root [Dockerfile](../Dockerfile) and the Container framework configured in [vercel.json](../vercel.json). The container packages the browser assets, Debian Clang and LLVM 19, the C++ lowerer, and the C++ simulator. The deployed HTTP server serves the compiler and simulator on the same origin. The build checks the final image payload against a 250 MB budget. [Vercel Container Runtime](https://vercel.com/docs/functions/runtimes/container)

## Release from Git

1. Connect the repository to a Vercel Hobby project and use the repository root. Use the **Container** framework if the dashboard asks for a preset. The checked-in config already selects it.
2. Push the release commit to the project's production branch. For the existing CycleScope project, that branch is `main`.
3. Wait for the deployment to show **Ready**, then check the public URL. The container handles the LLVM runtime and serves the sample assets. There is no compiler service URL or token to configure. [CycleScope deployments](https://vercel.com/aashtty/cyclescope/deployments)

## Smoke test

| Check | Expected result |
| --- | --- |
| Open **Simulator** and step through **Independent execution** | The pipeline and inspector update after each step |
| Choose **Integer arithmetic** in **C to CycleScope** and compare the pass off and on | Both versions return 34 in R7, with 19 and 18 simulated cycles using default settings |
| Compile `int kernel(void) { return 42; }` and open it in the simulator | The generated program halts with 42 in R7 |
| Compile `int kernel(void) { return 12 / 3; }` | The C validator reports division as unsupported |
| Check the build log | It prints the final image payload before applying the size check |

The precompiled picker reads C source, IR, and assembly from a static file. Running the sample uses the simulator endpoint.

## Production and local builds

| Build | Purpose |
| --- | --- |
| Root `Dockerfile` | The live Vercel deployment with Linux LLVM, the native lowerer and simulator, and the web app |
| `npm run dev` | The local Node development server. Build the lowerer separately for custom C |
| `npm run build` followed by `npm start` | The local `dist/` package. The build includes a locally built lowerer when available |

The older Node Build Output and separate LLVM worker scripts remain in the repository for the [archived x86-64 prototype](compiler-lab.md). For the current product, release through the root Dockerfile.

## When a deployment needs attention

- **The old compiler worker message appears.** Check which commit and framework the deployment used. The current C tab calls `/api/cycle-compile`. Earlier builds used a separate worker on `/api/compiler`.
- **The image exceeds the size budget.** Inspect the image inventory reported by the Docker build. The runtime image is assembled from executables and shared libraries. LLVM libraries should resolve to a single runtime copy.
- **Custom C is unavailable.** Use the precompiled samples to check the simulator, then inspect the compiler request and Vercel runtime logs separately.

The Clang-only Hobby smoke test measured a 243,861,608-byte payload and 56 ms of compile time for a fixed function. A subsequent integrated production build reported 244,496,377 bytes. The live checks covered both bundled samples and a freshly compiled array-and-branch program. Compile time, build size, and simulator cycle counts measure different things.

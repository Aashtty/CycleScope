# CycleScope

CycleScope is an interactive model of a single out-of-order CPU core. Write assembly, step or scrub through its execution, and inspect the register mappings, issue decisions, functional units, and reorder buffer. Cycle counts are simulated.

## Run locally

Requires a C++20 compiler, Make, and Node.js 20 or later. The macOS Command Line Tools provide the compiler and Make. There are no npm dependencies.

```sh
npm run dev
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The simulator opens on cycle 8 of Independent execution so you can inspect live instructions immediately. Reset starts at cycle zero. Use the appearance control in the sidebar to switch between light and dark, and use Configuration to adjust the core or reduce motion.

**Analyze my program** explains waits and other events in the assembly you enter. If the trace points to a useful experiment, you can compare your original run with a second run that changes one simulator setting.

**Compiler Lab** compiles your C kernel at two optimization levels. Explore LLVM IR, source-linked optimization remarks, and x86-64 block estimates with a separate LLVM worker. [Compiler Lab setup and deployment](docs/compiler-lab.md)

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

## Deploy to Vercel

1. Push the project to a Git repository and import it into Vercel.
2. Select **Other** as the framework preset and use the folder containing `vercel.json` as the project root. Leave the Output Directory at its default.
3. Select **Deploy**. The repository config runs `npm run build:vercel`. No environment variables are needed.

The build compiles the C++20 simulator on Vercel's Linux build machine and bundles it in the Node.js function at `/api/simulate`. Vercel serves the web assets and sample catalog as static files. The build emits `.vercel/output/`. Run `npm run build:vercel` locally to inspect that package. For deployment from a Mac, import the repository or run `npx vercel` to build from source on Vercel. The local package contains a Mac executable.

[Vercel project settings](https://vercel.com/docs/builds/configure-a-build) · [Build Output API](https://vercel.com/docs/build-output-api)

- [Technical model and module diagram](docs/model.md)
- [CycleScope handbook](docs/handbook.md)
- [Sample programs](samples/)
- [Engine regression tests](tests/engine.test.mjs)

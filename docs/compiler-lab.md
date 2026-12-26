# Archived x86-64 Compiler Lab prototype

This page records an earlier CycleScope experiment. The current workbench compiles C into assembly for CycleScope's own out-of-order simulator. Its local and Vercel instructions are in the current guides. [C to CycleScope](c-to-cycle.md) · [Deployment](deployment.md)

The prototype sent one C kernel through Clang at two optimization levels, emitted LLVM IR and x86-64 assembly, and used `llvm-mca` to analyze selected assembly blocks. Source-linked optimization remarks helped explain compiler decisions. The block analyzer used the selected CPU's scheduling model to estimate throughput and resource pressure for repeated instruction sequences.

The prototype's browser module, worker, and Dockerfile are retained as historical implementation references. Its separate-worker architecture and x86-64 timing views are outside the current workbench workflow. [Prototype browser module](../web/compiler.js) · [LLVM worker](../compiler/llvm.mjs) · [Worker Dockerfile](../compiler/Dockerfile)

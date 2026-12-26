# CycleScope technical model

CycleScope models a single core and hardware thread with eight architectural and 48 physical registers. Each run starts with zeroed architectural state, a cold cache, fresh predictor counters, and no in-flight instructions. Cycle counts describe this model and are independent of the computer running it.

## Modules and data flow

```mermaid
flowchart LR
    CSource[C kernel] --> Clang[Clang · LLVM IR]
    Clang --> Lower[LLVM lowerer · CycleScope assembly]
    Lower --> Parser[isa.cpp · assembler]
    Source[Assembly source] --> Parser
    Parser --> Code[Decoded program]
    Code --> Core[core.cpp · out-of-order core]
    Code --> Interpreter[isa.cpp · in-order interpreter]
    Core --> Snapshot[main.cpp · JSON snapshots]
    Core --> Final[Architectural comparison]
    Interpreter --> Final
    Snapshot --> CLI[Command-line output]
    Snapshot --> Server[HTTP API · local Node or Vercel container]
    Server --> Browser[web/app.js · workbench and timeline]
```

`isa.cpp` defines the language and architectural semantics. `core.cpp` models timing, speculation, and structure limits. `main.cpp` snapshots native state and verifies every halt and precise fault against the sequential interpreter. The browser can replay, scrub, and compare traces without advancing a simulated core of its own.

The C frontend feeds generated assembly into the same assembler. See [the C guide](c-to-cycle.md) for the supported source language and the optional LLVM pass.

## Instruction set

Opcodes, register names, and labels are case insensitive. Use commas between operands. A label ends with a colon and can prefix an instruction or occupy its own line. A semicolon or `#` starts a comment. Immediates are signed decimal 32-bit integers. Word-address offsets are optional and can use either sign. An input is limited to 32 KiB and 128 instructions.

| Instruction | Effect |
| --- | --- |
| `MOV Rd, imm` | Write the immediate to Rd |
| `ADD Rd, Ra, Rb` | Write Ra + Rb to Rd |
| `ADDI Rd, Ra, imm` | Write Ra + imm to Rd |
| `SUB Rd, Ra, Rb` | Write Ra − Rb to Rd |
| `MUL Rd, Ra, Rb` | Write Ra × Rb to Rd |
| `LD Rd, [Ra + imm]` | Read a word at Ra + imm into Rd |
| `ST [Ra + imm], Rb` | Write Rb to the word at Ra + imm |
| `BEQ Ra, Rb, label` | Branch when Ra and Rb are equal |
| `BNE Ra, Rb, label` | Branch when Ra and Rb differ |
| `HALT` | Stop after retiring prior instructions |

R0 reads as zero and ignores writes. Integer arithmetic and address calculation wrap modulo 2³². The result is displayed as an unsigned decimal word. Only addresses 0 through 63 are mapped. An invalid effective address or reaching the end without HALT produces a precise fault at the head of the ROB. Younger instructions cannot commit, and earlier architectural results remain visible. Invalid assembly is rejected before simulation with a source line number. A run stops at its cycle limit with a partial trace and no verification verdict.

## Cycle transition

Cycle zero is the initial state. A step performs these operations in order, and captures a snapshot at the end:

1. Retire up to retirement width from the head of the ROB if writeback completed in a previous cycle.
2. Write back results completed in the previous execute phase and mark their physical destinations ready.
3. Move newly issued work to Execute, advance functional units, complete operations whose execution deadline has arrived, and recover any mispredicted branches.
4. Issue the oldest ready operations that fit the issue width and free functional-unit capacity. Writeback values from the same cycle are available to this phase.
5. Dispatch renamed entries into the issue queue, rename decoded entries into the ROB, decode fetched entries, then fetch up to the configured width.

The scheduler can look past an older blocked instruction. Renaming and retirement preserve dynamic program order. Decode and rename share a width setting. The fetch and decode buffers each hold twice their respective width. Execution latency L means issue at cycle C, completion during Execute at C + L, and writeback at C + L + 1. All units are non-pipelined and can accept work in the same cycle an older operation finishes. System operations and stores use one execution cycle. Retirement width limits committing completed entries. The model assumes unlimited writeback bandwidth.

### Registers, recovery, and memory

The core maintains committed and speculative rename maps. A renamed destination allocates a physical register and remembers the displaced mapping. At retirement the old mapping is reclaimed. Issue latches operand values, so completed or executing work needs no further access to those source registers. The engine checks that every pending source still refers to its original producer.

Adaptive prediction uses one independent two-bit counter per instruction PC, initialized weakly not-taken and updated at branch retirement. Static always-taken and always-not-taken modes are also available. Fetch can run down a predicted path up to its usual buffer limits. A HALT or end marker stops fetch on its path. A misprediction resolves in Execute, squashes all younger work, releases its speculative destinations, reconstructs the rename map from committed and surviving ROB entries, and redirects fetch in the same cycle.

The data cache has four direct-mapped lines, each holding a word address tag. Load timing depends on whether the tag is present at issue, and the tag is filled at completion. Loads read the architectural backing array upon completion. Stores update that array at retirement and do not allocate cache tags. A load waits for all older stores to retire. This avoids store forwarding and memory disambiguation while preserving memory semantics. Wrong-path loads may leave completed cache fills and may contribute to cache statistics. Speculative stores never update memory.

## Snapshots and invariants

Each run records its configuration alongside snapshots with a cycle and next fetch PC, visible dynamic instructions, front-end buffer, ROB, issue queue, functional-unit occupancy, physical registers, both rename maps, cache tags, predictor counters, events, committed registers and memory, and cumulative metrics. Dynamic IDs are monotonically assigned per fetch and remain stable across stages. A terminal instruction remains visible for the snapshot in which it retires, faults, or is squashed. Its history remains in earlier snapshots. A waiting instruction records the first blocker checked in its current phase.

The engine expects each retired dynamic instruction to follow the prior committed PC, including branch targets, and checks monotonically increasing retirement IDs. It checks physical register ownership and liveness, ROB order and structure sizes, and source readiness before latching operands. It only updates memory from retiring stores. At a halt or precise fault, the independent interpreter must agree on every architectural register, memory word, and termination state. The interpreter shares assembly parsing and low-level word arithmetic helpers with the timed core.

Stall cycles count cycles with at least one recorded issue, front-end, or ROB-head wait. Multiple blockers in one cycle still contribute one stall cycle. Ordinary latency in Execute counts as a wait only when it blocks another modeled action. Branch accuracy counts retired branches. Cache statistics count all valid load probes, including speculative probes. IPC counts all retired instructions including HALT divided by elapsed simulated cycles.

## Scope and tradeoffs

The ISA has no exceptions beyond precise runtime faults, interrupts, privilege, virtual addresses, floating point, vector instructions, or flags. The model leaves out simultaneous multithreading, micro-op decomposition and fusion, instruction caching, virtual memory, translation caches, cache writeback or coherence, multiple memory hierarchy levels, speculative load replays, and execution port conflicts. Predictor state has no aliasing or global history. Functional-unit latencies and capacities are fixed by configuration. Fetch can follow a predicted branch target within the same fetch group. Branch recovery rebuilds the rename map directly and has no fixed penalty beyond squashed work and refilling the pipeline. These choices make cause and effect inspectable in a small program.

## User-program analysis

**Analyze my program** reads the trace for user-assembled source. Findings link to the original instruction and cycle. If the trace supports a timing experiment, the browser sends the same assembly to the same engine with one setting changed and compares both traces. For example, paste [load-overlap.asm](../samples/load-overlap.asm) to study a cold load, the arithmetic that overlaps it, and the add that waits for it.

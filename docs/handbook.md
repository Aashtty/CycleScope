# CycleScope handbook

Learn how to read assembly, predict what a program will do, follow its instructions through an out-of-order CPU, and explain how this project produces and verifies every cycle. You can follow the handbook without prior assembly experience. All cycle counts here are simulated and use the settings specified alongside the example.

## Contents

1. [Get the project running](#1-get-the-project-running)
2. [CPU architecture from first principles](#2-cpu-architecture-from-first-principles)
3. [Read and write CycleScope assembly](#3-read-and-write-cyclescope-assembly)
4. [Write a program with a loop and memory](#4-write-a-program-with-a-loop-and-memory)
5. [Understand the eight pipeline stages](#5-understand-the-eight-pipeline-stages)
6. [Dependencies, renaming, and forwarding](#6-dependencies-renaming-and-forwarding)
7. [Scheduling, resource contention, and the ROB](#7-scheduling-resource-contention-and-the-rob)
8. [Branch prediction and recovery](#8-branch-prediction-and-recovery)
9. [Loads, stores, and the cache](#9-loads-stores-and-the-cache)
10. [Walk through a real CycleScope trace](#10-walk-through-a-real-cyclescope-trace)
11. [Use the workbench and design experiments](#11-use-the-workbench-and-design-experiments)
12. [Configuration and metrics reference](#12-configuration-and-metrics-reference)
13. [How the code works end to end](#13-how-the-code-works-end-to-end)
14. [Read the trace JSON and use the HTTP API](#14-read-the-trace-json-and-use-the-http-api)
15. [Correctness, tests, and debugging](#15-correctness-tests-and-debugging)
16. [Model boundaries and production CPUs](#16-model-boundaries-and-production-cpus)
17. [Extend the project](#17-extend-the-project)
18. [Practice exercises and solutions](#18-practice-exercises-and-solutions)
19. [Explain it in an interview](#19-explain-it-in-an-interview)
20. [Glossary and further reading](#20-glossary-and-further-reading)

## 1. Get the project running

Open a terminal in the CycleScope folder, where `Makefile` and `package.json` live. The project needs a C++20 compiler, Make, and Node.js 20 or later. On macOS, the Command Line Tools provide the compiler and Make. Node uses only built-in modules.

```sh
c++ --version
make --version
node --version
npm run dev
```

Open [the local workbench](http://127.0.0.1:3000). It starts at cycle 8 of **Independent execution** so you can immediately inspect live instructions. Click **Reset** to begin at cycle 0, then **Step one cycle** several times. Press **Control+C** in the terminal to stop the server when you finish.

| Goal | Command or action |
| --- | --- |
| Build the native simulator alone | `make` |
| Discover CLI options | `./out/cyclescope --help` |
| Run an assembly file | `./out/cyclescope samples/parallel.asm` |
| Send assembly on standard input | `printf 'MOV R1, 7\nHALT\n' \| ./out/cyclescope -` |
| Save a trace | `./out/cyclescope samples/parallel.asm > /tmp/cyclescope-parallel.json` |
| Run the regression suite | `npm test` |
| Package the local web app | `npm run build` |
| Start the packaged site after the build | `npm start` |
| Choose another local port | `PORT=3001 npm run dev` |

The local development and packaged servers both default to `127.0.0.1:3000`. Stop the first server or use a different port before starting the second. Build the native executable on the target OS and CPU architecture. [Project README](../README.md)

Choose **C to CycleScope** to use a precompiled sample or compile your own C with the optional LLVM toolchain. Both paths feed assembly to the same core. [C compiler guide](c-to-cycle.md)

## 2. CPU architecture from first principles

### Bits, words, registers, and memory

A bit is a binary digit. Eight bits form a byte. A **word** is the unit of data manipulated by this ISA. CycleScope's word is 32 bits, so exactly 2³² distinct bit patterns fit in it. For example, decimal `13` is binary `1101` and hexadecimal `0xD`. Those are ways of writing the same number. The assembler accepts decimal immediates.

A **register** is a named place to hold one word close to computation. `R1` means the register's name. Its contents might be a number, a memory address, a loop counter, or some other interpretation your program gives it. **Memory** is a collection of indexed locations. CycleScope has 64 memory words at addresses 0 through 63. A load copies a memory word into a register, and a store copies a register value into memory when it retires.

The same 32 bits can represent several things. The pattern `0xffffffff` represents `4294967295` when interpreted as unsigned, or `-1` in 32-bit two's complement. CycleScope accepts negative immediates and displays word values as unsigned decimals. Arithmetic keeps the low 32 bits, so `4294967295 + 1` produces zero, and `0 - 1` produces `4294967295`. Equality branches compare the bit patterns. They work the same way for equality whether you think of a word as signed or unsigned.

### ISA, assembly, and microarchitecture

| Layer | Meaning | CycleScope example |
| --- | --- | --- |
| Instruction set architecture (ISA) | The contract for what instructions do and what state software can observe | `ADD R3, R1, R2` writes the wrapped sum into `R3` |
| Assembly | Human-readable notation for writing instructions | Mnemonics such as `ADD`, operands such as `R3`, labels such as `loop` |
| Architectural state | Values visible under the ISA's execution rules | Registers, memory, the logical next instruction, and termination state |
| Microarchitecture | How an implementation schedules and performs those instructions | Physical registers, issue queue, functional units, ROB, predictor, cache |
| Simulator | A program that models the machine's behavior | C++ code stepping a bounded core and emitting JSON |
| Workbench | An interface for studying the model | A web page that replays those JSON snapshots |

In a hardware ISA, an assembler typically encodes mnemonics into machine-code bits. CycleScope's assembler produces decoded C++ instruction records. Its simulated **Decode** stage still models staging and throughput. There is one record per source instruction, so the PC advances by one instruction index on the sequential path. In a real ISA such as RV32I, the architectural spec defines binary encodings, addresses, available registers, and other rules. [RISC-V RV32I specification](https://docs.riscv.org/reference/isa/unpriv/rv32.html)

### PC, source line, and dynamic instruction ID

The **program counter** (PC) selects an instruction to fetch. In a sequential reading of a program, advance to the next instruction unless a taken branch redirects it. In a speculative pipeline, the **next fetch PC** can run ahead of the last committed instruction. CycleScope internally tracks an expected commit PC separately.

These three numbers answer different questions.

| Number | What it identifies |
| --- | --- |
| Source line | Position in the original text, counting comments and blank lines |
| Instruction PC | Zero-based instruction index in the assembled program |
| Dynamic ID | One fetch of an instruction, numbered in fetch order from 1 |

A loop can execute one static instruction at PC 2 many times. Every fetched copy has the same PC and line, and a fresh dynamic ID. The UI writes IDs in a format like `I03`. JSON stores the number `3`. Squashed IDs can leave gaps in the sequence of retired instructions.

### Clock, pipeline, and parallelism

A **cycle** is one step of the model's clock. A pipeline overlaps work by keeping multiple instructions in different stages. A **superscalar** design can process multiple instructions in the same stage per cycle when resources permit. An **out-of-order** scheduler can send a younger ready instruction to a functional unit while an older instruction waits. **Instruction-level parallelism** is the independent work available within one instruction stream.

CycleScope models one core and one hardware thread. Its parallel activity comes from several instructions from that same stream overlapping. A thread is an instruction stream plus the state needed to continue it. A core is the execution hardware that processes a stream. The browser's playback delay only controls the animation's pace.

**Latency** is the delay for one operation. **Throughput** is the rate at which a resource accepts or completes work. With two integer ALUs and issue width two, two ready integer operations can be issued together. A chain where each operation uses the prior result still has to wait for each link. Since CycleScope's units are non-pipelined, a unit instance stays occupied until its current operation completes.

## 3. Read and write CycleScope assembly

### Syntax and limits

Write one instruction per line. Opcodes, register names, and labels are case-insensitive. Commas separate operands. A label names an instruction index and can appear on the instruction line or on a preceding line. Label names begin with a letter or underscore and continue with letters, digits, or underscores. Blank lines and comments beginning with `;` or `#` are accepted. Use square brackets for an address, as in `[R1]`, `[R1 + 4]`, or `[R1 - 4]`.

The parser accepts up to 128 static instructions and the CLI/API accept up to 32 KiB of source. Immediates are signed decimal integers from `-2147483648` through `2147483647`. A label used by a branch must resolve to an actual instruction. The register set is `R0` through `R7`. `R0` always reads as zero and discards register writes. For instance, a load targeting `R0` still performs its memory access and can fault, while its register result is discarded.

### Every instruction

`Rd` names a destination. `Ra` and `Rb` name register operands. `imm` is an immediate literal. `M[n]` below denotes memory word `n`.

| Syntax | Read operands | Effect |
| --- | --- | --- |
| `MOV Rd, imm` | Immediate | Put the word representation of `imm` in `Rd` |
| `ADD Rd, Ra, Rb` | `Ra`, `Rb` | `Rd = Ra + Rb` |
| `ADDI Rd, Ra, imm` | `Ra`, immediate | `Rd = Ra + imm` |
| `SUB Rd, Ra, Rb` | `Ra`, `Rb` | `Rd = Ra - Rb` |
| `MUL Rd, Ra, Rb` | `Ra`, `Rb` | `Rd = Ra × Rb`, keeping the low 32 bits |
| `LD Rd, [Ra + imm]` | Base `Ra`, offset | `Rd = M[Ra + imm]` |
| `ST [Ra + imm], Rb` | Base `Ra`, offset, data `Rb` | `M[Ra + imm] = Rb` at retirement |
| `BEQ Ra, Rb, label` | `Ra`, `Rb` | Go to `label` if equal, otherwise fall through |
| `BNE Ra, Rb, label` | `Ra`, `Rb` | Go to `label` if different, otherwise fall through |
| `HALT` | None | End the run when this instruction retires |

The effective address is the base plus the offset modulo 2³². The wrapped address must be in 0–63. Incrementing an address by one moves to the next **word**. The model has no separate byte-access instructions. The source instruction set contains two conditional branches. You can get an unconditional branch by comparing `R0` with itself using `BEQ`. You can copy a register with `ADD Rd, Ra, R0` and clear one with `MOV Rd, 0`. A store takes its address expression first and its data register second.

### First program

Paste this in **New program**, click **Assemble program**, and use **Run**. The simulator can also read the same text from a saved `.asm` file.

```asm
; Compute 6 * 7 + 6, store it, then read it back
MOV R1, 6
MOV R2, 7
MUL R3, R1, R2
ADD R4, R3, R1
ST  [R0 + 8], R4
LD  R5, [R0 + 8]
HALT
```

Read left to right by source line. The multiplication produces `R3 = 42`. The add produces `R4 = 48`. The store writes `memory[8] = 48`. The load produces `R5 = 48`. At defaults, the run completes at cycle 27, retires seven instructions, and has one cache miss. For a first timing observation, find the multiply and click its consumer. The consumer's eventual issue depends on the multiply's physical result. The store then depends on the add. In **Machine state → Rename map**, check the committed registers. In **Memory**, check word 8.

### Errors, faults, and the cycle limit

| Situation | Example | Result |
| --- | --- | --- |
| Assembly error | `ADD R8, R1, R2` or an undefined branch label | Line-numbered error before cycle 0 |
| Configuration error | Issue width 0 or a miss latency below hit latency | Validation error before the run |
| Precise runtime fault | `LD R2, [R0 + 64]` | Fault becomes architectural when the instruction reaches the ROB head |
| End of source reached | A path falls off the assembled program without `HALT` | Internal `END` marker eventually produces a precise fault |
| Cycle limit | An infinite loop uses up the configured cycle budget | Partial trace with outcome `cycle-limit` and verification `null` |
| Normal completion | `HALT` retires on the actual path | Outcome `halted`, final state checked against the interpreter |

A wrong-path `HALT`, invalid address, or internal `END` can be encountered speculatively. An older branch can squash it before any architectural termination takes place.

## 4. Write a program with a loop and memory

The following program initializes three consecutive memory words, adds them with a loop, and stores the sum. It shows register roles similar to those a compiler might assign for an array traversal.

```asm
MOV R1, 10
MOV R2, 4
ST  [R1], R2
MOV R2, 7
ST  [R1 + 1], R2
MOV R2, 9
ST  [R1 + 2], R2

MOV R3, 3
MOV R4, 0
loop:
    LD   R5, [R1]
    ADD  R4, R4, R5
    ADDI R1, R1, 1
    ADDI R3, R3, -1
    BNE  R3, R0, loop

ST [R0 + 20], R4
HALT
```

The loop reads one word at a time. `R1` is the moving address, `R3` is the count, `R4` accumulates the sum, and `R5` holds the current element. `R2` is temporary storage for initialization. The final store writes the sum to a separate word.

| Iteration | Word read | Value | Running sum | Counter after decrement | Branch taken |
| --- | --- | --- | --- | --- | --- |
| 1 | 10 | 4 | 4 | 2 | Yes |
| 2 | 11 | 7 | 11 | 1 | Yes |
| 3 | 12 | 9 | 20 | 0 | No |

At default settings, the final register array is `[0, 13, 9, 0, 20, 9, 0, 0]` and memory word 20 is 20. The run halts at cycle 42 and retires 26 instructions. The accumulator has a true dependency across iterations. Pointers and counters also depend on their previous iterations' updates. Renaming tracks each of those distinct values as the same source lines recur. A loop written in this shape executes its body at least once, so add a zero-count test before `loop` if the count starts at zero.

When writing your own program, decide which words and registers are inputs and outputs. Predict the final state by hand on a small input. Use a label to name each branch target and a `HALT` on each intended terminating route. After verifying the result, vary hardware settings to study timing.

## 5. Understand the eight pipeline stages

| Stage | What happens | What to look for |
| --- | --- | --- |
| Fetch | Read the decoded instruction at the next fetch PC, assign an ID, and choose the predicted next PC | New IDs and `predict` events for branch instances |
| Decode | Move fetched work into the decode portion of the front buffer | Instructions waiting to acquire ROB entries |
| Rename | Capture physical sources, allocate a physical destination when needed, and reserve a ROB entry | New mappings and physical destinations marked pending |
| Dispatch | Move renamed work into the issue queue when there is room | A queue entry that can be checked for readiness |
| Issue | Select eligible instructions, copy operand values, and reserve the appropriate execution unit | `issue` events and latched operands in the inspector |
| Execute | Advance an operation through its configured latency, calculate results and addresses, and resolve branches | Completion, branch resolution, and loads filling cache tags |
| Writeback | Publish a completed result to its physical register and mark it ready | `forward` events and wakeup of consumers |
| Retire | Commit completed instructions from the head of the ROB in program order | Committed registers, memory writes, halt, or a precise fault |

A snapshot shows the state **after** all phases of a cycle. Inside `Core::step()`, the update order is `retire → writeback → execute → issue → dispatch → rename → decode → fetch`. Updating from the back of the pipeline toward the front keeps a newly fetched instruction from crossing several stages in one step. It also lets a writeback early in the step feed an issue decision later in that same step. A rename at cycle 3 can enter the queue at 4 and issue at 5 if the path is clear.

For a unit with latency `L`, an instruction issuing at cycle `C`:

1. Appears in **Issue** in the snapshot at `C`.
2. Appears in **Execute** beginning at `C + 1` and finishes during Execute at `C + L`.
3. Enters **Writeback** at `C + L + 1`. The same cycle's scheduler can use a published value.
4. Can retire starting at `C + L + 2` if it reaches the head and fits the retirement width.

For example, a default one-cycle ALU operation issuing at cycle 5 executes and completes at 6, writes back at 7, and can retire at 8. A four-cycle multiply that issues at 7 completes at 11, writes back at 12, and can retire at 13. Seeing a result in the inspector at completion and seeing its physical register become ready at writeback are separate observations.

Two further states appear in the trace. **Squashed** marks work discarded during recovery. **Fault** marks a runtime fault that has reached the ROB head. Squash, fault, and retire entries appear in the snapshot where the transition happens, and the prior snapshots preserve their history.

## 6. Dependencies, renaming, and forwarding

### Read and write hazards

A **dependency** is a relationship between instructions. A **hazard** is a timing situation where executing operations in the wrong way would violate that relationship or exceed a resource. Program order is the order a sequential interpreter follows along the actual path.

| Relationship | Example in program order | What the core must do |
| --- | --- | --- |
| RAW, read after write | `MUL R3, R1, R2` then `ADD R4, R3, R1` | The add needs that version of `R3` |
| WAR, write after read | `ADD R4, R3, R1` then `MOV R1, 9` | The add must observe the earlier `R1` |
| WAW, write after write | `MUL R3, R1, R2` then `MOV R3, 7` | The final `R3` comes from the younger writer |
| Control | A branch followed by two possible paths | Keep architectural effects on the resolved path |
| Memory | Store to an address, then load that address | The younger load must observe the correct store |
| Structural | Two ready multiplies and one multiplier | Schedule within available capacity |

RAW is a true data dependency. WAR and WAW arise because instructions reuse architectural register names. Renaming gives separate physical destinations to distinct writes, allowing their execution to overlap while preserving each read's intended version. [Berkeley BOOM rename stage](https://docs.boom-core.org/en/latest/sections/rename-stage.html)

### Follow physical register ownership

At reset, both maps hold `R0 → P0` through `R7 → P7`. These eight physical registers own the initial committed values. The allocator finds the first unused physical register for each new destination other than `R0`. Physical register names `P0` through `P47` belong to the simulator, while assembly names `R0` through `R7` belong to the ISA.

Try this sequence in the editor.

```asm
MOV R1, 3
MOV R2, 4
MUL R3, R1, R2
ADD R4, R3, R1
MOV R1, 9
MOV R3, 7
ADD R5, R1, R3
HALT
```

1. The first two writes get `P8` and `P9`. The multiply gets `P10` for the old version of architectural `R3`.
2. The first add captures `P10` and `P8` when it renames. It waits on `P10`, even while later instructions change the current mappings.
3. The later `MOV R1, 9` writes a different physical register. The later `MOV R3, 7` also writes a different physical register. The younger add captures both of those new mappings.
4. The two later moves issue at cycles 7 and 8. The younger add issues at 10. The older add issues at 12, when the multiply writes back. At retirement it produces `R4 = 12 + 3 = 15`. The younger add produces `R5 = 9 + 7 = 16`.
5. The final state includes `R1 = 9`, `R3 = 7`, `R4 = 15`, and `R5 = 16`. All of that follows the program's sequential meaning.

The **speculative map** tells later renames which physical value they should read. The **committed map** points to values belonging to already retired work. In the core, renaming captures sources before replacing a destination mapping. This makes `ADDI R1, R1, 1` read the old `R1` and write a new physical `R1`.

Each ROB entry remembers the overwritten mapping. At retirement, replace the committed mapping and free the old physical register. In-order retirement makes this safe because older readers have already passed the point where they need that value, and younger renames have either captured the appropriate version or will see the new mapping. An issuing operation copies its operand values into the dynamic instruction record. It can keep using those values after the physical name is eventually recycled. A branch squash frees younger speculative destinations and reconstructs the map from the surviving entries.

**Forwarding** here means that writeback publishes a physical value early enough for a dependent instruction to issue during the same simulated cycle. If a consumer's `wait` says `Waiting for P10 from I3`, look at `I03` for the producer. Check when `P10` becomes ready and compare that cycle with the consumer's issue and the producer's later retirement.

## 7. Scheduling, resource contention, and the ROB

The **issue queue** answers “What can start now?” The **reorder buffer**, or **ROB**, answers “What can commit now?” A renamed instruction acquires its ROB entry, then dispatches into the issue queue. When it issues, it leaves the issue queue and keeps its ROB entry. Once the instruction has written back, it can commit when every surviving older instruction has retired. This explains why the workbench can show a nearly empty issue queue and a full ROB at the same time. [Berkeley BOOM issue unit](https://docs.boom-core.org/en/latest/sections/issue-units.html) · [Berkeley BOOM reorder buffer](https://docs.boom-core.org/en/latest/sections/reorder-buffer.html)

### How the scheduler decides

Each cycle, the engine counts occupied units and scans the issue queue by increasing dynamic ID. It checks an instruction's operands first. For a load it then checks for any older store still in the ROB. Next it checks availability of that instruction's functional unit. Finally it checks the cycle's remaining issue slots. If any check fails, the instruction waits and the scheduler can consider younger entries. A fresh dispatch joins the queue after that cycle's issue phase.

| Unit | Operations | Default instances | Default execution latency |
| --- | --- | --- | --- |
| Integer ALU | `MOV`, `ADD`, `ADDI`, `SUB` | 2 | 1 |
| Multiplier | `MUL` | 1 | 4 |
| Load / Store | `LD`, `ST` | 1 | Load hit 2, load miss 8, store 1 |
| Branch | `BEQ`, `BNE` | 1 | 1 |
| Control | `HALT`, internal `END` | 1 | 1 |

A free multiplier cannot issue an ALU instruction. The issue width is the global cap across all unit types. A unit releases its occupied slot in the Execute phase when the operation completes. A different operation can reserve the slot later in that cycle, while writeback of the completed operation happens the next cycle. This is why a **Units** card can show a new occupant even though **Execute** still displays the completed operation.

### How retirement protects program order

The front of the ROB is its **head**. The commit phase looks only at that head, and stops at the first entry that is still waiting for writeback. If it commits an entry, it can look at the next one, up to the cycle's retire width. Every normal retirement follows the next PC of the architectural path and increases the last retired dynamic ID.

Imagine a load at the head that needs eight cycles, followed by four independent integer operations. The younger operations can complete during the load and sit in Writeback. If the ROB has just four slots, those completed operations can occupy scarce entries until the load is ready to retire. Rename then has nowhere to place incoming instructions. The decode and fetch buffers can fill behind it. This propagation is **backpressure**. Use the **ROB pressure** preset to see it.

The ROB caps the number of renamed, unretired instructions. Additional fetched and decoded instructions can reside in the front-end buffers. Each buffer holds twice its corresponding fetch or decode width. A larger ROB helps only when work is available further ahead and the rest of the core has resources to run it. Increasing it can leave a true dependency chain unchanged.

### Read the reason before changing a knob

| Wait text or symptom | What it means | Where to inspect |
| --- | --- | --- |
| `Waiting for P… from I…` | The named producer has yet to write a physical operand | Inspector and Physical registers |
| `Waiting for an older store to retire` | The conservative memory ordering rule blocks this load | ROB, source, and memory |
| `… is busy` | All instances of the required unit are occupied when issue considers the instruction | Units and Execute |
| `Issue width exhausted this cycle` | Eligible operations have already consumed all issue slots | Cycle events and Configuration |
| `Issue queue is full` | A renamed instruction cannot dispatch | Core queues → Issue queue |
| `Reorder buffer is full` | A decoded instruction cannot reserve a ROB slot | Reorder buffer and its head |
| `Decode buffer is full` | Decode has run out of buffered space for fetched instructions | Fetch and Decode |
| `ROB head is blocking completed younger instructions` | Retirement is held by the oldest entry while younger work has written back | Reorder buffer head and Writeback |

The allocator also has a `No free physical register` guard. With 48 physical registers, eight committed mappings, and at most 40 ROB entries, the ROB's capacity check normally catches a full destination window first. This is a useful distinction if you change the structure sizes.

A wait label shows one blocker for the operation during the corresponding phase, using the check order above. A newly dispatched entry has not yet had its first issue check. During a long stall, the label can persist even though the event log reports the same reason only when it changes. At the end of the cycle, a wait count can describe checks that happened before other phases changed occupancy.

## 8. Branch prediction and recovery

### Follow control flow and make a prediction

A conditional branch either **takes** its named target or **falls through** to the next instruction. Its actual decision needs the values of two operands, which may arrive well after fetch. The instruction stream beyond that branch is **speculative** until the core resolves it. Predicting a direction keeps fetch and the pipeline moving while the operands are pending. [Berkeley BOOM branch prediction](https://docs.boom-core.org/en/latest/sections/branch-prediction/index.html)

CycleScope has three predictor modes.

| Mode | Decision at fetch | Training |
| --- | --- | --- |
| `taken` | Fetch the label target | Static |
| `not-taken` | Fetch the following PC | Static |
| `adaptive` | Use the branch PC's two-bit counter | Update the counter when that branch retires |

The adaptive counter starts at 1 for every PC. A taken retirement increments it up to 3. A fall-through retirement decrements it down to 0. The middle states make one atypical outcome less disruptive to a strong prediction.

| State | Meaning | Predict |
| --- | --- | --- |
| 0 | Strongly not taken | Fall through |
| 1 | Weakly not taken | Fall through |
| 2 | Weakly taken | Target |
| 3 | Strongly taken | Target |

Fetch can follow a predicted target inside the same fetch group. Several instances of a loop branch can be in flight simultaneously. The prediction is recorded per dynamic instance at fetch, and a later update to the counter affects future fetches. This is why knowing the actual outcomes alone gives only part of the adaptive timing story.

### Recover from a misprediction

1. Execute evaluates the actual branch condition using its latched operands.
2. If the actual direction differs from the recorded prediction, the core records a `branch-miss` and sets the next fetch PC to the correct target or fall-through.
3. Younger live instructions are marked **Squashed**, removed from the front buffer and queues, and lose their speculative physical destinations. This can include completed instructions waiting in Writeback.
4. The speculative rename map is rebuilt by starting with the committed map and applying the destinations of the surviving ROB entries in order.
5. Fetch can start the correct path later in that cycle. New copies receive new IDs. An apparent next-PC jump can include the instructions fetched after the redirect in that same snapshot.

An on-path branch may resolve before an older instruction has retired. If that branch is younger than an earlier mispredicted branch, it too can be squashed. Branch accuracy uses **retired** branch instances. Recovery events and the cumulative squash count can also reflect speculative work.

### Experiment with a five-iteration loop

Use `samples/branch.asm` in the CLI or load **Branch misprediction** in the simulator. The loop starts at five and decrements a counter. The five actual outcomes are taken, taken, taken, taken, fall-through. Every completed run ends with `R1 = 0`, `R2 = 10`, `R3 = 10`, and 19 retired instructions.

| Predictor | Cycles | Correct retired branches | Squashed instructions |
| --- | --- | --- | --- |
| Always taken | 26 | 4 / 5 | 19 |
| Always not taken | 41 | 1 / 5 | 8 |
| Adaptive | 36 | 2 / 5 | 19 |

Always taken lets the front end fetch successive loop iterations. Its one exit miss discards a larger batch of speculative work. Always not taken repeatedly fetches the short fall-through path, including a HALT that stops speculative fetch. This produces more recovery episodes with fewer instructions discarded per episode. Squash count, predictor accuracy, and total cycles measure different effects.

To watch one recovery in detail, run the sample with `--predictor not-taken` and scrub to cycle 10. The first dynamic branch, `I05`, resolves as taken. Fetch redirects to PC 2 and two younger instructions are squashed. Step backward to see the prior speculative state and forward to see the refilled pipeline. [Branch sample](../samples/branch.asm)

## 9. Loads, stores, and the cache

### Start from the single-thread memory rule

A load should see the value left by the newest older store to that address, or the starting value if there was none. CycleScope achieves this by waiting for every older store to retire before issuing a load. Even different-address stores can cause this wait. A valid store calculates and records its address and data before writeback, then changes the backing array only when it retires. A load samples the backing array when it completes. Younger stores cannot retire ahead of that older load, so the load observes the right sequential value.

A more detailed load/store unit can track addresses of pending operations, forward data from an older matching store, and allow a load to pass older stores to unrelated addresses. Those designs require extra tracking and handling for memory-order violations. CycleScope's rule makes memory ordering predictable in a small trace. [Berkeley BOOM load/store unit](https://docs.boom-core.org/en/latest/sections/load-store-unit.html)

### Understand each cache entry

CycleScope models a four-line **direct-mapped** data cache for load timing. Each line holds the tag of one word address. The line index is `word address % 4`. A matching full address tag means a hit. A cold or conflicting tag means a miss. A load probes when it issues and fills the line when it completes. The architectural memory array owns the actual data. Stores update that array at retirement and leave tag allocation to loads.

| Word | Line index | Example consequence |
| --- | --- | --- |
| 0 | 0 | Loading it puts the tag `0` in line 0 |
| 4 | 0 | Loading it replaces tag `0` with tag `4` |
| 1 | 1 | It can occupy its own line alongside word 4 |
| 12 | 0 | It also competes for line 0 |

Try the three loads below. With the default single memory unit, the first load finishes and fills its tag before the next load's probe. Each probe misses because the previous completed load held the conflicting tag. The final line 0 tag is 0.

```asm
LD R1, [R0]
LD R2, [R0 + 4]
LD R3, [R0]
HALT
```

A cache hit changes timing only. The word comes from the backing array in both cases. A wrong-path load that has completed can leave a speculative fill behind. Its probe can also count in the hit/miss metrics. A squashed store has no architectural memory effect. Invalid addresses bypass the valid-load tag lookup and are handled as faults.

### Isolate the latency effect

For **Long-latency load**, the first store writes 9 to word 12. The first load from word 12 issues at cycle 10, after the store retires. The next access hits after that load fills the cache. The early independent ALU work has already issued before cycle 10 in this preset. The second load can issue in the exact completion cycle because Execute fills the tag before the scheduler probes it.

| Configuration | First load completes | First dependent add issues | Final cycle | Cache probes |
| --- | --- | --- | --- | --- |
| Miss latency 8 | 18 | 19 | 24 | One miss and one hit |
| Miss latency 16 | 26 | 27 | 32 | One miss and one hit |

Paste the program below into **Analyze my program** to see independent issue during a cold miss. The `MUL` and the `ADDI` depend on `R2` and `R3`, while the final `ADD` needs the slow load result as well. [Example source](../samples/load-overlap.asm)

```asm
LD   R1, [R0 + 12]
MOV  R2, 3
MUL  R3, R2, R2
ADDI R4, R3, 1
ADD  R5, R1, R4
HALT
```

With defaults, the cold load issues at cycle 5 and completes at cycle 13. The independent multiply issues at cycle 7 and the independent increment issues at cycle 12. The final add waits until cycle 14 and computes `R5 = 10` because memory starts at zero. The run halts at cycle 17. Use Cycle events to check the issue of each independent instruction against the load's timestamps. [Memory sample](../samples/memory.asm)

## 10. Walk through a real CycleScope trace

Use **Independent execution** or `samples/parallel.asm` at defaults. The first four instructions are two moves followed by a multiply and add that both read the moves' results. The multiply and add have separate destinations and different unit types. Later work combines their results, stores the final word, and halts. [Parallel sample](../samples/parallel.asm)

| Cycle | What to look at | Why it happens |
| --- | --- | --- |
| 0 | Empty buffers, registers zero, `R0 → P0` through `R7 → P7` | Reset state |
| 1 | `I01` and `I02` in Fetch | Fetch width two |
| 3 | The moves rename to `P8` and `P9` | First two free physical destinations |
| 5 | Both moves issue together | Two ready operations, two ALUs, and two global issue slots |
| 6 | `I03` and `I04` wait in Dispatch | The move results are still in Execute |
| 7 | The moves write back. `I03` and `I04` issue together | Same-cycle forwarding wakes both consumers |
| 8 | Both moves retire. The multiply and add are in Execute. `I05` issues | Default opening snapshot, with 2 retired, IPC 0.25, and 3 recorded wait checks this cycle |
| 9 | `I04` is in Writeback, `I03` still in Execute | The add has shorter execution latency |
| 10–11 | `I04` remains ready behind the multiply, along with other younger completed operations | ROB head must reach Writeback first |
| 12 | `I03` writes back, and dependent `I07` issues | Its `P10` operand becomes ready |
| 13 | `I03` and then `I04` retire together | Both have written back and retirement width is two |
| 14 | `I07` writes back and its consuming store `I08` issues | Store captures the forwarded value 103 |
| 17 | The store and HALT retire | Memory word 8 becomes 103 and the trace ends |

Try clicking `I04` at cycle 9 and then `I03`. Both started together at cycle 7. The add's physical destination `P11` is ready earlier, even though the committed register `R4` updates at cycle 13. At the end, the committed register array is `[0, 12, 7, 84, 19, 4, 3, 103]`. Nine retired instructions over 17 cycles gives IPC `9 / 17 ≈ 0.529`. The native engine verifies the final registers and memory against its sequential interpreter.

To reproduce or inspect the run outside the browser:

```sh
./out/cyclescope samples/parallel.asm > /tmp/cyclescope-parallel.json
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const trace = JSON.parse(readFileSync("/tmp/cyclescope-parallel.json", "utf8"));
  const c = trace.snapshots[8];
  const end = trace.snapshots.at(-1);
  console.table(c.instructions.map(({id, op, stage, wait}) => ({id, op, stage, wait})));
  console.log("Final", end.cycle, end.architecture.registers, end.architecture.memory[8], trace.verified);
'
```

## 11. Use the workbench and design experiments

### Controls and panels

| Control or panel | How to use it |
| --- | --- |
| Sample programs | Load ready-made traces for independent work, a dependency chain, memory latency, branch misses, or ROB pressure |
| New program and Edit assembly | Enter source, see parser errors in the dialog, and assemble a new trace starting from cycle 0 |
| Reset, Step backward, Run/Pause, Step one cycle | Change the displayed cycle. At the end, **Run** starts the trace again from cycle 0 |
| Scrubber and speed | Jump to a snapshot or adjust replay pace. On narrow screens, scroll the pipeline horizontally |
| Source code | Follow the current stage associated with each displayed line. Loop iterations can share a line, so click the dynamic ID in a pipeline stage to inspect a specific instance |
| Instruction pipeline | Click a chip to select that dynamic instruction. A recovery strip displays the instructions squashed in that snapshot |
| Core queues | Switch among ROB, issue queue, and unit occupancy. The dot in the ROB table marks the head |
| Inspector | See the instruction, stage, unit, destination, physical sources, produced values, address or prediction when relevant, and its current wait. A clickable operand leads to its producing instruction |
| Physical registers | Inspect which physical slots are free, ready, or pending |
| Rename map | Compare current speculative names against committed physical names and architectural values |
| Cache, Memory, Cycle events | See cache tags and totals, architectural memory words, or events for the current cycle |
| Appearance | Switch light/dark themes. The browser remembers the choice locally |
| Configuration | Adjust widths, buffers, resources, latencies, predictor, and cycle limit. Applying it generates a fresh trace. Reduced motion is available here and the interface respects the OS preference |
| Compare runs | Run the same source under two visible configurations. Compare totals, select a timeline cell, and read the corresponding events |
| C to CycleScope | Inspect the LLVM IR and generated assembly for a small C kernel. Open a generated program in the simulator or compare traces with the small-multiply pass off and on |
| Analyze my program | Assemble your source to see recorded waits, cache misses, and branch recovery. Jump to a finding in the simulator, or run a suggested experiment with the same assembly and one adjusted setting |

Keyboard controls include **Left Arrow** and **Right Arrow** for stepping, **Home** for reset, **Space** for run/pause when focus is outside a control that handles Space, and **Escape** to close a dialog. The keyboard button in the top bar lists shortcuts. Backward stepping selects an earlier snapshot from the completed trace, so it can recover the precise displayed state of speculative work before a branch recovery.

### Run a controlled comparison

1. Decide what you want to measure. For example, how much of the parallel preset benefits from issue width two?
2. Keep the source and other settings fixed. Set Run A issue width to 2 and Run B to 1.
3. Record the final cycles, retired count, IPC, and interpreter verification. The parallel preset takes 17 cycles at width 2 and 18 cycles at width 1 under otherwise default settings. Both runs retire 9 instructions and store 103 at word 8.
4. Open the first activity difference in the comparison. For this experiment, cycle 5 is where Run A can issue both moves and Run B can issue just one.
5. Use the detailed simulator, configuration, and the Inspector to explain the downstream dependencies. The end-to-end difference reflects overlap, retirement, and the work actually available to issue.

The comparison detects the first distinct issue, retire, cache, recovery, or fault signal, or the first cycle available in only one trace. Each signal uses its event type and the instruction's PC and opcode, plus cache and squash details where relevant. Internal differences such as a rename-map change can happen before the first comparison marker. For same-source comparisons, verify key final values as well as timing. For different-source comparisons, decide which outputs should be equivalent.

| Experiment or preset | What to vary | Observed result at stated settings |
| --- | --- | --- |
| Dependencies | Compare the built-in serial source with the two-chain source | Both produce `R7 = 28`. Serial takes 20 cycles and retires 8. Two-chain takes 16 cycles and retires 9. Intermediate registers differ by construction |
| Branch prediction | Compare the same loop with `taken` and `not-taken` | 26 vs. 41 cycles. Both retire 19. See the resolution and squash counts in section 8 |
| Memory latency | Run `load-overlap.asm` with miss latency 8 vs. 16 | 17 vs. 25 cycles. The multiply issues at cycle 7 in both runs. The final add issues at cycle 14 vs. 22 and produces `R5 = 10` in both |
| ROB pressure | Compare a ROB of 4 entries against 16 | 25 vs. 19 cycles. In the four-entry run, `I05` first reports a full ROB at cycle 5. Both end with word 21 equal to 8 |
| Parallel throughput | Change issue width from 2 to 1 | 17 vs. 18 cycles. Examine the cycle 5 pair and the shared consumers |

IPC measures all instructions retired per cycle in this model. For two programs doing equivalent work with different instruction counts, compare total cycles to complete that work and note the instruction counts as context. [Sample catalog](../samples/catalog.json)

## 12. Configuration and metrics reference

### Configuration knobs

All latency values are in simulated execution cycles. All widths are per cycle. The defaults below apply to a fresh CLI run and the default workbench configuration. The **ROB pressure** preset overrides the ROB capacity to 4.

| Setting | CLI flag | API input field | Default | Valid range or choices |
| --- | --- | --- | --- | --- |
| Fetch width | `--fetch-width` | `fetchWidth` | 2 | 1–4 |
| Decode and rename width, each | `--decode-width` | `decodeWidth` | 2 | 1–4 |
| Issue width | `--issue-width` | `issueWidth` | 2 | 1–4 |
| Retire width | `--retire-width` | `retireWidth` | 2 | 1–4 |
| ROB capacity | `--rob-size` | `robSize` | 16 | 2–40 |
| Issue queue capacity | `--queue-size` | `queueSize` | 12 | 1–32 |
| Integer ALU latency | `--alu-latency` | `aluLatency` | 1 | 1–16 |
| Multiply latency | `--mul-latency` | `mulLatency` | 4 | 1–32 |
| Branch latency | `--branch-latency` | `branchLatency` | 1 | 1–16 |
| Cache hit latency | `--hit-latency` | `hitLatency` | 2 | 1–32 |
| Cache miss latency | `--miss-latency` | `missLatency` | 8 | Hit latency through 64 |
| Integer ALU instances | `--alu-units` | `aluUnits` | 2 | 1–4 |
| Multiplier instances | `--mul-units` | `mulUnits` | 1 | 1–4 |
| Load/store instances | `--memory-units` | `memoryUnits` | 1 | 1–4 |
| Branch unit instances | `--branch-units` | `branchUnits` | 1 | 1–4 |
| Control unit instances | `--control-units` | `controlUnits` | 1 | 1–4 through CLI/API |
| Branch predictor | `--predictor` | `predictor` | `adaptive` | `adaptive`, `taken`, `not-taken` |
| Cycle limit | `--cycles` | `cycles` | 256 | 1–512 |

The native JSON output records the effective settings. It groups the five unit capacities in `config.capacities`, ordered Integer, Multiply, Memory, Branch, Control. The **Compare runs** form exposes a subset of the full settings (issue width, ROB size, ALU and multiply latencies, cache hit/miss latencies, and predictor). The remaining settings come from the selected baseline. To compare any valid combination, use the CLI or the HTTP API.

### What the metrics count

| Metric | Definition and interpretation |
| --- | --- |
| Cycles elapsed | Index of the displayed snapshot. Cycle 0 is the initial state |
| Retired instructions | Dynamic instructions committed in program order, including a retiring HALT |
| IPC | `retired / elapsed cycles`. The UI displays zero at cycle 0 |
| Waiting this cycle | Number of recorded wait checks in the current step, including queue, front-end, and ROB-head reasons |
| Stall cycles | Cumulative number of cycles with at least one recorded wait. A single stall cycle can contain multiple wait reasons and useful work |
| Branch accuracy | `correct / branches` across retired branches. Shown as a dash before any branch retires |
| Cache hits and misses | Valid load probes at issue, including speculative ones. One completing run can contain both useful and wrong-path probes |
| Squashed | Cumulative dynamic instructions discarded in recovery, including flushes on precise faults |

A long unit execution with nothing else waiting can consume cycles without adding a stall cycle. A higher stall count can coexist with a shorter runtime if the core overlaps more useful work. Use counts to locate mechanisms, then read the timeline to establish which mechanism delayed the completion you care about.

## 13. How the code works end to end

```mermaid
flowchart LR
    K["C kernel"] --> L["Clang and LLVM lowerer"]
    L --> A["C++ assembler"]
    S["Assembly source"] --> A
    A --> P["Decoded instructions"]
    P --> C["Timed C++ core"]
    P --> I["Sequential interpreter"]
    C --> V["Final architectural comparison"]
    I --> V
    C --> J["Cycle JSON"]
    V --> J
    J --> CLI["CLI standard output"]
    J --> N["HTTP API"]
    N --> B["Browser replay"]
```

### Repository tour

| Path | Responsibility | Where to start reading |
| --- | --- | --- |
| [engine/isa.hpp](../engine/isa.hpp) | Constants, opcodes, instruction and architectural-state types | `Instruction`, `Architecture`, `Word` |
| [engine/isa.cpp](../engine/isa.cpp) | Grammatical parsing, label resolution, ISA operations, and sequential interpreter | `assemble()`, `interpret()`, `arithmetic()` |
| [engine/core.hpp](../engine/core.hpp) | Configurations, stage and unit types, dynamic instructions, and core state | `Config`, `Dynamic`, `Physical`, `Core` |
| [engine/core.cpp](../engine/core.cpp) | Pipeline phases, allocation, scheduling, speculation, cache timing, and invariants | `Core::step()`, then the phase methods |
| [engine/main.cpp](../engine/main.cpp) | CLI arguments and exit codes, JSON output, final-state check | `main()`, `run()`, `snapshot()` |
| [compiler/cycle/lower.cpp](../compiler/cycle/lower.cpp) | LLVM IR validation, optional pass, register allocation, and assembly emission | `Lowerer` and `SmallMultiplyPass` |
| [server.mjs](../server.mjs) | Local routing for assets, assembly simulation, and C compilation | `/api/simulate` and `/api/cycle-compile` |
| [deploy/cycle/main.go](../deploy/cycle/main.go) | Hosted API and file serving inside the Vercel container | `compile()` and `simulate()` |
| [web/index.html](../web/index.html) | Workbench markup, dialogs, controls, and app views | Pipeline and transport markup |
| [web/app.js](../web/app.js) | Trace fetch, render, playback, instruction history, comparison, theme settings | `requestTrace()`, `loadProgram()`, `render()`, `stepTo()` |
| [web/styles.css](../web/styles.css) | Themes, layout, stage styling, viewport adaptations, reduced-motion rules | Theme variables and media queries |
| [web/icons.js](../web/icons.js) | Inline icon assets | `icon()` |
| [samples/](../samples/) and [sample catalog](../samples/catalog.json) | Assembly examples and their display metadata | `parallel.asm` and the preset overrides |
| [tests/engine.test.mjs](../tests/engine.test.mjs) | End-to-end native-engine regression suite | Cases for retire order, branch recovery, and precise faults |
| [Makefile](../Makefile), [package.json](../package.json), [tools/build.mjs](../tools/build.mjs) | Compilation, commands, and production packaging | Make targets and npm scripts |
| [docs/model.md](model.md) | Compact technical specification | Timing rules, invariants, and model scope |

### Parse and create the reset state

The assembler reads source lines, removes comments, and recognizes any label prefix. It records each label's PC as the current length of the instruction vector. Each opcode validates its operand count and kinds. Register parsing checks `R0` through `R7`, and decimal parsing uses `std::from_chars`. Branch label references are set aside until the whole instruction list exists, so a branch can point to a label that appears later in the file. A parser rejection carries the original source line.

A static `Instruction` has an opcode, destination and source operand indices, a signed immediate, a target PC, and source location/text. The core receives the assembled vector by reference. Each `Dynamic` record points to a static instruction and carries that fetched instance's PC, ID, stage, physical names, latched operands, pending result, timing, and speculative state. The assembled vector stays alive during the run. The internal `END` marker has its own static record.

`Core` starts with `architecture` zeroed and an empty `front`, `queue`, and `rob`. The first eight physical slots start live and ready. The remaining slots begin free. The index in `physical` is the P-register number. `rename` and `committed` are arrays indexed by architectural register number. The cache starts with four `-1` entries, and the predictor counter vector starts at 1.

### Advance one transition

Read `step()` first. It stops at a halting state or configured cycle limit. Otherwise it increments the cycle, clears the current-event list and waiting count, runs the reverse stage update, increments the stall-cycle metric if any wait was counted, then checks invariants. Retirement can terminate the run early in that step, preserving precise state.

The simulator stores fetched instructions in an append-only vector during a run. The buffers keep **IDs**, and `instruction(id)` resolves them as `instructions.at(id - 1)`. Queue and ROB operations can then remove a reference without deleting the earlier identity. `move()` changes stage and its entry cycle and clears the wait description. `stall()` records a wait check and emits an event when the reason changes. At most 4 instructions can be fetched per cycle and the configured maximum is 512 cycles, so dynamic storage and trace generation are bounded.

At writeback, the engine publishes a valid destination's value and ready flag. At retirement it publishes architectural state and releases the old physical allocation. On a misprediction it drops younger IDs from each live structure and rebuilds the rename map. The simulated fault path handles the fault at the head, releases the faulting destination when present, and flushes younger work.

C++ features behind these choices:

- `std::array` gives fixed storage for eight architectural registers, 48 physical slots, 64 memory words, and four cache tags.
- `std::vector` holds bounded but variable-sized instruction records, queues, predictor counters, and events. `std::erase_if` removes issued or squashed IDs while preserving survivor order.
- `std::uint32_t` expresses the simulator's unsigned 32-bit arithmetic. `std::int32_t` stores source immediates before converting them to machine words.
- Scoped enums `Op`, `Stage`, and `Unit` name finite categories. Switches dispatch opcode and unit behavior.
- Defaulted equality on `Architecture` compares registers, memory, the halted flag, fault message, and fault PC.

### Serialize, serve, and replay

`run()` writes a cycle 0 snapshot and then a snapshot after each successful `step()`. For a halt or precise fault, it runs the sequential interpreter and checks the final architectural state. The CLI writes the trace to standard output. On an invariant or interpreter mismatch, the executable signals an internal error and the CLI output may be incomplete. Check its exit status before treating that trace as valid.

The Node server preloads the sample catalog and source files when it starts. A simulation request is validated, the input configuration becomes whitelisted CLI arguments, and the source is piped into the engine process's stdin. The engine's stdout becomes the response after a successful exit. Each request starts a fresh engine process with its own trace. Engine errors become API error responses.

The browser parses that response once. `requestTrace()` builds a per-ID history index from the snapshots. `state.index` identifies the displayed snapshot, and `state.selected` identifies the inspected dynamic instruction. `stepTo()` updates the index and re-renders from the selected snapshot. Playback uses a timer, with a base delay of 675 ms divided by the selected speed. Changing an instruction's stage chip on screen shows the stage reported by C++. The temporary moving chip is visual transition state. Appearance and reduced-motion settings are kept in the browser's local storage.

The Makefile compiles the three C++ source files into `out/cyclescope`. The local package puts the native executable, Node server, web assets, docs, and samples in `dist/`. The live site builds the root Dockerfile, which packages the compiler and simulator together. Both servers use the same trace format. [Deployment guide](deployment.md)

## 14. Read the trace JSON and use the HTTP API

### Top-level shape

| Field | Meaning |
| --- | --- |
| `config` | Effective configuration for reproducing the run |
| `snapshots` | State at cycle 0 followed by one snapshot per executed cycle |
| `outcome` | `halted`, `fault`, or `cycle-limit` |
| `verified` | `true` when a completed run matches the interpreter, `null` at the cycle limit. An internal mismatch causes the process to fail |

### Snapshot fields

| Field | How to read it |
| --- | --- |
| `cycle`, `pc`, `waiting` | End-of-cycle number, next fetch PC, and number of wait checks recorded during that cycle |
| `metrics` | Cumulative `retired`, `stallCycles`, `branches`, `correct`, `cacheHits`, `cacheMisses`, `squashed` |
| `instructions` | All currently active dynamic instructions and the ones that just retired, squashed, or faulted in this cycle |
| `front`, `rob`, `queue` | Arrays of dynamic integer IDs for the front buffer, ROB, and issue queue |
| `rename`, `committedMap` | Indexed by architectural register. Values are physical register numbers |
| `physical` | Indexed by physical register. Each entry has `live`, `ready`, `value`, and `owner` |
| `cache` | Four full word address tags. `-1` indicates an empty line |
| `predictor` | Counter by static PC, including counter slots for PCs without a branch |
| `units` | A record per unit type with `name`, `capacity`, and `busy` dynamic IDs |
| `events` | Cycle-local `{type, id, detail}` records |
| `architecture` | Committed `registers` and `memory` arrays, `halted`, `fault`, and `faultPc` |

Check `physical[p].live` and `physical[p].ready` before interpreting its numeric value. An owner of zero marks the initial mappings, and positive owner IDs identify instructions. An instruction ID appearing in the ROB, issue queue, or unit occupancy refers to the same dynamic instruction record for this snapshot.

### Instruction fields

| Fields | Meaning |
| --- | --- |
| `id`, `pc`, `line`, `op`, `text` | Dynamic identity, static instruction index, source line, mnemonic, and text |
| `stage`, `since` | Current stage name and the cycle when it entered that stage |
| `archDest`, `dest`, `old` | Architectural target, allocated physical target, and overwritten physical mapping. `-1` is the sentinel for an absent entry |
| `unit`, `issued`, `finish`, `complete` | Unit type, issue cycle, scheduled completion cycle, and Execute completion flag. Timestamps use `-1` before issue |
| `sources` | One record per register read with `reg`, `phys`, `producer`, `ready`, and `value`. Before renaming, a physical source can be `-1`. After issue, the operand value is latched |
| `result` | Data from completed valid execution with a physical destination. It can be present before writeback |
| `address`, `cache` | Effective word address once calculated, and `hit`, `miss`, or an empty string |
| `branch` | For a branch, `predicted` direction, resolved `taken` direction (initially `null`), and target PC. Other operations use `null` |
| `wait`, `fault` | Current wait text or detected fault message, using empty strings when absent |

For a store, the source records are data register first and base register second, following the engine's operand fields. The assembly syntax still places the address expression first. Source `value` is `null` until ready, and producer `0` is used for a mapped initial value or a source without a producer assigned yet.

Event types currently include `predict`, `issue`, `stall`, `forward`, `retire`, `branch-hit`, `branch-miss`, `cache-hit`, `cache-miss`, `squash`, and `fault`. Branch resolution events happen in Execute. The squash event ID identifies the triggering instruction, and the individual discarded instructions can be found by their `Squashed` stage in that snapshot. Architectural branch-accuracy counters are updated at retirement.

### Local endpoints

| Request | Result |
| --- | --- |
| `GET /` | Workbench HTML |
| `GET /api/samples` | Sample metadata plus assembly text, for the simulator presets |
| `POST /api/simulate` | Native trace for a JSON body with a `source` string and optional `config` object |
| `POST /api/cycle-compile` | Generated LLVM IR and CycleScope assembly with the pass off and on for a JSON body containing C `source` |
| `GET /cycle-samples.json` | Precompiled C samples with both IR and assembly variants |
| `GET /model.md` | Compact technical notes as plain text |

While the local server is running:

```sh
curl -sS http://127.0.0.1:3000/api/simulate \
  -H 'Content-Type: application/json' \
  -d '{"source":"MOV R1, 7\nHALT\n","config":{"issueWidth":1}}' \
  > /tmp/cyclescope-api.json

node -e '
  const fs = require("node:fs");
  const t = JSON.parse(fs.readFileSync("/tmp/cyclescope-api.json", "utf8"));
  console.log(t.outcome, t.snapshots.at(-1).architecture.registers, t.verified);
'
```

Expected output is a halted run with registers `[0, 7, 0, 0, 0, 0, 0, 0]` and verification `true`. Use the API input fields in section 12 when changing settings. A valid simulated fault or cycle limit is a successful trace response. Malformed assembly, invalid arguments, or invalid request JSON produce a 400 response. The request body cap is 64 KiB, with a 32 KiB cap on assembly source. The server limits native execution to ten seconds and buffers up to 48 MiB of child output. It returns a 500 response for native failures. The loopback server is designed for local use. [Server source](../server.mjs)

## 15. Correctness, tests, and debugging

### Two paths to the same architectural answer

The sequential interpreter walks the program in architectural PC order. It reads architectural registers, applies one instruction at a time, updates stores immediately in that sequential order, chooses the real branch target, and stops at HALT or a fault. The timed engine arrives at the same answer through fetch, speculation, execution, and ordered commit. Comparing two independently structured implementations is **differential testing**.

The interpreter and timed core share assembly parsing and low-level arithmetic, address, and branch helpers. The comparison exercises the scheduling, lifetime, recovery, and commit logic especially well. A common mistake in a shared helper can affect both paths, so named tests also assert known register values, addresses, events, timing relationships, and error messages. A matching final state validates the observed outcome. The explicit invariants and timing tests provide separate evidence about the intermediate trace.

### Invariants worth being able to explain

| Invariant | Why it matters |
| --- | --- |
| The next retiring PC follows the architecturally correct path | Dynamic IDs alone can be increasing even if the core committed from a wrong path |
| Retired IDs increase, and the ROB and queue preserve age order | The head always means the oldest live ROB entry |
| Every live physical register belongs to committed state or a unique in-flight destination | A reused slot could overwrite a value an older instruction needs |
| Pending source ownership matches the captured producer and issue only reads ready operands | The scheduler needs the right version and its value |
| Committed mappings hold ready values equal to architectural registers | The register state displayed and the physical file agree |
| ROB, issue queue, and active functional-unit counts stay within capacity | Timing comparisons rely on the stated constraints |
| Squashed work cannot retire or commit stores | Recovery preserves architectural correctness |
| `R0` stays zero, with both maps pointing to `P0` | The hardwired-zero register stays consistent across the whole pipeline |
| Speculative map equals committed map plus surviving ROB destination mappings in order | Younger source lookups see the right register version after recovery |

An **architecturally precise fault** preserves prior committed effects, records the faulting instruction's PC and message, and discards younger architectural effects. Try this program to see it.

```asm
MOV R1, 42
ST  [R0 + 5], R1
LD  R2, [R0 + 64]
MOV R3, 99
HALT
```

The default run reaches cycle 13 with outcome `fault` and `verified: true`. The first two instructions retire, word 5 equals 42, and `R3` is still zero even though its move can execute speculatively. The fault PC is 2 and the source line is 3. The expected fault is a valid simulated outcome, so the CLI returns exit code 0 and describes it in JSON.

### What the regression suite covers

Run `npm test` from the repository root. It builds the native executable if needed and uses Node's built-in test runner to invoke it with sample or inline assembly. The suite checks parallel issue and simultaneous completion, true-dependency forwarding, ROB saturation, branch recovery even with completed wrong-path work, predictor training and static comparisons, load hits/misses and conflicts, precise faults, invalid programs/configuration, repeated physical-register remapping and wraparound, and deterministic partial traces for an infinite branch. [Engine regression tests](../tests/engine.test.mjs)

| Result or symptom | First check |
| --- | --- |
| CLI exit code 0 | Read `outcome` and `verified` to distinguish halt, simulated fault, and cycle limit |
| CLI exit code 2 | Read stderr for source line, invalid flag, missing file, or bad configuration |
| CLI exit code 1 | Read the engine invariant or interpreter error in stderr. Reduce to a small source and retain the failing configuration |
| Local server gives an address-in-use error | Stop the other server or run on a different port |
| Source edit assembled but view begins blank | Cycle 0 is the empty reset snapshot. Step forward |
| Register result appears in the Inspector while Memory or committed registers still show the prior value | Compare execution, Writeback, and Retire, then inspect the ROB head |
| Expected cache hit shows as a miss | Check tags by address modulo four, the issue cycle, and whether the earlier load completed |
| A code change appears to have no effect | Rebuild the native executable for C++ changes, restart the server for server or catalog changes, and refresh the page for browser changes |
| Production start cannot find an asset or native engine | Run the build in the repository root and check `dist/` for the packaged files |

For debugging a suspected simulator bug, save the exact source and effective settings. Find the first cycle where your expected trace differs. Inspect the instruction ID, its producers, ROB head, and events. Compare final architectural state, then turn the minimal failing case into a regression. For a web-only problem, run the same program through the CLI and examine the response for `/api/simulate` in your browser's Network panel. When the API trace is correct, investigate the rendering layer or the selected cycle.

To verify the local package, run `npm test`, then `npm run build` and `npm start`. In the packaged site, try a forward/backward step, theme switch, parser error, successful custom program, configuration change, and comparison. Check layout in both themes at desktop and mobile sizes. The build outputs are excluded from version control by `.gitignore`. [Build files](../Makefile) · [Ignore rules](../.gitignore)

## 16. Model boundaries and production CPUs

The model teaches mechanisms with a small, repeatable machine. The timing numbers belong to its deterministic scheduler, latencies, resource limits, and phase ordering. Here are the boundaries to keep in mind when reading about hardware.

| Topic | CycleScope model | What to study next in hardware |
| --- | --- | --- |
| ISA and decode | One input instruction corresponds to one C++ record. PC is an instruction index | Binary instruction formats, byte addresses, architectural exceptions, micro-operations, and decode or fusion choices |
| Registers | Eight architectural names, 48 physical slots, exact per-value mapping | Larger register files, separate files or register classes, readiness/bypass networks, multiported arrays |
| Scheduling | One ordered issue queue, oldest eligible selection, fixed unit capacities, unlimited writeback bandwidth | Split queues, execution ports, differently pipelined units, arbitration, writeback contention |
| Retirement | A small vector models the ROB and commits in order | ROB banking, physical implementation, exception recovery, commit bandwidth |
| Branches | Static modes and one two-bit counter per PC, updated at retirement. Recovery rebuilds the map directly | Branch target buffers, global history, checkpoints, return prediction, multiple predictor levels |
| Memory | 64 words, direct-mapped timing tags, backing array, and a conservative older-store gate | Byte addressing, TLBs and virtual memory, load/store queues, forwarding, cache hierarchy, coherence across cores |
| Concurrency | One core and hardware thread | Multiple cores, simultaneous multithreading, inter-thread memory ordering, operating-system scheduling |
| Performance | Input source and settings determine a simulated timeline | Real instruction timings, measurement methodologies, benchmark design, and hardware counters |

An ISA can be implemented by different microarchitectures. An ISA manual is the place to look up instruction semantics and architectural state. An out-of-order core's design documentation is where to study its actual queues and recovery mechanisms. CycleScope's custom assembly resembles some register-based hardware ISAs at the conceptual level. Use the target ISA's syntax and tools when writing hardware assembly. [RISC-V RV32I specification](https://docs.riscv.org/reference/isa/unpriv/rv32.html) · [Berkeley Out-of-Order Machine documentation](https://docs.boom-core.org/en/latest/)

The simulated machine and the host machine operate at different levels. The host compiler builds CycleScope for the Mac or other target on which you run it. CycleScope then treats your assembly as input to a software model. Changing host CPU speed or browser playback speed leaves the simulated results reproducible for a given source and configuration.

## 17. Extend the project

### Add a sample program

Write a bounded `.asm` file in `samples/`. Give it a distinctive experiment, a short comment, and a final output you can verify. Run the CLI on it first. Add corresponding metadata in `samples/catalog.json` and restart the server. A catalog entry can carry a preset configuration override. Use the existing entries as templates. [Catalog](../samples/catalog.json)

### Add an instruction

1. Write its architectural contract first. Specify operand kinds, destination and source relationships, word arithmetic, zero-register behavior, and any fault cases.
2. Add the opcode and its mnemonic, syntax, semantics, and functional-unit mapping. Confirm how both the interpreter and the timed execution path apply it. Existing arithmetic helpers can often be reused for a pure register-to-register operation.
3. Check serialization and display, especially any new field or wait reason. Add syntax highlighting and a reference row in the in-app Model guide when relevant.
4. Add targeted tests for expected values, dependencies, and applicable edge cases. If you change timing or recovery, compare intermediate traces as well as final state.
5. Update the technical model when the machine's rules change. Keep source examples small and reproducible.

### Change the timing model carefully

Changing the order of phases changes observed timing even when final state still matches. For instance, moving issue before writeback would delay dependent issue by at least one cycle in the forwarding example. Changing unit capacity affects both scheduling and occupancy accounting. Adding a pipelined unit needs a rule for when a new operation can enter, a separate rule for completion, and a check for how many operations can occupy it simultaneously.

Changing memory scheduling requires a proof of which store each load should see. One incremental experiment would be to track when older store addresses are known, allow a load to bypass known non-aliasing stores, and keep the commit rules. Test it against same-address and different-address cases and traces with wrong-path stores. Record what the result means before comparing the new timings with an older revision.

A change to trace structure crosses the C++ writer, browser consumers, comparator, and any scripts working with the JSON. Check both the API and UI with an older-style sample and a case that exercises the new property.

## 18. Practice exercises and solutions

Try each task before reading its answer.

1. **Decimal representation.** Run `MOV R1, -1`, `ADDI R2, R1, 1`, and `HALT` on separate lines. What do the committed registers show?
2. **Program counter vs. line.** In the five-iteration branch sample, what is the PC of `ADDI R2, R2, 2`? How can you distinguish several copies?
3. **Ready vs. committed.** In the parallel sample, inspect the short `ADD R4, R1, R2` at cycle 9. Where is its value visible, and when does the architectural value change?
4. **Forwarding.** At cycle 12 in the same sample, identify the producer and consumer that act in one step.
5. **Single-issue comparison.** Predict whether issue width one changes the result at memory word 8. Find the first differing activity and the final cycle.
6. **Cache indexing.** Predict the tags and hit/miss sequence for loads from words 1, 5, and 1 with one memory unit. How would probing word 2 after word 1 differ?
7. **Speculative store.** Run the branch-and-store program below with `--predictor not-taken --branch-latency 9`. Can the store reach Writeback? What does word 4 contain at the end?
8. **Bounded execution.** Run an infinite loop with `--cycles 24 --predictor taken`. How many snapshots and what verification verdict should you get?

```asm
MOV R1, 9
BEQ R0, R0, end
MOV R1, 47
ST [R0 + 4], R1
HALT
end: ADD R2, R1, R0
HALT
```

<details>
<summary>Solutions</summary>

1. `R1 = 4294967295` and `R2 = 0`. The addition wraps modulo 2³².
2. PC 2. Track distinct dynamic IDs that share that PC and source line.
3. `I04` is in Writeback with result 19 and `P11` ready. `R4 = 19` is committed at cycle 13, after the older multiply can retire.
4. `I03` publishes `P10 = 84` and `I07` issues after that value becomes ready. `I03` retires one cycle later.
5. Both store 103. Activity first differs at cycle 5. Width one finishes at cycle 18. Width two finishes at cycle 17.
6. Words 1 and 5 both index line 1. Each access misses and fills its tag, in the sequence 1, 5, 1. Word 2 indexes line 2, so its first cold access can fill a separate line while tag 1 survives.
7. Yes. The speculative store can reach Writeback and is squashed when the older branch resolves. Word 4 stays at 0, and the correct path copies the original `R1 = 9` into `R2`.
8. For `loop: BEQ R0, R0, loop`, there are 25 snapshots, cycles 0 through 24. `outcome` is `cycle-limit` and `verified` is `null`.

</details>

## 19. Explain it in an interview

A short description you can adapt:

> CycleScope is a deterministic C++20 model of a single out-of-order core. It accepts a small assembly language and publishes a full state snapshot after each simulated cycle. The browser can replay any snapshot and show which instruction, resource, or dependency is blocking progress. The simulator uses register renaming and readiness-based issue to overlap independent work, then uses the reorder buffer to commit in program order. Each completed architectural state is checked against a sequential interpreter.

### Five-minute demo

1. Open **Independent execution** and select the multiply and add. Step from cycles 7 to 9 and show how they issue together and finish at different times.
2. Move to cycle 13. Show why the older multiply's retirement gates the younger add's architectural visibility.
3. Open **Branch prediction** and point out a particular misprediction. Explain the redirect, squash, and recovery of register mappings.
4. Compare cache-miss latencies in **Memory latency**, or use the independent ALU variant from section 9 to show an operation issuing during the miss.
5. Open the native code at `Core::step()` and the regression suite. Explain how the in-order interpreter and per-cycle invariants complement each other.

### Questions to be ready for

| Question | What a good answer contains |
| --- | --- |
| How can a later instruction safely finish first? | Its sources are ready, its result has a separate physical home, and retirement controls architectural visibility |
| Why do you need both the issue queue and the ROB? | They track separate eligibility decisions. Issue selects ready work. The ROB commits the oldest completed prefix |
| Why do two maps exist? | Rename needs the newest speculative version while recovery and architectural reads need the committed version |
| When can an old physical destination be recycled? | At retirement of the instruction that replaced its architectural mapping. Capture operands before updating the speculative map |
| What keeps memory correct after a bad branch? | Squashed instructions lose their ROB entries. Stores only write architectural memory when they retire. Wrong-path cache tags can persist |
| What is precise about a runtime fault? | All earlier operations are architectural, the fault identifies the exact PC, and younger effects are discarded |
| Why might increasing issue width have little effect? | There may be a true dependency chain, inadequate unit capacity, limited fetch supply, or a blocked retirement window |
| How did you verify timing? | Deterministic trace assertions for events and ordering, plus known sample outcomes and differential architectural checks |
| What is your most deliberate simplification? | Pick one, explain its correctness and teaching benefit, then name the extra state a realistic model would require |

## 20. Glossary and further reading

| Term | Meaning |
| --- | --- |
| ALU | Arithmetic logic unit. CycleScope uses its integer ALUs for moves, adds, and subtraction |
| Architectural register | Register name exposed to assembly |
| Backpressure | A full downstream stage or buffer prevents earlier stages from moving work |
| Commit / retire | Accept an instruction's effects into architectural state in program order |
| Dynamic instruction | One fetched instance of a static instruction |
| Forwarding | Reuse a result as soon as it is available to the scheduler |
| Front end | The fetch and decode work that gets instructions ready for renaming |
| Issue width | Maximum number of new instructions that can begin execution in one cycle |
| Latency | Cycles from an operation's underlying start to completion |
| Misprediction | Difference between a branch's predicted direction and its actual direction |
| Physical register | Internal storage for one version of an architectural register value |
| Reorder buffer | Age-ordered record of in-flight instructions used for precise retirement |
| Speculation | Doing work along a predicted path before knowing the actual branch outcome |
| Squash | Remove work from the in-flight instruction stream during recovery |
| Throughput | Rate of accepted or completed operations per unit of time |
| Writeback | Publish an execution result for internal use by dependent operations |

For a compact project specification after working through the examples, use the existing model document. [CycleScope technical model](model.md)

For hardware concepts, use an ISA specification for programmer-visible rules and a documented out-of-order core for implementation mechanisms. The Berkeley chapters give concrete descriptions of renaming, scheduler design, ROB semantics, branch prediction, and memory operations. [RISC-V integer ISA](https://docs.riscv.org/reference/isa/unpriv/rv32.html) · [BOOM renaming](https://docs.boom-core.org/en/latest/sections/rename-stage.html) · [BOOM scheduling](https://docs.boom-core.org/en/latest/sections/issue-units.html) · [BOOM reorder buffer](https://docs.boom-core.org/en/latest/sections/reorder-buffer.html) · [BOOM prediction](https://docs.boom-core.org/en/latest/sections/branch-prediction/index.html) · [BOOM load/store unit](https://docs.boom-core.org/en/latest/sections/load-store-unit.html)

#include "core.hpp"

#include <algorithm>
#include <utility>

namespace cs {
namespace {

int slot(Unit unit) { return static_cast<int>(unit); }

void require(bool condition, const char* message) {
    if (!condition) throw std::logic_error(message);
}

const Instruction endInstruction{Op::End, -1, -1, -1, 0, -1, 0, "<end of program>"};

}

void Config::validate() const {
    const auto range = [](const char* field, int value, int low, int high) {
        if (value < low || value > high)
            throw std::invalid_argument(std::string(field) + " must be between " + std::to_string(low) +
                                        " and " + std::to_string(high));
    };
    range("fetch width", fetchWidth, 1, 4);
    range("decode width", decodeWidth, 1, 4);
    range("issue width", issueWidth, 1, 4);
    range("retire width", retireWidth, 1, 4);
    range("ROB capacity", robSize, 2, 40);
    range("issue queue capacity", queueSize, 1, 32);
    range("integer latency", aluLatency, 1, 16);
    range("multiply latency", mulLatency, 1, 32);
    range("branch latency", branchLatency, 1, 16);
    range("cache hit latency", hitLatency, 1, 32);
    range("cache miss latency", missLatency, hitLatency, 64);
    range("cycle limit", cycles, 1, 512);
    for (int capacity : capacities) range("functional unit capacity", capacity, 1, 4);
    if (predictor != "adaptive" && predictor != "taken" && predictor != "not-taken")
        throw std::invalid_argument("predictor must be adaptive, taken, or not-taken");
}

const char* stageName(Stage stage) {
    switch (stage) {
        case Stage::Fetch: return "Fetch";
        case Stage::Decode: return "Decode";
        case Stage::Rename: return "Rename";
        case Stage::Dispatch: return "Dispatch";
        case Stage::Issue: return "Issue";
        case Stage::Execute: return "Execute";
        case Stage::Writeback: return "Writeback";
        case Stage::Retire: return "Retire";
        case Stage::Squashed: return "Squashed";
        case Stage::Fault: return "Fault";
    }
    return "";
}

const char* unitName(Unit unit) {
    switch (unit) {
        case Unit::Integer: return "Integer ALU";
        case Unit::Multiply: return "Multiplier";
        case Unit::Memory: return "Load / Store";
        case Unit::Branch: return "Branch";
        case Unit::System: return "Control";
        default: return "";
    }
}

Unit unitFor(Op op) {
    switch (op) {
        case Op::Mul: return Unit::Multiply;
        case Op::Load:
        case Op::Store: return Unit::Memory;
        case Op::Beq:
        case Op::Bne: return Unit::Branch;
        case Op::Halt:
        case Op::End: return Unit::System;
        default: return Unit::Integer;
    }
}

Core::Core(const std::vector<Instruction>& code, Config settings)
    : config(std::move(settings)), prediction(code.size(), 1), program(code) {
    config.validate();
    cache.fill(-1);
    for (int r = 0; r < RegisterCount; ++r) {
        rename[r] = committed[r] = r;
        physical[r] = {true, true, 0, 0};
    }
    check();
}

bool Core::visible(const Dynamic& d) const {
    return d.stage < Stage::Retire || d.stageCycle == cycle;
}

bool Core::unitBusy(const Dynamic& d) const {
    return d.stage == Stage::Issue || (d.stage == Stage::Execute && !d.complete);
}

void Core::move(Dynamic& d, Stage stage) {
    d.stage = stage;
    d.stageCycle = cycle;
    d.wait.clear();
}

void Core::stall(Dynamic& d, std::string reason) {
    ++waiting;
    if (d.wait != reason) events.push_back({"stall", d.id, reason});
    d.wait = std::move(reason);
}

bool Core::step() {
    if (finished() || cycle >= config.cycles) return false;
    ++cycle;
    events.clear();
    waiting = 0;
    retire();
    if (!finished()) {
        writeback();
        execute();
        issue();
        dispatch();
        renameInstructions();
        decode();
        fetch();
    }
    if (waiting) ++metrics.stalls;
    check();
    return true;
}

void Core::retire() {
    for (int count = 0; count < config.retireWidth && !rob.empty(); ++count) {
        auto& d = instruction(rob.front());
        if (d.stage != Stage::Writeback) {
            if (std::any_of(rob.begin() + 1, rob.end(), [&](int id) {
                    return instruction(id).stage == Stage::Writeback;
                })) stall(d, "ROB head is blocking completed younger instructions");
            break;
        }
        require(d.id > lastRetired && d.pc == nextCommitPc, "retirement violated program order");
        rob.erase(rob.begin());
        if (!d.fault.empty()) {
            architecture.fault = d.fault;
            architecture.faultPc = d.pc;
            recover(d);
            move(d, Stage::Fault);
            events.push_back({"fault", d.id, d.fault});
            // A faulting destination did not become part of the committed map.
            if (d.dest >= 0) physical[d.dest] = {};
            rename = committed;
            break;
        }
        lastRetired = d.id;
        nextCommitPc = d.pc + 1;
        if (d.dest >= 0) {
            require(physical[d.dest].ready, "retiring a destination before writeback");
            require(committed[d.inst->dest] == d.old, "retirement map is out of order");
            architecture.registers[d.inst->dest] = d.result;
            committed[d.inst->dest] = d.dest;
            physical[d.old] = {};
        }
        if (d.inst->op == Op::Store) architecture.memory[d.address] = d.valueA;
        if (isBranch(d.inst->op)) {
            ++metrics.branches;
            if (d.predicted == d.taken) ++metrics.correct;
            if (d.taken) nextCommitPc = d.inst->target;
            if (config.predictor == "adaptive")
                prediction[d.pc] = std::clamp(prediction[d.pc] + (d.taken ? 1 : -1), 0, 3);
        }
        if (d.inst->op == Op::Halt) architecture.halted = true;
        ++metrics.retired;
        move(d, Stage::Retire);
        events.push_back({"retire", d.id, std::string(mnemonic(d.inst->op)) + " committed in program order"});
        if (finished()) break;
    }
}

void Core::writeback() {
    for (int id : rob) {
        auto& d = instruction(id);
        if (d.stage != Stage::Execute || !d.complete) continue;
        if (d.dest >= 0 && d.fault.empty()) {
            auto& dest = physical[d.dest];
            require(dest.live && dest.owner == id, "writeback lost its physical destination");
            dest.ready = true;
            dest.value = d.result;
            events.push_back({"forward", id, "P" + std::to_string(d.dest) + " = " +
                              std::to_string(d.result) + " is ready for dependent operations"});
        }
        move(d, Stage::Writeback);
    }
}

void Core::execute() {
    for (std::size_t index = 0; index < rob.size(); ++index) {
        auto& d = instruction(rob[index]);
        if (d.stage == Stage::Issue) move(d, Stage::Execute);
        if (d.stage == Stage::Execute && !d.complete && cycle >= d.finish) finishExecution(d);
    }
}

void Core::finishExecution(Dynamic& d) {
    d.complete = true;
    const auto op = d.inst->op;
    if (d.hasAddress && d.address >= MemorySize) {
        d.fault = "Word address " + std::to_string(d.address) + " is outside memory";
    } else if (op == Op::Load) {
        const int line = d.address % CacheLines;
        cache[line] = static_cast<int>(d.address);
        d.result = architecture.memory[d.address];
    } else if (isBranch(op)) {
        d.taken = branchTaken(op, d.valueA, d.valueB);
        const std::string outcome = d.taken ? "taken" : "not taken";
        if (d.taken == d.predicted) {
            events.push_back({"branch-hit", d.id, "Correctly predicted " + outcome});
        } else {
            pc = d.taken ? d.inst->target : d.pc + 1;
            events.push_back({"branch-miss", d.id, "Branch was " + outcome + ". Fetch redirected to PC " +
                              std::to_string(pc)});
            recover(d);
        }
    } else if (op == Op::End) {
        d.fault = "Reached the end of the program without HALT";
    } else {
        d.result = arithmetic(op, d.valueA, d.valueB, d.inst->imm);
    }
}

void Core::recover(const Dynamic& branch) {
    int removed = 0;
    for (auto& d : instructions) {
        if (d.id <= branch.id || d.stage >= Stage::Retire) continue;
        if (d.dest >= 0) physical[d.dest] = {};
        move(d, Stage::Squashed);
        ++removed;
    }
    const auto younger = [&](int id) { return id > branch.id; };
    std::erase_if(rob, younger);
    std::erase_if(queue, younger);
    std::erase_if(front, younger);
    rename = committed;
    for (int id : rob) {
        const auto& d = instruction(id);
        if (d.dest >= 0) rename[d.inst->dest] = d.dest;
    }
    fetchBlocked = false;
    metrics.squashed += removed;
    if (removed)
        events.push_back({"squash", branch.id, std::to_string(removed) + " younger instruction(s) squashed"});
}

void Core::issue() {
    std::array<int, UnitCount> busy{};
    for (int id : rob) {
        const auto& d = instruction(id);
        if (unitBusy(d)) ++busy[slot(unitFor(d.inst->op))];
    }
    int issued = 0;
    std::erase_if(queue, [&](int id) {
        auto& d = instruction(id);
        for (int source : {d.sourceA, d.sourceB}) {
            if (source < 0) continue;
            require(physical[source].live, "operand was freed before issue");
            if (physical[source].ready) continue;
            stall(d, "Waiting for P" + std::to_string(source) + " from I" +
                         std::to_string(physical[source].owner));
            return false;
        }
        if (d.inst->op == Op::Load && std::any_of(rob.begin(), rob.end(), [&](int older) {
                return older < id && instruction(older).inst->op == Op::Store;
            })) {
            stall(d, "Waiting for an older store to retire");
            return false;
        }
        const auto unit = unitFor(d.inst->op);
        if (busy[slot(unit)] >= config.capacities[slot(unit)]) {
            stall(d, std::string(unitName(unit)) + " is busy");
            return false;
        }
        if (issued >= config.issueWidth) {
            stall(d, "Issue width exhausted this cycle");
            return false;
        }
        d.valueA = d.sourceA < 0 ? 0 : physical[d.sourceA].value;
        d.valueB = d.sourceB < 0 ? 0 : physical[d.sourceB].value;
        int latency = 1;
        switch (unit) {
            case Unit::Integer: latency = config.aluLatency; break;
            case Unit::Multiply: latency = config.mulLatency; break;
            case Unit::Branch: latency = config.branchLatency; break;
            case Unit::Memory:
                d.hasAddress = true;
                d.address = addressFor(*d.inst, d.valueA, d.valueB);
                if (d.inst->op == Op::Load && d.address < MemorySize) {
                    const bool hit = cache[d.address % CacheLines] == static_cast<int>(d.address);
                    d.cache = hit ? "hit" : "miss";
                    latency = hit ? config.hitLatency : config.missLatency;
                    if (hit) ++metrics.hits; else ++metrics.misses;
                    events.push_back({hit ? "cache-hit" : "cache-miss", d.id,
                                      "Word " + std::to_string(d.address) + " takes " +
                                      std::to_string(latency) + " execution cycle(s)"});
                }
                break;
            default: break;
        }
        ++issued;
        ++busy[slot(unit)];
        d.issued = cycle;
        d.finish = cycle + latency;
        move(d, Stage::Issue);
        events.push_back({"issue", id, std::string(unitName(unit)) + " accepted the instruction"});
        return true;
    });
}

void Core::dispatch() {
    for (int id : rob) {
        auto& d = instruction(id);
        if (d.stage != Stage::Rename) continue;
        if (static_cast<int>(queue.size()) >= config.queueSize) {
            stall(d, "Issue queue is full");
            continue;
        }
        queue.push_back(id);
        move(d, Stage::Dispatch);
    }
}

void Core::renameInstructions() {
    int count = 0;
    std::erase_if(front, [&](int id) {
        auto& d = instruction(id);
        if (d.stage != Stage::Decode || count >= config.decodeWidth) return false;
        if (static_cast<int>(rob.size()) >= config.robSize) {
            stall(d, "Reorder buffer is full");
            return false;
        }
        int destination = -1;
        if (d.inst->dest > 0) {
            const auto free = std::find_if(physical.begin(), physical.end(), [](const auto& p) { return !p.live; });
            if (free == physical.end()) {
                stall(d, "No free physical register");
                return false;
            }
            destination = static_cast<int>(free - physical.begin());
        }
        d.sourceA = d.inst->a >= 0 ? rename[d.inst->a] : -1;
        d.sourceB = d.inst->b >= 0 ? rename[d.inst->b] : -1;
        d.producerA = d.sourceA < 0 ? 0 : physical[d.sourceA].owner;
        d.producerB = d.sourceB < 0 ? 0 : physical[d.sourceB].owner;
        if (destination >= 0) {
            d.dest = destination;
            d.old = rename[d.inst->dest];
            rename[d.inst->dest] = destination;
            physical[destination] = {true, false, 0, id};
        }
        rob.push_back(id);
        move(d, Stage::Rename);
        ++count;
        return true;
    });
}

void Core::decode() {
    int decoded = 0;
    int occupancy = static_cast<int>(std::count_if(front.begin(), front.end(),
        [&](int id) { return instruction(id).stage == Stage::Decode; }));
    for (int id : front) {
        auto& d = instruction(id);
        if (d.stage != Stage::Fetch) continue;
        if (occupancy >= config.decodeWidth * 2) {
            stall(d, "Decode buffer is full");
            continue;
        }
        if (decoded == config.decodeWidth) break;
        move(d, Stage::Decode);
        ++decoded;
        ++occupancy;
    }
}

void Core::fetch() {
    int fetched = 0;
    int occupancy = static_cast<int>(std::count_if(front.begin(), front.end(),
        [&](int id) { return instruction(id).stage == Stage::Fetch; }));
    while (!fetchBlocked && fetched < config.fetchWidth && occupancy < config.fetchWidth * 2) {
        ++fetched;
        ++occupancy;
        Dynamic d;
        d.id = static_cast<int>(instructions.size()) + 1;
        d.pc = pc;
        d.inst = pc < static_cast<int>(program.size()) ? &program[pc] : &endInstruction;
        d.stageCycle = cycle;
        int next = pc + 1;
        if (isBranch(d.inst->op)) {
            d.predicted = config.predictor == "taken" ||
                (config.predictor == "adaptive" && prediction[pc] >= 2);
            if (d.predicted) next = d.inst->target;
            events.push_back({"predict", d.id, d.predicted ? "Predicted taken" : "Predicted not taken"});
        }
        if (d.inst->op == Op::Halt || d.inst->op == Op::End) fetchBlocked = true;
        pc = next;
        front.push_back(d.id);
        instructions.push_back(std::move(d));
    }
}

void Core::check() const {
    require(std::is_sorted(rob.begin(), rob.end()), "ROB is not ordered");
    require(std::is_sorted(queue.begin(), queue.end()), "issue queue lost program order");
    require(static_cast<int>(rob.size()) <= config.robSize, "ROB exceeded its capacity");
    require(static_cast<int>(queue.size()) <= config.queueSize, "issue queue exceeded its capacity");
    require(architecture.registers[0] == 0 && rename[0] == 0 && committed[0] == 0,
            "zero register changed");
    std::array<bool, PhysicalCount> allocated{};
    auto expected = committed;
    for (int r = 0; r < RegisterCount; ++r) {
        const int p = committed[r];
        require(physical[p].ready && physical[p].value == architecture.registers[r],
                "committed physical register disagrees with architecture");
        require(!allocated[p], "committed register mapped to a shared physical register");
        allocated[p] = true;
    }
    std::array<int, UnitCount> busy{};
    for (int id : rob) {
        const auto& d = instruction(id);
        require(d.stage >= Stage::Rename && d.stage <= Stage::Writeback,
                "non-live instruction in ROB");
        if (d.dest >= 0) {
            require(!allocated[d.dest] && physical[d.dest].owner == d.id,
                    "physical destination was reused while live");
            require(expected[d.inst->dest] == d.old, "physical rename history is inconsistent");
            expected[d.inst->dest] = d.dest;
            allocated[d.dest] = true;
        }
        if (d.stage == Stage::Rename || d.stage == Stage::Dispatch) {
            if (d.sourceA >= 0)
                require(physical[d.sourceA].live && physical[d.sourceA].owner == d.producerA,
                        "pending operand A lost its original producer");
            if (d.sourceB >= 0)
                require(physical[d.sourceB].live && physical[d.sourceB].owner == d.producerB,
                        "pending operand B lost its original producer");
        }
        if (unitBusy(d)) ++busy[slot(unitFor(d.inst->op))];
    }
    for (int unit = 0; unit < UnitCount; ++unit)
        require(busy[unit] <= config.capacities[unit], "functional unit exceeded its capacity");
    for (int p = 0; p < PhysicalCount; ++p)
        require(allocated[p] == physical[p].live, "physical allocator and ROB disagree");
    require(rename == expected, "speculative rename map disagrees with the ROB");
    for (int id : queue)
        require(instruction(id).stage == Stage::Dispatch &&
                std::binary_search(rob.begin(), rob.end(), id), "issue queue entry is not in the ROB");
    for (int id : front)
        require(instruction(id).stage == Stage::Fetch || instruction(id).stage == Stage::Decode,
                "front end contains a renamed instruction");
}

}

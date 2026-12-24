#pragma once

#include "isa.hpp"

#include <array>
#include <string>
#include <vector>

namespace cs {

enum class Stage { Fetch, Decode, Rename, Dispatch, Issue, Execute, Writeback, Retire, Squashed, Fault };
enum class Unit { Integer, Multiply, Memory, Branch, System, Count };

constexpr int UnitCount = static_cast<int>(Unit::Count);
constexpr int CacheLines = 4;

struct Config {
    int fetchWidth = 2;
    int decodeWidth = 2;
    int issueWidth = 2;
    int retireWidth = 2;
    int robSize = 16;
    int queueSize = 12;
    int aluLatency = 1;
    int mulLatency = 4;
    int branchLatency = 1;
    int hitLatency = 2;
    int missLatency = 8;
    int cycles = 256;
    std::array<int, UnitCount> capacities{2, 1, 1, 1, 1};
    std::string predictor = "adaptive";
    void validate() const;
};

struct Dynamic {
    int id = 0;
    int pc = 0;
    const Instruction* inst = nullptr;
    Stage stage = Stage::Fetch;
    int stageCycle = 0;
    int sourceA = -1;
    int sourceB = -1;
    int producerA = 0;
    int producerB = 0;
    int dest = -1;
    int old = -1;
    Word valueA = 0;
    Word valueB = 0;
    Word result = 0;
    Word address = 0;
    bool hasAddress = false;
    bool predicted = false;
    bool taken = false;
    bool complete = false;
    int issued = -1;
    int finish = -1;
    std::string wait;
    std::string cache;
    std::string fault;
};

struct Physical {
    bool live = false;
    bool ready = false;
    Word value = 0;
    int owner = 0;
};

struct Event {
    std::string type;
    int id;
    std::string detail;
};

struct Metrics {
    int retired = 0;
    int stalls = 0;
    int branches = 0;
    int correct = 0;
    int misses = 0;
    int hits = 0;
    int squashed = 0;
};

const char* stageName(Stage stage);
const char* unitName(Unit unit);
Unit unitFor(Op op);

class Core {
public:
    Core(const std::vector<Instruction>& program, Config config);
    bool step();
    bool finished() const { return architecture.halted || !architecture.fault.empty(); }
    bool visible(const Dynamic& d) const;
    bool unitBusy(const Dynamic& d) const;
    const Dynamic& instruction(int id) const { return instructions.at(id - 1); }

    const Config config;
    Architecture architecture;
    std::vector<Dynamic> instructions;
    std::vector<int> rob, queue, front;
    std::array<int, RegisterCount> rename{}, committed{};
    std::array<Physical, PhysicalCount> physical{};
    std::array<int, CacheLines> cache{};
    std::vector<int> prediction;
    std::vector<Event> events;
    Metrics metrics;
    int cycle = 0;
    int pc = 0;
    int waiting = 0;

private:
    const std::vector<Instruction>& program;
    int nextCommitPc = 0;
    int lastRetired = 0;
    bool fetchBlocked = false;

    Dynamic& instruction(int id) { return instructions.at(id - 1); }
    void move(Dynamic& d, Stage stage);
    void stall(Dynamic& d, std::string reason);
    void retire();
    void writeback();
    void execute();
    void issue();
    void dispatch();
    void renameInstructions();
    void decode();
    void fetch();
    void finishExecution(Dynamic& d);
    void recover(const Dynamic& branch);
    void check() const;
};

}

#pragma once

#include <array>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace cs {

constexpr int RegisterCount = 8;
constexpr int PhysicalCount = 48;
constexpr int MemorySize = 64;
constexpr int ProgramLimit = 128;
using Word = std::uint32_t;

enum class Op { Mov, Add, Addi, Sub, Mul, Load, Store, Beq, Bne, Halt, End };

struct Instruction {
    Op op = Op::End;
    int dest = -1;
    int a = -1;
    int b = -1;
    std::int32_t imm = 0;
    int target = -1;
    int line = 0;
    std::string text;
};

struct Architecture {
    std::array<Word, RegisterCount> registers{};
    std::array<Word, MemorySize> memory{};
    bool halted = false;
    std::string fault;
    int faultPc = -1;
    bool operator==(const Architecture&) const = default;
};

struct ParseError : std::runtime_error {
    int line;
    ParseError(int line, const std::string& message);
};

std::vector<Instruction> assemble(std::string_view source);
const char* mnemonic(Op op);
bool isBranch(Op op);
bool branchTaken(Op op, Word a, Word b);
Word arithmetic(Op op, Word a, Word b, std::int32_t imm);
Word addressFor(const Instruction& inst, Word a, Word b);
Architecture interpret(const std::vector<Instruction>& program, int limit);

}

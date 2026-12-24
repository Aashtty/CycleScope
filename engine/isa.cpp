#include "isa.hpp"

#include <algorithm>
#include <cctype>
#include <charconv>
#include <map>
#include <sstream>

namespace cs {
namespace {

std::string trim(std::string s) {
    const auto start = s.find_first_not_of(" \t\r");
    if (start == std::string::npos) return {};
    return s.substr(start, s.find_last_not_of(" \t\r") - start + 1);
}

std::string upper(std::string text) {
    for (char& ch : text) ch = static_cast<char>(std::toupper(static_cast<unsigned char>(ch)));
    return text;
}

bool identifier(const std::string& text) {
    const auto alpha = [](unsigned char c) { return std::isalpha(c) || c == '_'; };
    return !text.empty() && alpha(text.front()) &&
        std::all_of(text.begin(), text.end(), [&](unsigned char c) { return alpha(c) || std::isdigit(c); });
}

int readRegister(const std::string& token, int line) {
    const auto text = upper(token);
    if (text.size() != 2 || text[0] != 'R' || text[1] < '0' || text[1] >= '0' + RegisterCount)
        throw ParseError(line, "Expected a register R0 through R7, got '" + token + "'");
    return text[1] - '0';
}

std::int32_t readImmediate(std::string text, int line) {
    text = trim(text);
    std::int32_t value = 0;
    const auto* begin = text.data();
    if (!text.empty() && text.front() == '+') ++begin;
    const auto* end = text.data() + text.size();
    const auto parsed = std::from_chars(begin, end, value);
    if (parsed.ec != std::errc{} || parsed.ptr != end || (begin != text.data() && *begin == '-'))
        throw ParseError(line, "Expected a signed 32-bit decimal immediate, got '" + text + "'");
    return value;
}

std::pair<int, std::int32_t> readAddress(const std::string& token, int line) {
    if (token.size() < 4 || token.front() != '[' || token.back() != ']')
        throw ParseError(line, "Expected a word address such as [R0 + 4]");
    const auto inner = trim(token.substr(1, token.size() - 2));
    const auto sign = inner.find_first_of("+-");
    const int base = readRegister(trim(inner.substr(0, sign)), line);
    if (sign == std::string::npos) return {base, 0};
    auto offset = trim(inner.substr(sign + 1));
    if (offset.empty() || !std::isdigit(static_cast<unsigned char>(offset.front())))
        throw ParseError(line, "Expected a decimal address offset");
    return {base, readImmediate(std::string(1, inner[sign]) + offset, line)};
}

}

ParseError::ParseError(int sourceLine, const std::string& message)
    : std::runtime_error("Line " + std::to_string(sourceLine) + ": " + message), line(sourceLine) {}

std::vector<Instruction> assemble(std::string_view source) {
    std::istringstream input{std::string(source)};
    std::map<std::string, int> labels;
    std::vector<std::pair<int, std::string>> unresolved;
    std::vector<Instruction> program;
    std::string raw;
    int line = 0;
    while (std::getline(input, raw)) {
        ++line;
        auto code = trim(raw.substr(0, raw.find_first_of(";#")));
        if (code.empty()) continue;
        if (const auto colon = code.find(':'); colon != std::string::npos) {
            const auto label = trim(code.substr(0, colon));
            if (!identifier(label)) throw ParseError(line, "Invalid label '" + label + "'");
            if (!labels.emplace(upper(label), static_cast<int>(program.size())).second)
                throw ParseError(line, "Duplicate label '" + label + "'");
            code = trim(code.substr(colon + 1));
        }
        if (code.empty()) continue;
        if (program.size() == ProgramLimit) throw ParseError(line, "Program exceeds 128 instructions");

        const auto split = code.find_first_of(" \t");
        const auto name = upper(code.substr(0, split));
        const auto tail = split == std::string::npos ? std::string{} : trim(code.substr(split));
        std::vector<std::string> args;
        if (!tail.empty()) {
            std::size_t start = 0;
            for (;;) {
                const auto comma = tail.find(',', start);
                args.push_back(trim(tail.substr(start, comma == std::string::npos ? comma : comma - start)));
                if (args.back().empty()) throw ParseError(line, "Missing operand");
                if (comma == std::string::npos) break;
                start = comma + 1;
            }
        }

        Instruction inst;
        inst.text = code;
        inst.line = line;
        const auto count = [&](std::size_t expected) {
            if (args.size() != expected)
                throw ParseError(line, name + " expects " + std::to_string(expected) + " operand(s)");
        };
        const auto reg = [&](int n) { return readRegister(args[n], line); };

        if (name == "MOV") {
            count(2);
            inst.op = Op::Mov;
            inst.dest = reg(0);
            inst.imm = readImmediate(args[1], line);
        } else if (name == "ADD" || name == "SUB" || name == "MUL" || name == "ADDI") {
            count(3);
            inst.op = name == "ADD" ? Op::Add : name == "SUB" ? Op::Sub : name == "MUL" ? Op::Mul : Op::Addi;
            inst.dest = reg(0);
            inst.a = reg(1);
            if (inst.op == Op::Addi) inst.imm = readImmediate(args[2], line);
            else inst.b = reg(2);
        } else if (name == "LD" || name == "ST") {
            count(2);
            if (name == "LD") {
                inst.op = Op::Load;
                inst.dest = reg(0);
                const auto [base, offset] = readAddress(args[1], line);
                inst.a = base;
                inst.imm = offset;
            } else {
                inst.op = Op::Store;
                const auto [base, offset] = readAddress(args[0], line);
                inst.a = reg(1);
                inst.b = base;
                inst.imm = offset;
            }
        } else if (name == "BEQ" || name == "BNE") {
            count(3);
            inst.op = name == "BEQ" ? Op::Beq : Op::Bne;
            inst.a = reg(0);
            inst.b = reg(1);
            if (!identifier(args[2])) throw ParseError(line, "Expected a branch label");
            unresolved.emplace_back(static_cast<int>(program.size()), args[2]);
        } else if (name == "HALT") {
            count(0);
            inst.op = Op::Halt;
        } else {
            throw ParseError(line, "Unknown opcode '" + name + "'");
        }
        program.push_back(std::move(inst));
    }
    if (program.empty()) throw ParseError(1, "Program contains no instructions");
    for (const auto& [pc, label] : unresolved) {
        const auto it = labels.find(upper(label));
        if (it == labels.end() || it->second >= static_cast<int>(program.size()))
            throw ParseError(program[pc].line, "Undefined instruction label '" + label + "'");
        program[pc].target = it->second;
    }
    return program;
}

const char* mnemonic(Op op) {
    switch (op) {
        case Op::Mov: return "MOV";
        case Op::Add: return "ADD";
        case Op::Addi: return "ADDI";
        case Op::Sub: return "SUB";
        case Op::Mul: return "MUL";
        case Op::Load: return "LD";
        case Op::Store: return "ST";
        case Op::Beq: return "BEQ";
        case Op::Bne: return "BNE";
        case Op::Halt: return "HALT";
        case Op::End: return "END";
    }
    return "";
}

bool isBranch(Op op) { return op == Op::Beq || op == Op::Bne; }

bool branchTaken(Op op, Word a, Word b) { return op == Op::Beq ? a == b : a != b; }

Word arithmetic(Op op, Word a, Word b, std::int32_t imm) {
    switch (op) {
        case Op::Mov: return static_cast<Word>(imm);
        case Op::Add: return a + b;
        case Op::Addi: return a + static_cast<Word>(imm);
        case Op::Sub: return a - b;
        case Op::Mul: return a * b;
        default: return 0;
    }
}

Word addressFor(const Instruction& inst, Word a, Word b) {
    const Word base = inst.op == Op::Load ? a : b;
    return base + static_cast<Word>(inst.imm);
}

Architecture interpret(const std::vector<Instruction>& program, int limit) {
    Architecture state;
    int pc = 0;
    for (int step = 0; step < limit; ++step) {
        if (pc >= static_cast<int>(program.size())) {
            state.fault = "Reached the end of the program without HALT";
            state.faultPc = pc;
            break;
        }
        const auto& inst = program[pc];
        const Word a = inst.a < 0 ? 0 : state.registers[inst.a];
        const Word b = inst.b < 0 ? 0 : state.registers[inst.b];
        Word result = 0;
        int next = pc + 1;
        if (inst.op == Op::Halt) {
            state.halted = true;
            break;
        }
        if (isBranch(inst.op)) {
            if (branchTaken(inst.op, a, b)) next = inst.target;
        } else if (inst.op == Op::Load || inst.op == Op::Store) {
            const auto address = addressFor(inst, a, b);
            if (address >= MemorySize) {
                state.fault = "Word address " + std::to_string(address) + " is outside memory";
                state.faultPc = pc;
                break;
            }
            if (inst.op == Op::Load) result = state.memory[address];
            else state.memory[address] = a;
        } else {
            result = arithmetic(inst.op, a, b, inst.imm);
        }
        if (inst.dest > 0) state.registers[inst.dest] = result;
        pc = next;
    }
    return state;
}

}

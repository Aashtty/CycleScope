#include "core.hpp"

#include <charconv>
#include <fstream>
#include <iostream>
#include <map>

namespace {
using namespace cs;

void string(std::ostream& out, std::string_view value) {
    out << '"';
    for (unsigned char ch : value) {
        if (ch == '"' || ch == '\\') out << '\\' << ch;
        else if (ch < 32) out << "\\u00" << "0123456789abcdef"[ch / 16] << "0123456789abcdef"[ch % 16];
        else out << ch;
    }
    out << '"';
}

template<class Range, class Writer>
void list(std::ostream& out, const Range& values, Writer write) {
    out << '[';
    bool first = true;
    for (const auto& value : values) {
        if (!first) out << ',';
        first = false;
        write(value);
    }
    out << ']';
}

template<class Range>
void numbers(std::ostream& out, const Range& values) {
    list(out, values, [&](int64_t value) { out << value; });
}

void configJson(std::ostream& out, const Config& c) {
    out << "{\"fetchWidth\":" << c.fetchWidth << ",\"decodeWidth\":" << c.decodeWidth
        << ",\"issueWidth\":" << c.issueWidth << ",\"retireWidth\":" << c.retireWidth
        << ",\"robSize\":" << c.robSize << ",\"queueSize\":" << c.queueSize
        << ",\"aluLatency\":" << c.aluLatency << ",\"mulLatency\":" << c.mulLatency
        << ",\"branchLatency\":" << c.branchLatency << ",\"hitLatency\":" << c.hitLatency
        << ",\"missLatency\":" << c.missLatency << ",\"cycles\":" << c.cycles
        << ",\"capacities\":";
    numbers(out, c.capacities);
    out << ",\"predictor\":";
    string(out, c.predictor);
    out << '}';
}

void stateJson(std::ostream& out, const Architecture& a) {
    out << "{\"registers\":";
    numbers(out, a.registers);
    out << ",\"memory\":";
    numbers(out, a.memory);
    out << ",\"halted\":" << a.halted << ",\"fault\":";
    string(out, a.fault);
    out << ",\"faultPc\":" << a.faultPc << '}';
}

void dynamicJson(std::ostream& out, const Core& core, const Dynamic& d) {
    out << "{\"id\":" << d.id << ",\"pc\":" << d.pc << ",\"line\":" << d.inst->line
        << ",\"op\":";
    string(out, mnemonic(d.inst->op));
    out << ",\"text\":";
    string(out, d.inst->text);
    out << ",\"stage\":";
    string(out, stageName(d.stage));
    out << ",\"since\":" << d.stageCycle << ",\"dest\":" << d.dest
        << ",\"archDest\":" << d.inst->dest << ",\"old\":" << d.old << ",\"unit\":";
    string(out, unitName(unitFor(d.inst->op)));
    out << ",\"wait\":";
    string(out, d.wait);
    out << ",\"cache\":";
    string(out, d.cache);
    out << ",\"fault\":";
    string(out, d.fault);
    out << ",\"address\":";
    if (d.hasAddress) out << d.address; else out << "null";
    out << ",\"branch\":";
    if (isBranch(d.inst->op)) {
        out << "{\"predicted\":" << d.predicted << ",\"taken\":";
        if (d.complete) out << d.taken; else out << "null";
        out << ",\"target\":" << d.inst->target << '}';
    } else out << "null";
    out << ",\"issued\":" << d.issued << ",\"finish\":" << d.finish
        << ",\"complete\":" << d.complete << ",\"result\":";
    if (d.complete && d.dest >= 0 && d.fault.empty()) out << d.result; else out << "null";
    out << ",\"sources\":[";
    bool first = true;
    const auto source = [&](int arch, int phys, int producer, Word latched) {
        if (arch < 0) return;
        if (!first) out << ',';
        first = false;
        const bool latchedValue = d.issued >= 0;
        const bool ready = phys >= 0 && (latchedValue ||
            (core.physical[phys].owner == producer && core.physical[phys].ready));
        out << "{\"reg\":" << arch << ",\"phys\":" << phys << ",\"producer\":" << producer
            << ",\"ready\":" << ready << ",\"value\":";
        if (!ready) out << "null";
        else out << (latchedValue ? latched : core.physical[phys].value);
        out << '}';
    };
    source(d.inst->a, d.sourceA, d.producerA, d.valueA);
    source(d.inst->b, d.sourceB, d.producerB, d.valueB);
    out << "]}";
}

void snapshot(std::ostream& out, const Core& c) {
    out << "{\"cycle\":" << c.cycle << ",\"pc\":" << c.pc << ",\"waiting\":" << c.waiting
        << ",\"metrics\":{\"retired\":" << c.metrics.retired << ",\"stallCycles\":" << c.metrics.stalls
        << ",\"branches\":" << c.metrics.branches << ",\"correct\":" << c.metrics.correct
        << ",\"cacheHits\":" << c.metrics.hits << ",\"cacheMisses\":" << c.metrics.misses
        << ",\"squashed\":" << c.metrics.squashed << "},\"instructions\":[";
    bool first = true;
    for (const auto& d : c.instructions) {
        if (!c.visible(d)) continue;
        if (!first) out << ',';
        first = false;
        dynamicJson(out, c, d);
    }
    out << "],\"front\":";
    numbers(out, c.front);
    out << ",\"rob\":";
    numbers(out, c.rob);
    out << ",\"queue\":";
    numbers(out, c.queue);
    out << ",\"rename\":";
    numbers(out, c.rename);
    out << ",\"committedMap\":";
    numbers(out, c.committed);
    out << ",\"cache\":";
    numbers(out, c.cache);
    out << ",\"predictor\":";
    numbers(out, c.prediction);
    out << ",\"physical\":";
    list(out, c.physical, [&](const Physical& p) {
        out << "{\"live\":" << p.live << ",\"ready\":" << p.ready
            << ",\"value\":" << p.value << ",\"owner\":" << p.owner << '}';
    });
    out << ",\"units\":[";
    for (int index = 0; index < UnitCount; ++index) {
        if (index) out << ',';
        out << "{\"name\":";
        string(out, unitName(static_cast<Unit>(index)));
        out << ",\"capacity\":" << c.config.capacities[index] << ",\"busy\":[";
        bool firstUnit = true;
        for (int id : c.rob) {
            const auto& d = c.instruction(id);
            if (!c.unitBusy(d) || unitFor(d.inst->op) != static_cast<Unit>(index)) continue;
            if (!firstUnit) out << ',';
            firstUnit = false;
            out << id;
        }
        out << "]}";
    }
    out << "],\"events\":";
    list(out, c.events, [&](const Event& e) {
        out << "{\"type\":";
        string(out, e.type);
        out << ",\"id\":" << e.id << ",\"detail\":";
        string(out, e.detail);
        out << '}';
    });
    out << ",\"architecture\":";
    stateJson(out, c.architecture);
    out << '}';
}

int integer(std::string_view text) {
    int value = 0;
    const auto* end = text.data() + text.size();
    const auto parsed = std::from_chars(text.data(), end, value);
    if (parsed.ec != std::errc{} || parsed.ptr != end)
        throw std::invalid_argument("Expected an integer, got '" + std::string(text) + "'");
    return value;
}

void option(Config& c, const std::string& flag, const std::string& value) {
    const std::map<std::string, int*> options{
        {"--fetch-width", &c.fetchWidth}, {"--decode-width", &c.decodeWidth},
        {"--issue-width", &c.issueWidth}, {"--retire-width", &c.retireWidth},
        {"--rob-size", &c.robSize}, {"--queue-size", &c.queueSize}, {"--alu-latency", &c.aluLatency},
        {"--mul-latency", &c.mulLatency}, {"--branch-latency", &c.branchLatency},
        {"--hit-latency", &c.hitLatency}, {"--miss-latency", &c.missLatency}, {"--cycles", &c.cycles},
        {"--alu-units", &c.capacities[0]}, {"--mul-units", &c.capacities[1]},
        {"--memory-units", &c.capacities[2]}, {"--branch-units", &c.capacities[3]},
        {"--control-units", &c.capacities[4]}
    };
    if (flag == "--predictor") c.predictor = value;
    else if (const auto it = options.find(flag); it != options.end()) *it->second = integer(value);
    else throw std::invalid_argument("Unknown option " + flag);
}

void run(std::ostream& out, const std::vector<Instruction>& code, const Config& config) {
    Core core(code, config);
    out << std::boolalpha << "{\"config\":";
    configJson(out, config);
    out << ",\"snapshots\":[";
    snapshot(out, core);
    while (core.step()) {
        out << ',';
        snapshot(out, core);
    }
    out << "],\"outcome\":";
    string(out, core.architecture.halted ? "halted" : core.finished() ? "fault" : "cycle-limit");
    out << ",\"verified\":";
    if (core.finished()) {
        const auto reference = interpret(code, config.cycles * config.retireWidth + 1);
        out << (reference == core.architecture);
        if (reference != core.architecture)
            throw std::logic_error("architectural state differs from the in-order interpreter");
    } else out << "null";
    out << "}\n";
}
}

int main(int argc, char** argv) {
    try {
        Config config;
        std::string file = "-";
        bool hasFile = false;
        for (int index = 1; index < argc; ++index) {
            const std::string arg = argv[index];
            if (arg == "--help") {
                std::cout << "Usage: cyclescope [file.asm|-] [--issue-width N] [--rob-size N]\n"
                          << "       [--fetch-width N] [--decode-width N] [--retire-width N] [--queue-size N]\n"
                          << "       [--alu-latency N] [--mul-latency N] [--branch-latency N]\n"
                          << "       [--hit-latency N] [--miss-latency N] [--cycles N]\n"
                          << "       [--predictor adaptive|taken|not-taken]\n"
                          << "       [--alu-units N] [--mul-units N] [--memory-units N] [--branch-units N] [--control-units N]\n"
                          << "Reads assembly from stdin by default and emits JSON cycle snapshots.\n";
                return 0;
            }
            if (arg.starts_with("--")) {
                if (index + 1 == argc) throw std::invalid_argument("Missing value for " + arg);
                option(config, arg, argv[++index]);
            } else {
                if (hasFile) throw std::invalid_argument("Expected at most one source file");
                file = arg;
                hasFile = true;
            }
        }
        std::ifstream input;
        if (file != "-") {
            input.open(file);
            if (!input) throw std::invalid_argument("Unable to open " + file);
        }
        auto& source = file == "-" ? static_cast<std::istream&>(std::cin) : input;
        std::string text;
        for (char ch; source.get(ch);) {
            if (text.size() == 32768) throw std::invalid_argument("Source exceeds 32 KiB");
            text += ch;
        }
        config.validate();
        const auto code = assemble(text);
        run(std::cout, code, config);
    } catch (const ParseError& error) {
        std::cerr << error.what() << '\n';
        return 2;
    } catch (const std::invalid_argument& error) {
        std::cerr << error.what() << '\n';
        return 2;
    } catch (const std::exception& error) {
        std::cerr << "Engine error: " << error.what() << '\n';
        return 1;
    }
}

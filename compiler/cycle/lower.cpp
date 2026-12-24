#include "../../engine/isa.hpp"

#include <llvm/Analysis/LoopInfo.h>
#include <llvm/Analysis/ScalarEvolution.h>
#include <llvm/Analysis/ScalarEvolutionExpressions.h>
#include <llvm/IR/Constants.h>
#include <llvm/IR/IntrinsicInst.h>
#include <llvm/Passes/PassBuilder.h>
#include <llvm/IR/DebugInfoMetadata.h>
#include <llvm/IR/Dominators.h>
#include <llvm/IR/IRBuilder.h>
#include <llvm/IR/Instructions.h>
#include <llvm/IR/Module.h>
#include <llvm/IR/PassManager.h>
#include <llvm/IRReader/IRReader.h>
#include <llvm/Support/JSON.h>
#include <llvm/Support/MemoryBuffer.h>
#include <llvm/Support/SourceMgr.h>
#include <llvm/Transforms/Utils/PromoteMemToReg.h>

#include <algorithm>
#include <array>
#include <map>
#include <sstream>
#include <set>
#include <stdexcept>
#include <string>
#include <vector>
#include <utility>

namespace {
using namespace llvm;

unsigned sourceLine(const Instruction& instruction) {
    auto loc = instruction.getDebugLoc();
    return loc ? loc.getLine() : 0;
}

[[noreturn]] void unsupported(const Instruction& instruction, const std::string& reason) {
    auto line = sourceLine(instruction);
    throw std::runtime_error((line ? "Line " + std::to_string(line) + ": " : "") + reason);
}

// CycleScope has two integer ALUs at default settings and a separate long-latency
// multiplier. A short addition chain exposes a different execution schedule.
struct SmallMultiplyPass : PassInfoMixin<SmallMultiplyPass> {
    PreservedAnalyses run(Function& fn, FunctionAnalysisManager&) {
        SmallVector<BinaryOperator*> candidates;
        for (auto& block : fn)
            for (auto& inst : block)
                if (auto* op = dyn_cast<BinaryOperator>(&inst);
                    op && op->getOpcode() == Instruction::Mul && op->getType()->isIntegerTy(32))
                    candidates.push_back(op);
        bool changed = false;
        for (auto* op : candidates) {
            auto* value = op->getOperand(0);
            auto* constant = dyn_cast<ConstantInt>(op->getOperand(1));
            if (!constant) {
                constant = dyn_cast<ConstantInt>(value);
                value = op->getOperand(1);
            }
            if (!constant || isa<Constant>(value)) continue;
            auto factor = constant->getZExtValue();
            if (factor < 2 || factor > 4) continue;
            IRBuilder<> builder(op);
            builder.SetCurrentDebugLocation(op->getDebugLoc());
            auto* twice = builder.CreateAdd(value, value, "cs.twice");
            auto* result = factor == 2 ? twice :
                builder.CreateAdd(twice, factor == 3 ? value : twice, "cs.product");
            op->replaceAllUsesWith(result);
            op->eraseFromParent();
            changed = true;
        }
        return changed ? PreservedAnalyses::none() : PreservedAnalyses::all();
    }
};

void promoteLocals(Function& fn) {
    SmallVector<AllocaInst*> locals;
    for (auto& instruction : fn.getEntryBlock())
        if (auto* slot = dyn_cast<AllocaInst>(&instruction);
            slot && slot->getAllocatedType()->isIntegerTy(32) && isAllocaPromotable(slot))
            locals.push_back(slot);
    DominatorTree dominators(fn);
    PromoteMemToReg(locals, dominators);
}

// BEQ/BNE can implement a counted less-than loop when ScalarEvolution proves
// the induction value starts at or below the bound and advances by exactly one.
void normalizeLoopTests(Function& fn) {
    FunctionAnalysisManager analyses;
    PassBuilder builder;
    builder.registerFunctionAnalyses(analyses);
    auto& loops = analyses.getResult<LoopAnalysis>(fn);
    auto& evolution = analyses.getResult<ScalarEvolutionAnalysis>(fn);
    SmallVector<ICmpInst*> rewrite;
    for (auto& block : fn) {
        auto* loop = loops.getLoopFor(&block);
        auto* branch = dyn_cast<BranchInst>(block.getTerminator());
        if (!loop || loop->getHeader() != &block || !branch || !branch->isConditional() ||
            !loop->contains(branch->getSuccessor(0)) || loop->contains(branch->getSuccessor(1))) continue;
        auto* compare = dyn_cast<ICmpInst>(branch->getCondition());
        if (!compare || !compare->hasOneUse() ||
            (compare->getPredicate() != ICmpInst::ICMP_SLT && compare->getPredicate() != ICmpInst::ICMP_ULT)) continue;
        auto* limit = dyn_cast<ConstantInt>(compare->getOperand(1));
        auto* recurrence = dyn_cast<SCEVAddRecExpr>(evolution.getSCEV(compare->getOperand(0)));
        if (!limit || !recurrence || recurrence->getLoop() != loop || !recurrence->isAffine()) continue;
        auto* first = dyn_cast<SCEVConstant>(recurrence->getStart());
        auto* step = dyn_cast<SCEVConstant>(recurrence->getStepRecurrence(evolution));
        if (!first || !step || !step->getAPInt().isOne()) continue;
        const auto& start = first->getAPInt();
        if (compare->isSigned() ? start.sle(limit->getValue()) : start.ule(limit->getValue())) rewrite.push_back(compare);
    }
    for (auto* compare : rewrite) compare->setPredicate(ICmpInst::ICMP_NE);
}

std::string reg(int r) { return "R" + std::to_string(r); }

std::string word(int address) {
    return "[R0 + " + std::to_string(address) + "]";
}

struct Home {
    int reg = 0;
    int word = -1;
};

class Lowerer {
public:
    explicit Lowerer(Function& fn) : fn(fn) {}
    std::string run();

private:
    Function& fn;
    std::map<const Value*, Home> homes;
    std::map<const BasicBlock*, std::string> labels;
    std::map<const AllocaInst*, std::pair<int, int>> arrays;
    std::vector<int> phiTemps;
    unsigned instructions = 0;
    unsigned edgeCount = 0;
    int nextWord = 0;
    int phiRegisters = 0;
    std::ostringstream output;

    int allocateWords(int count);
    void emit(const std::string& text, unsigned line);
    void plan(BasicBlock& block);
    int read(Value* value, int scratch, const Instruction& site);
    std::string address(Value* pointer, int scratch, Instruction& site);
    void transfer(BasicBlock* from, BasicBlock* to, unsigned line);
    void branch(BranchInst& inst);
    void initialize(MemIntrinsic& inst);
    void lower(Instruction& instruction);
};

int Lowerer::allocateWords(int count) {
    if (count > cs::MemorySize - nextWord)
        throw std::runtime_error("Arrays and spills exceed CycleScope's 64 memory words.");
    return std::exchange(nextWord, nextWord + count);
}

void Lowerer::emit(const std::string& text, unsigned line) {
    if (++instructions > cs::ProgramLimit)
        throw std::runtime_error("Generated code exceeds CycleScope's 128 instruction limit.");
    output << text;
    if (line) output << " ; C line " << line;
    output << '\n';
}

void Lowerer::plan(BasicBlock& block) {
    std::map<const Instruction*, unsigned> order;
    unsigned index = 0;
    for (auto& inst : block) order[&inst] = ++index;

    // R0 is fixed zero. R6/R7 are reserved for reloading operands and R7 is
    // the return register. Local live intervals can use R1 through R5.
    std::array<unsigned, cs::RegisterCount - 3> usedThrough{};
    std::fill_n(usedThrough.begin(), phiRegisters, ~0u);
    for (auto& inst : block) {
        if (auto* alloc = dyn_cast<AllocaInst>(&inst)) {
            auto* type = dyn_cast<ArrayType>(alloc->getAllocatedType());
            if (!type || !type->getElementType()->isIntegerTy(32) || !alloc->isStaticAlloca() ||
                alloc->isArrayAllocation() || type->getNumElements() == 0 || type->getNumElements() > cs::MemorySize)
                unsupported(inst, "Only 32-bit locals and small fixed arrays are supported.");
            int length = static_cast<int>(type->getNumElements());
            arrays[alloc] = {allocateWords(length), length};
        }
        if (!isa<BinaryOperator, LoadInst>(inst)) continue;
        unsigned begin = order.at(&inst), end = begin;
        bool liveOutside = false;
        for (auto* user : inst.users()) {
            auto* use = dyn_cast<Instruction>(user);
            if (!use || use->getParent() != &block || isa<PHINode>(use)) liveOutside = true;
            else if (isa<GetElementPtrInst, CastInst, ICmpInst>(use)) end = order.at(block.getTerminator());
            else end = std::max(end, order.at(use));
        }
        auto free = std::find_if(usedThrough.begin(), usedThrough.end(), [&](unsigned last) { return last <= begin; });
        if (liveOutside || free == usedThrough.end()) homes[&inst] = {0, allocateWords(1)};
        else {
            *free = end;
            homes[&inst] = {1 + static_cast<int>(free - usedThrough.begin()), -1};
        }
    }
}

int Lowerer::read(Value* value, int scratch, const Instruction& site) {
    auto line = sourceLine(site);
    if (auto* constant = dyn_cast<ConstantInt>(value); constant && constant->getBitWidth() == 32) {
        auto number = constant->getSExtValue();
        if (number == 0) return 0;
        emit("MOV " + reg(scratch) + ", " + std::to_string(number), line);
        return scratch;
    }
    if (auto it = homes.find(value); it != homes.end()) {
        if (it->second.reg) return it->second.reg;
        emit("LD " + reg(scratch) + ", " + word(it->second.word), line);
        return scratch;
    }
    unsupported(site, "Expected a defined 32-bit integer value.");
}

std::string Lowerer::address(Value* pointer, int scratch, Instruction& site) {
    if (auto* alloc = dyn_cast<AllocaInst>(pointer); alloc && arrays.contains(alloc))
        return word(arrays.at(alloc).first);
    auto* gep = dyn_cast<GetElementPtrInst>(pointer);
    if (!gep || gep->getNumIndices() != 2) unsupported(site, "Expected an address inside a local fixed array.");
    auto* array = dyn_cast<AllocaInst>(gep->getPointerOperand());
    auto first = gep->idx_begin();
    const auto* zero = dyn_cast<ConstantInt>(first->get());
    if (!array || !arrays.contains(array) || !zero || !zero->isZero())
        unsupported(site, "Only one-dimensional local arrays are supported.");
    auto index = (first + 1)->get();
    const auto [base, count] = arrays.at(array);
    if (auto* literal = dyn_cast<ConstantInt>(index)) {
        const auto offset = literal->getSExtValue();
        if (offset < 0 || offset >= count) unsupported(site, "Array index is outside the declared size.");
        return word(base + static_cast<int>(offset));
    }
    if (auto* extend = dyn_cast<CastInst>(index);
        extend && isa<SExtInst, ZExtInst>(extend) && extend->getOperand(0)->getType()->isIntegerTy(32))
        index = extend->getOperand(0);
    return "[" + reg(read(index, scratch, site)) + " + " + std::to_string(base) + "]";
}

void Lowerer::transfer(BasicBlock* from, BasicBlock* to, unsigned line) {
    auto phis = to->phis();
    bool parallel = false;
    size_t count = 0;
    for (auto& phi : phis) {
        auto* old = dyn_cast<PHINode>(phi.getIncomingValueForBlock(from));
        if (old && old->getParent() == to && old != &phi) parallel = true;
        ++count;
    }
    if (parallel) while (phiTemps.size() < count) phiTemps.push_back(allocateWords(1));
    size_t i = 0;
    for (auto& phi : phis) {
        auto* incoming = phi.getIncomingValueForBlock(from);
        if (incoming == &phi && !parallel) continue;
        auto value = read(incoming, 6, phi);
        const auto home = homes.at(&phi);
        if (parallel || !home.reg) emit("ST " + word(parallel ? phiTemps[i++] : home.word) + ", " + reg(value), line);
        else if (home.reg != value) emit("ADD " + reg(home.reg) + ", " + reg(value) + ", R0", line);
    }
    if (parallel) {
        i = 0;
        for (auto& phi : phis) {
            const auto home = homes.at(&phi);
            emit("LD " + reg(home.reg ? home.reg : 6) + ", " + word(phiTemps[i++]), line);
            if (!home.reg) emit("ST " + word(home.word) + ", R6", line);
        }
    }
}

void Lowerer::branch(BranchInst& inst) {
    const auto line = sourceLine(inst);
    if (inst.isUnconditional()) {
        auto* target = inst.getSuccessor(0);
        transfer(inst.getParent(), target, line);
        if (inst.getParent()->getNextNode() != target) emit("BEQ R0, R0, " + labels.at(target), line);
        return;
    }
    auto* yes = inst.getSuccessor(0);
    auto* no = inst.getSuccessor(1);
    Value* condition = inst.getCondition();
    if (auto* constant = dyn_cast<ConstantInt>(condition)) {
        auto* target = constant->isZero() ? no : yes;
        transfer(inst.getParent(), target, line);
        if (inst.getParent()->getNextNode() != target) emit("BEQ R0, R0, " + labels.at(target), line);
        return;
    }
    auto* compare = dyn_cast<ICmpInst>(condition);
    if (!compare || !compare->isEquality()) unsupported(inst,
        "Use == or != for conditions, or a counted loop with a constant bound and a +1 step.");
    const auto edge = "edge" + std::to_string(++edgeCount);
    const auto target = yes->phis().empty() ? labels.at(yes) : edge;
    auto a = read(compare->getOperand(0), 6, inst);
    auto b = read(compare->getOperand(1), 7, inst);
    emit(std::string(compare->getPredicate() == ICmpInst::ICMP_EQ ? "BEQ " : "BNE ") +
        reg(a) + ", " + reg(b) + ", " + target, line);
    transfer(inst.getParent(), no, line);
    if (target == edge || inst.getParent()->getNextNode() != no)
        emit("BEQ R0, R0, " + labels.at(no), line);
    if (target == edge) {
        output << edge << ":\n";
        transfer(inst.getParent(), yes, line);
        emit("BEQ R0, R0, " + labels.at(yes), line);
    }
}

void Lowerer::initialize(MemIntrinsic& inst) {
    auto* alloc = dyn_cast<AllocaInst>(inst.getDest());
    auto* bytes = dyn_cast<ConstantInt>(inst.getLength());
    if (!alloc || !arrays.contains(alloc) || !bytes || inst.isVolatile())
        unsupported(inst, "Only fixed array initializers are supported.");
    auto [base, length] = arrays.at(alloc);
    if (bytes->getZExtValue() != static_cast<unsigned>(length * 4))
        unsupported(inst, "Array initializer must fit its declared size.");
    Constant* init = nullptr;
    if (auto* memset = dyn_cast<MemSetInst>(&inst)) {
        auto* value = dyn_cast<ConstantInt>(memset->getValue());
        if (!value || !value->isZero()) unsupported(inst, "Only zero-filled array initialization is supported here.");
    } else if (auto* copy = dyn_cast<MemCpyInst>(&inst)) {
        auto* global = dyn_cast<GlobalVariable>(copy->getSource());
        if (!global || !global->isConstant() || !global->hasInitializer())
            unsupported(inst, "Array initializers must use integer constants.");
        init = global->getInitializer();
    } else unsupported(inst, "Unsupported memory intrinsic.");
    for (int i = 0; i < length; ++i) {
        int value = init ? read(init->getAggregateElement(static_cast<unsigned>(i)), 6, inst) : 0;
        emit("ST " + word(base + i) + ", " + reg(value), sourceLine(inst));
    }
}

void Lowerer::lower(Instruction& inst) {
    auto line = sourceLine(inst);
    if (auto* op = dyn_cast<BinaryOperator>(&inst)) {
        const auto code = op->getOpcode();
        if (!op->getType()->isIntegerTy(32) || (code != Instruction::Add && code != Instruction::Sub && code != Instruction::Mul))
            unsupported(inst, "Arithmetic supports 32-bit addition, subtraction and multiplication.");
        const auto home = homes.at(op);
        const int d = home.reg ? home.reg : 6;
        int a = read(op->getOperand(0), 6, inst);
        if (auto* immediate = dyn_cast<ConstantInt>(op->getOperand(1)); code == Instruction::Add && immediate) {
            emit("ADDI " + reg(d) + ", " + reg(a) + ", " + std::to_string(immediate->getSExtValue()), line);
        } else {
            int b = read(op->getOperand(1), 7, inst);
            emit(std::string(code == Instruction::Add ? "ADD " : code == Instruction::Sub ? "SUB " : "MUL ") +
                reg(d) + ", " + reg(a) + ", " + reg(b), line);
        }
        if (home.word >= 0) emit("ST " + word(home.word) + ", " + reg(d), line);
        return;
    }
    if (isa<AllocaInst, PHINode, GetElementPtrInst, DbgInfoIntrinsic>(inst)) return;
    if (auto* compare = dyn_cast<ICmpInst>(&inst);
        compare && compare->getType()->isIntegerTy(1) && compare->getOperand(0)->getType()->isIntegerTy(32) &&
        compare->hasOneUse() && isa<BranchInst>(*compare->user_begin())) return;
    if (isa<SExtInst, ZExtInst>(inst) && llvm::all_of(inst.users(), [](User* user) { return isa<GetElementPtrInst>(user); })) return;
    if (auto* load = dyn_cast<LoadInst>(&inst)) {
        if (!load->getType()->isIntegerTy(32) || !load->isSimple()) unsupported(inst, "Only ordinary 32-bit loads are supported.");
        const auto home = homes.at(load);
        const int d = home.reg ? home.reg : 6;
        const auto location = address(load->getPointerOperand(), 6, inst);
        emit("LD " + reg(d) + ", " + location, line);
        if (home.word >= 0) emit("ST " + word(home.word) + ", " + reg(d), line);
        return;
    }
    if (auto* store = dyn_cast<StoreInst>(&inst)) {
        if (!store->getValueOperand()->getType()->isIntegerTy(32) || !store->isSimple())
            unsupported(inst, "Only ordinary 32-bit stores are supported.");
        const auto location = address(store->getPointerOperand(), 6, inst);
        int value = read(store->getValueOperand(), 7, inst);
        emit("ST " + location + ", " + reg(value), line);
        return;
    }
    if (auto* memory = dyn_cast<MemIntrinsic>(&inst)) { initialize(*memory); return; }
    if (auto* jump = dyn_cast<BranchInst>(&inst)) { branch(*jump); return; }
    if (auto* ret = dyn_cast<ReturnInst>(&inst)) {
        auto value = read(ret->getReturnValue(), 7, inst);
        if (value != 7) emit("ADD R7, " + reg(value) + ", R0", line);
        emit("HALT", line);
        return;
    }
    unsupported(inst, std::string("Unsupported LLVM instruction '") + inst.getOpcodeName() + "'.");
}

std::string Lowerer::run() {
    for (auto& block : fn) for (auto& phi : block.phis()) {
        if (!phi.getType()->isIntegerTy(32)) unsupported(phi, "Only 32-bit local values can cross branches.");
        homes[&phi] = phiRegisters < 2 ? Home{++phiRegisters, -1} : Home{0, allocateWords(1)};
    }
    unsigned blockIndex = 0;
    for (auto& block : fn) {
        labels[&block] = "block" + std::to_string(++blockIndex);
        plan(block);
    }
    for (auto& block : fn) {
        output << labels.at(&block) << ":\n";
        for (auto& inst : block) lower(inst);
    }
    return output.str();
}
}

namespace {
void validateNode(const json::Object& node, unsigned depth) {
    if (depth > 100) throw std::runtime_error("This C program is nested too deeply.");
    auto kind = node.getString("kind").value_or("");
    if (kind.empty()) return; // Empty optional child of a for statement.
    if (kind == "TranslationUnitDecl") {
        unsigned functions = 0;
        if (const auto* children = node.getArray("inner")) {
            for (const auto& child : *children) {
                const auto* decl = child.getAsObject();
                if (!decl || decl->getBoolean("isImplicit").value_or(false)) continue;
                if (decl->getString("kind") != "FunctionDecl")
                    throw std::runtime_error("Only the kernel function may be defined at file scope.");
                ++functions;
                validateNode(*decl, depth + 1);
            }
        }
        if (functions != 1) throw std::runtime_error("Define exactly one function with signature int kernel(void).");
        return;
    }

    static const std::set<StringRef> allowed = {
        "FunctionDecl", "CompoundStmt", "DeclStmt", "VarDecl", "ReturnStmt", "IntegerLiteral",
        "DeclRefExpr", "ParenExpr", "ImplicitCastExpr", "BinaryOperator", "UnaryOperator",
        "CompoundAssignOperator", "ArraySubscriptExpr", "InitListExpr", "ImplicitValueInitExpr",
        "IfStmt", "ForStmt", "WhileStmt", "DoStmt", "NullStmt", "BreakStmt", "ContinueStmt"
    };
    if (!allowed.contains(kind)) throw std::runtime_error("Unsupported C construct: " + kind.str() + ".");
    const auto* type = node.getObject("type");
    auto spelling = type ? type->getString("qualType").value_or("") : StringRef();
    if (kind == "FunctionDecl" &&
        (node.getString("name") != "kernel" || spelling != "int (void)" || node.getString("storageClass")))
        throw std::runtime_error("Define one function with signature int kernel(void).");
    if (kind == "VarDecl" || kind == "IntegerLiteral") {
        spelling.consume_front("const ");
        auto [base, suffix] = spelling.split('[');
        if (node.getString("storageClass") || (base != "int" && base != "unsigned int"))
            throw std::runtime_error("Use automatic 32-bit int or unsigned int locals.");
        if (spelling.contains('[')) {
            unsigned length = 0;
            if (kind != "VarDecl" || !suffix.consume_back("]") ||
                suffix.getAsInteger(10, length) || length == 0 || length > cs::MemorySize)
                throw std::runtime_error("Use a one-dimensional fixed array with 1 to 64 elements.");
        }
    }
    if (auto opcode = node.getString("opcode")) {
        static const std::set<StringRef> binary = {"+", "-", "*", "=", "==", "!=", "<", "+=", "-=", "*="};
        static const std::set<StringRef> unary = {"+", "-", "++", "--", "!"};
        if (!(kind == "UnaryOperator" ? unary : binary).contains(*opcode))
            throw std::runtime_error("Unsupported C operator '" + opcode->str() + "'.");
    }
    if (const auto* children = node.getArray("inner"))
        for (const auto& child : *children)
            if (const auto* object = child.getAsObject()) validateNode(*object, depth + 1);
}

int validateAST(MemoryBufferRef input) {
    auto parsed = json::parse(input.getBuffer());
    if (!parsed) { consumeError(parsed.takeError()); errs() << "Could not parse the Clang AST.\n"; return 2; }
    try {
        if (const auto* object = parsed->getAsObject()) validateNode(*object, 0);
        else throw std::runtime_error("Clang did not emit a translation unit.");
    } catch (const std::exception& error) {
        errs() << error.what() << '\n';
        return 2;
    }
    return 0;
}
}

int main(int argc, char** argv) {
    bool optimize = false, printIR = false, validate = false;
    for (int i = 1; i < argc; ++i) {
        const std::string option = argv[i];
        if (option == "--multiply-to-add") optimize = true;
        else if (option == "--print-ir") printIR = true;
        else if (option == "--validate-c-ast") validate = true;
        else {
            errs() << "Usage: cyclescope-lower [--multiply-to-add] [--print-ir] < kernel.ll\n";
            return 2;
        }
    }
    LLVMContext context;
    SMDiagnostic diagnostic;
    auto input = MemoryBuffer::getSTDIN();
    if (!input) { errs() << "Unable to read LLVM IR.\n"; return 2; }
    if (validate) return validateAST((*input)->getMemBufferRef());
    auto module = parseIR((*input)->getMemBufferRef(), diagnostic, context);
    if (!module) { diagnostic.print(argv[0], errs()); return 2; }
    try {
        if (!module->getModuleInlineAsm().empty()) throw std::runtime_error("Inline assembly is outside the C subset.");
        auto* fn = module->getFunction("kernel");
        if (!fn || fn->isDeclaration() || fn->arg_size() != 0 || !fn->getReturnType()->isIntegerTy(32))
            throw std::runtime_error("Define one function with signature int kernel(void).");
        for (const auto& function : *module)
            if (&function != fn && !function.isIntrinsic())
                throw std::runtime_error("Additional functions and external calls are outside the C subset.");
        promoteLocals(*fn);
        normalizeLoopTests(*fn);
        if (optimize) {
            FunctionAnalysisManager analyses;
            SmallMultiplyPass{}.run(*fn, analyses);
        }
        if (printIR) module->print(outs(), nullptr);
        else {
            const auto assembly = Lowerer(*fn).run();
            cs::assemble(assembly);
            outs() << assembly;
        }
    } catch (const std::exception& error) {
        errs() << error.what() << '\n';
        return 2;
    }
}

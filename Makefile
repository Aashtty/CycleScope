CXX := c++
CXXFLAGS ?= -std=c++20 -O2 -Wall -Wextra -Wpedantic -Wconversion -Wno-sign-conversion
ENGINE := engine/isa.cpp engine/core.cpp engine/main.cpp
HEADERS := engine/isa.hpp engine/core.hpp

.PHONY: all test build serve clean

all: out/cyclescope

out/cyclescope: $(ENGINE) $(HEADERS)
	mkdir -p out
	$(CXX) $(CXXFLAGS) $(ENGINE) -o $@

test: out/cyclescope
	node --test tests/*.test.mjs

build: out/cyclescope
	node tools/build.mjs

serve: out/cyclescope
	node server.mjs

clean:
	rm -rf out dist

LLVM_CONFIG ?= llvm-config
LLVM_RPATH = -Wl,-rpath,$$($(LLVM_CONFIG) --libdir)
out/cyclescope-lower: compiler/cycle/lower.cpp engine/isa.cpp engine/isa.hpp
	mkdir -p out
	$(CXX) $$($(LLVM_CONFIG) --cxxflags) -std=c++20 -fexceptions -O2 compiler/cycle/lower.cpp engine/isa.cpp $$($(LLVM_CONFIG) --ldflags --system-libs --libs core irreader transformutils analysis passes) $(LLVM_RPATH) -o $@

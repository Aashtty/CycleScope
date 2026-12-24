package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

const source = "int twice(int x) { return x * 2; }\n"

var running = make(chan struct{}, 1)

func smoke(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	reply := func(status int, payload map[string]any) {
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(payload)
	}
	if r.Method != http.MethodGet || r.ContentLength > 0 || len(r.TransferEncoding) != 0 {
		reply(http.StatusMethodNotAllowed, map[string]any{"error": "Use GET with no request body."})
		return
	}
	select {
	case running <- struct{}{}:
		defer func() { <-running }()
	default:
		reply(http.StatusTooManyRequests, map[string]any{"error": "Smoke test already running."})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	clang := "/bin/clang"
	if override := os.Getenv("SMOKE_CLANG"); override != "" {
		clang = override
	}
	version, err := exec.CommandContext(ctx, clang, "--version").Output()
	if err != nil {
		reply(http.StatusBadGateway, map[string]any{"error": "Could not start Clang."})
		return
	}
	cmd := exec.CommandContext(ctx, clang, "-x", "c", "-ffreestanding", "-nostdinc",
		"-fno-crash-diagnostics", "-O1", "-emit-llvm", "-S", "-o", "-", "-")
	cmd.Stdin = strings.NewReader(source)
	var diagnostics bytes.Buffer
	cmd.Stderr = &diagnostics
	start := time.Now()
	ir, err := cmd.Output()
	if err != nil || !bytes.Contains(ir, []byte("@twice(")) {
		log.Printf("clang smoke failed: %v %s", err, diagnostics.String())
		reply(http.StatusBadGateway, map[string]any{"error": "Clang failed to emit the expected LLVM IR."})
		return
	}
	var bundleBytes any
	if bytesOnDisk, err := os.ReadFile("/bundle-bytes"); err == nil {
		if size, err := strconv.Atoi(strings.TrimSpace(string(bytesOnDisk))); err == nil {
			bundleBytes = size
		}
	}
	reply(http.StatusOK, map[string]any{
		"clang": strings.SplitN(string(version), "\n", 2)[0],
		"source": source, "llvmIr": string(ir), "compileMs": time.Since(start).Milliseconds(),
		"bundleBytes": bundleBytes,
	})
}

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/clang-smoke", smoke)
	server := &http.Server{Addr: ":" + port, Handler: mux,
		ReadHeaderTimeout: 3 * time.Second, WriteTimeout: 8 * time.Second, MaxHeaderBytes: 8 * 1024}
	log.Fatal(server.ListenAndServe())
}

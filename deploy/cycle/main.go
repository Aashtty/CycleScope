package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

const home = "/app"

type request struct {
	Source string                     `json:"source"`
	Config map[string]json.RawMessage `json:"config"`
}

type boundedBuffer struct {
	bytes.Buffer
	limit int
}
func (b *boundedBuffer) Write(p []byte) (int, error) {
	if len(p) > b.limit-b.Len() {
		return 0, errors.New("tool output exceeded its limit")
	}
	return b.Buffer.Write(p)
}

func run(ctx context.Context, max int, source, path string, flags ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, path, flags...)
	cmd.Env = []string{"LC_ALL=C"}
	cmd.Stdin = strings.NewReader(source)
	stdout := &boundedBuffer{limit: max}
	stderr := &boundedBuffer{limit: 16 * 1024}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		if stderr.Len() > 0 {
			return nil, errors.New(strings.TrimSpace(stderr.String()))
		}
		return nil, err
	}
	return stdout.Bytes(), nil
}

func send(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(data)
}

func message(w http.ResponseWriter, status int, err error) {
	send(w, status, map[string]string{"error": err.Error()})
}

func parse(w http.ResponseWriter, r *http.Request, limit int) (request, bool) {
	var payload request
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		message(w, http.StatusMethodNotAllowed, errors.New("Use POST for this endpoint."))
		return payload, false
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64*1024))
	if err != nil {
		message(w, http.StatusRequestEntityTooLarge, errors.New("Request exceeds 64 KiB."))
		return payload, false
	}
	if json.Unmarshal(data, &payload) != nil || strings.TrimSpace(payload.Source) == "" || len(payload.Source) > limit {
		message(w, http.StatusBadRequest, fmt.Errorf("Provide a source string of at most %d bytes.", limit))
		return payload, false
	}
	return payload, true
}

var compilerSlots = make(chan struct{}, 2)

func compile(w http.ResponseWriter, r *http.Request) {
	payload, ok := parse(w, r, 12*1024)
	if !ok { return }
	select {
	case compilerSlots <- struct{}{}:
		defer func() { <-compilerSlots }()
	default:
		message(w, http.StatusTooManyRequests, errors.New("Compiler busy. Try again shortly."))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 9*time.Second)
	defer cancel()
	flags := []string{"--target=x86_64-unknown-linux-gnu", "-x", "c", "-std=c17",
		"-ffreestanding", "-nostdinc", "-fno-builtin", "-ivfsoverlay", home+"/closed-filesystem.json",
		"-gline-tables-only", "-fdebug-compilation-dir=.", "-fno-color-diagnostics", "-fno-caret-diagnostics",
		"-fno-crash-diagnostics", "-fwrapv", "-O0", "-Xclang", "-disable-O0-optnone"}
	ast, err := run(ctx, 1024*1024, payload.Source, "/bin/clang", append(flags, "-fsyntax-only", "-Xclang", "-ast-dump=json", "-")...)
	if err != nil { message(w, 422, err); return }
	if _, err := run(ctx, 1024, string(ast), "/bin/cyclescope-lower", "--validate-c-ast"); err != nil {
		message(w, 422, err); return
	}
	ir, err := run(ctx, 256*1024, payload.Source, "/bin/clang", append(flags, "-emit-llvm", "-S", "-o", "-", "-")...)
	if err != nil { message(w, 422, err); return }
	var variants []map[string]any
	for _, enabled := range []bool{false, true} {
		var options []string
		if enabled { options = []string{"--multiply-to-add"} }
		assembly, err := run(ctx, 64*1024, string(ir), "/bin/cyclescope-lower", options...)
		if err != nil { message(w, 422, err); return }
		view, err := run(ctx, 256*1024, string(ir), "/bin/cyclescope-lower", append(options, "--print-ir")...)
		if err != nil { message(w, 422, err); return }
		variants = append(variants, map[string]any{"enabled": enabled, "asm": string(assembly), "ir": string(view)})
	}
	send(w, 200, map[string]any{"variants": variants})
}

var simulatorSlots = make(chan struct{}, 4)
var flags = map[string]string{
	"fetchWidth": "fetch-width", "decodeWidth": "decode-width", "issueWidth": "issue-width",
	"retireWidth": "retire-width", "robSize": "rob-size", "queueSize": "queue-size",
	"aluLatency": "alu-latency", "mulLatency": "mul-latency", "branchLatency": "branch-latency",
	"hitLatency": "hit-latency", "missLatency": "miss-latency", "cycles": "cycles",
	"aluUnits": "alu-units", "mulUnits": "mul-units", "memoryUnits": "memory-units",
	"branchUnits": "branch-units", "controlUnits": "control-units", "predictor": "predictor",
}

func simulate(w http.ResponseWriter, r *http.Request) {
	payload, ok := parse(w, r, 32*1024)
	if !ok { return }
	var keys []string
	for key := range payload.Config { keys = append(keys, key) }
	sort.Strings(keys)
	var args []string
	for _, key := range keys {
		flag, exists := flags[key]
		if !exists { message(w, 400, fmt.Errorf("Invalid configuration field %s.", key)); return }
		raw := payload.Config[key]
		var value string
		if key == "predictor" {
			if json.Unmarshal(raw, &value) != nil || value == "" {
				message(w, 400, errors.New("Predictor must be a string.")); return
			}
		} else {
			var number int
			if string(raw) == "null" || json.Unmarshal(raw, &number) != nil {
				message(w, 400, fmt.Errorf("%s must be an integer.", key)); return
			}
			value = strconv.Itoa(number)
		}
		args = append(args, "--"+flag, value)
	}
	select {
	case simulatorSlots <- struct{}{}:
		defer func() { <-simulatorSlots }()
	default:
		message(w, http.StatusTooManyRequests, errors.New("Simulator busy. Try again shortly."))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	trace, err := run(ctx, 48*1024*1024, payload.Source, "/bin/cyclescope", args...)
	if err != nil {
		var exit *exec.ExitError
		status := 400
		if errors.As(err, &exit) || errors.Is(ctx.Err(), context.DeadlineExceeded) || strings.HasPrefix(err.Error(), "Engine error") { status = 500 }
		message(w, status, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	// Flush successful traces as chunks, including those larger than Vercel's buffered limit.
	flusher := http.NewResponseController(w)
	buf := bytes.NewReader(trace)
	chunk := make([]byte, 64*1024)
	for {
		n, err := buf.Read(chunk)
		if n > 0 {
			if _, err := w.Write(chunk[:n]); err != nil { return }
			if err := flusher.Flush(); err != nil { return }
		}
		if err != nil { return }
	}
}

func samples() []map[string]any {
	dir := filepath.Join(home, "samples")
	catalog, err := os.ReadFile(filepath.Join(dir, "catalog.json"))
	if err != nil { log.Fatal(err) }
	var list []map[string]any
	if err := json.Unmarshal(catalog, &list); err != nil { log.Fatal(err) }
	for _, sample := range list {
		name, ok := sample["file"].(string)
		if !ok { log.Fatal("Sample missing a filename") }
		source, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil { log.Fatal(err) }
		sample["source"] = string(source)
	}
	return list
}

func main() {
	port := os.Getenv("PORT")
	if port == "" { port = "8080" }
	mux := http.NewServeMux()
	list := samples()
	mux.HandleFunc("GET /api/samples", func(w http.ResponseWriter, _ *http.Request) { send(w, 200, list) })
	mux.HandleFunc("/api/simulate", simulate)
	mux.HandleFunc("/api/cycle-compile", compile)
	mux.HandleFunc("GET /model.md", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFile(w, r, home+"/docs/model.md")
	})
	mux.HandleFunc("GET /compiler.md", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFile(w, r, home+"/docs/c-to-cycle.md")
	})
	mux.Handle("/", http.FileServer(http.Dir(home+"/web")))
	server := &http.Server{Addr: ":" + port, Handler: mux,
		ReadHeaderTimeout: 3*time.Second, ReadTimeout: 6*time.Second, WriteTimeout: 18*time.Second, MaxHeaderBytes: 16*1024}
	log.Fatal(server.ListenAndServe())
}

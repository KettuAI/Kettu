package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"
)

// version is overridden at build time via -ldflags "-X main.version=<semver>".
var version = "dev"

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	fs := flag.NewFlagSet("kettu-gateway", flag.ContinueOnError)
	port := fs.Int("port", 7425, "loopback port to listen on (0 for ephemeral)")
	dataDir := fs.String("data", "", "host data directory for gateway request logs")
	showVersion := fs.Bool("version", false, "print version and exit")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *showVersion {
		fmt.Println(version)
		return 0
	}
	if *port < 0 || *port > 65535 {
		events := NewEventWriter(os.Stdout)
		_ = events.Emit(ErrorEvent{
			Type:    "error",
			Code:    "invalid_port",
			Message: fmt.Sprintf("invalid port: %d", *port),
		})
		return 2
	}

	events := NewEventWriter(os.Stdout)
	recorder, err := NewRecorder(*dataDir, events)
	if err != nil {
		_ = events.Emit(ErrorEvent{
			Type:    "error",
			Code:    "storage_error",
			Message: err.Error(),
		})
		return 1
	}
	defer func() { _ = recorder.Close() }()

	ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", *port))
	if err != nil {
		code := "listen_failed"
		if isAddrInUse(err) {
			code = "port_in_use"
		}
		_ = events.Emit(ErrorEvent{
			Type:    "error",
			Code:    code,
			Message: err.Error(),
		})
		return 1
	}

	actualPort := ln.Addr().(*net.TCPAddr).Port
	state := NewState(nil)
	gw := NewGateway(state, recorder, events, nil)
	srv := &http.Server{
		Handler:           gw,
		ReadHeaderTimeout: 30 * time.Second,
	}

	var stopOnce sync.Once
	stopServer := func() {
		stopOnce.Do(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := srv.Shutdown(ctx); err != nil {
				_ = srv.Close()
			}
		})
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)
	go func() {
		<-sigCh
		stopServer()
	}()

	go func() {
		_ = ReadControlStream(os.Stdin, state, events, stopServer)
	}()

	if err := events.Emit(ReadyEvent{
		Type:    "ready",
		Port:    actualPort,
		Version: version,
	}); err != nil {
		stopServer()
		return 1
	}

	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		_ = events.Emit(ErrorEvent{
			Type:    "error",
			Code:    "server_error",
			Message: err.Error(),
		})
		return 1
	}
	return 0
}

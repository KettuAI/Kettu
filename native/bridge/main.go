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
	"strings"
	"syscall"
	"time"
)

var version = "dev"

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	fs := flag.NewFlagSet("kettu-protocol-bridge", flag.ContinueOnError)
	showVersion := fs.Bool("version", false, "print version and exit")
	host := fs.String("host", "127.0.0.1", "loopback listen host")
	port := fs.Int("port", 0, "loopback listen port (0 for random)")
	if err := fs.Parse(args); err != nil {
		fmt.Fprintf(os.Stderr, "bridge: %v\n", err)
		return 2
	}
	if *showVersion {
		fmt.Println(version)
		return 0
	}

	listenHost := strings.TrimSpace(*host)
	if listenHost == "" {
		listenHost = "127.0.0.1"
	}
	if !isLoopbackListenHost(listenHost) {
		fmt.Fprintf(os.Stderr, "bridge: refusing to listen on non-loopback host %q\n", listenHost)
		return 2
	}
	if *port < 0 || *port > 65535 {
		fmt.Fprintf(os.Stderr, "bridge: invalid port %d\n", *port)
		return 2
	}

	writer := newControlWriter(os.Stdout)
	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()

	addr := net.JoinHostPort(listenHost, fmt.Sprintf("%d", *port))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		if isAddrInUse(err) || (*port != 0 && isBindPermissionDenied(err)) {
			_ = writer.Send(bridgeOutMessage{
				Type:  "port_in_use",
				Port:  *port,
				Error: err.Error(),
			})
			return 3
		}
		_ = writer.Send(bridgeOutMessage{
			Type:    "error",
			Message: fmt.Sprintf("listen %s: %v", addr, err),
		})
		return 1
	}

	tcpAddr, _ := ln.Addr().(*net.TCPAddr)
	actualPort := *port
	actualHost := listenHost
	if tcpAddr != nil {
		actualPort = tcpAddr.Port
		if tcpAddr.IP != nil {
			actualHost = tcpAddr.IP.String()
		}
	}

	srv := &http.Server{
		Handler:           newBridgeServer(store, transports, writer),
		ReadHeaderTimeout: 30 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	go func() {
		select {
		case <-sigCh:
			cancel()
		case <-ctx.Done():
		}
	}()

	go func() {
		runControlLoop(ctx, os.Stdin, store, writer, cancel)
		// Stdin closed (parent exited) or shutdown command received.
		cancel()
	}()

	serveErrCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErrCh <- err
			cancel()
		}
		close(serveErrCh)
	}()

	if err := writer.Send(bridgeOutMessage{
		Type:    "ready",
		Host:    actualHost,
		Port:    actualPort,
		Version: version,
	}); err != nil {
		cancel()
	}

	<-ctx.Done()

	shutCtx, shutCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer shutCancel()
	_ = srv.Shutdown(shutCtx)

	if err := <-serveErrCh; err != nil {
		fmt.Fprintf(os.Stderr, "bridge: server error: %v\n", err)
		return 1
	}
	return 0
}

func isLoopbackListenHost(host string) bool {
	trimmed := strings.Trim(strings.TrimSpace(host), "[]")
	if strings.EqualFold(trimmed, "localhost") {
		return true
	}
	ip := net.ParseIP(trimmed)
	return ip != nil && ip.IsLoopback()
}

func isAddrInUse(err error) bool {
	if errors.Is(err, syscall.EADDRINUSE) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "address already in use") ||
		strings.Contains(msg, "only one usage of each socket address")
}

func isBindPermissionDenied(err error) bool {
	if errors.Is(err, syscall.EACCES) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "permission denied") ||
		strings.Contains(msg, "access a socket in a way forbidden by its access permissions")
}

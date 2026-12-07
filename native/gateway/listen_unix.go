//go:build !windows

package main

import (
	"errors"
	"strings"
	"syscall"
)

func isAddrInUse(err error) bool {
	if errors.Is(err, syscall.EADDRINUSE) {
		return true
	}
	return err != nil && strings.Contains(strings.ToLower(err.Error()), "address already in use")
}

//go:build windows

package main

import (
	"errors"
	"strings"
	"syscall"
)

const wsaeAddrInUse syscall.Errno = 10048

func isAddrInUse(err error) bool {
	if errors.Is(err, wsaeAddrInUse) {
		return true
	}
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "address already in use") || strings.Contains(msg, "only one usage of each socket address")
}

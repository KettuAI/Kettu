// Command kettu-core does the parts of Kettu's background work that need no JavaScript. The app
// starts it, talks to it over the standard streams and ends it by closing them.
package main

import (
	"fmt"
	"os"
	"runtime"
	"runtime/debug"
	"slices"
	"time"
	_ "time/tzdata" // Some systems, such as small containers, have no time zones of their own.

	"github.com/kettuai/kettu/native/core/internal/pipe"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers"
	"github.com/kettuai/kettu/native/core/internal/usage/service"
)

// version is the app's, set by the build.
var version = "development"

const (
	// protocol is raised when the messages change so that an app of another version is refused.
	protocol = 1
	// memoryLimit is where the collector starts to work harder; it is no hard end.
	memoryLimit = 256 << 20
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--version" {
		fmt.Println(version)
		return
	}
	limitUse()
	followZone()
	out := pipe.NewWriter(os.Stdout)
	out.Send(map[string]any{"service": "core", "type": "hello", "protocol": protocol, "version": version})
	var usage *service.Service
	err := pipe.Serve(os.Stdin, func(request *pipe.Request) {
		switch {
		case request.Service == "usage" && request.Op == "open" && usage == nil:
			var body struct {
				File string `json:"file"`
				// Readers names the harnesses whose logs are read; all when left out.
				Readers *[]string `json:"readers"`
			}
			if err := request.Read(&body); err != nil {
				fmt.Fprintln(os.Stderr, "the usage database cannot be opened:", err)
				os.Exit(1)
			}
			all := readers.All()
			if body.Readers != nil {
				all = slices.DeleteFunc(all, func(reader logs.Reader) bool {
					return !slices.Contains(*body.Readers, reader.AgentID())
				})
			}
			usage = service.Start("usage", body.File, all, out)
		case request.Service == "usage" && usage != nil:
			usage.Handle(request)
		default:
			fmt.Fprintf(os.Stderr, "no service takes %q for %q\n", request.Op, request.Service)
		}
	})
	if usage != nil {
		if closing := usage.Close(); closing != nil {
			fmt.Fprintln(os.Stderr, "the usage database did not close cleanly:", closing)
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// limitUse keeps the program out of the way of the agents and the interface: it works on two cores
// at most, on one where there are few, and gives memory back early.
func limitUse() {
	cores := 2
	if runtime.NumCPU() <= 4 {
		cores = 1
	}
	runtime.GOMAXPROCS(cores)
	debug.SetGCPercent(50)
	debug.SetMemoryLimit(memoryLimit)
	lowerPriority()
}

// followZone reads times without a zone in the one the host gives as TZ, a name or an offset such as
// +08:00. Go would look for a name only among the system's own zones, and on Windows not at all.
func followZone() {
	name := os.Getenv("TZ")
	if at, err := time.Parse("-07:00", name); err == nil {
		_, offset := at.Zone()
		time.Local = time.FixedZone(name, offset)
	} else if zone, err := time.LoadLocation(name); err == nil && name != "" {
		time.Local = zone
	}
}

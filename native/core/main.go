// Command kettu-core does the parts of Kettu's background work that need no JavaScript. The app
// starts it, talks to it over the standard streams and ends it by closing them.
package main

import (
	"fmt"
	"os"
	"runtime"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"time"
	_ "time/tzdata" // Some systems, such as small containers, have no time zones of their own.

	"github.com/kettuai/kettu/native/core/internal/files"
	"github.com/kettuai/kettu/native/core/internal/pipe"
	"github.com/kettuai/kettu/native/core/internal/search"
	"github.com/kettuai/kettu/native/core/internal/store/serve"
	terminals "github.com/kettuai/kettu/native/core/internal/terminal/serve"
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
	// cores is how many the program works on at once at most.
	cores = 2
)

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "--version":
			fmt.Println(version)
			return
		case "terminal":
			runTerminals()
			return
		}
	}
	limitUse()
	followZone()
	out := pipe.NewWriter(pipe.Stdout)
	out.Send(map[string]any{"service": "core", "type": "hello", "protocol": protocol, "version": version})
	services := map[string]part{}
	var ending sync.WaitGroup
	err := pipe.Serve(pipe.Stdin(), func(request *pipe.Request) {
		running := services[request.Service]
		switch {
		case request.Op == "open" && running == nil:
			if started := start(request, out); started != nil {
				services[request.Service] = started
			}
		case request.Op == "end" && running != nil: // A service may take a "close" of its own.
			delete(services, request.Service)
			ending.Go(func() { // The others go on meanwhile.
				end(request.Service, running)
				out.Send(map[string]any{"service": request.Service, "type": "ended"})
			})
		case request.Op != "open" && request.Op != "end" && running != nil:
			running.Handle(request)
		default:
			fmt.Fprintf(os.Stderr, "no service takes %q for %q\n", request.Op, request.Service)
		}
	})
	for name, running := range services {
		end(name, running)
	}
	ending.Wait()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// runTerminals runs the shells of Kettu's terminals instead, in a process of its own: what goes wrong
// elsewhere must not end them, and they must not wait for it. They take turns on one core, as a
// second one is woken for every key and does nothing for it.
func runTerminals() {
	runtime.GOMAXPROCS(1)
	if err := terminals.Run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// part is one of the program's services, which the app opens, asks and closes on its own.
type part interface {
	Handle(request *pipe.Request)
	Close() error
}

// start opens a service; the app was made for another program when there is none of its name.
func start(request *pipe.Request, out *pipe.Writer) part {
	kind, _, _ := strings.Cut(request.Service, ":") // The app may open one again while it still ends.
	switch kind {
	case "usage":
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
		return service.Start("usage", body.File, all, out)
	case "files":
		var limits files.Limits
		if err := request.Read(&limits); err != nil {
			fmt.Fprintln(os.Stderr, "the limits of file lists cannot be read:", err)
			os.Exit(1)
		}
		return files.Open(out, limits)
	case "threads":
		options := serve.Options{Name: request.Service}
		if err := request.Read(&options); err != nil {
			fmt.Fprintln(os.Stderr, "the thread database cannot be opened:", err)
			os.Exit(1)
		}
		return serve.Open(out, options)
	case "search":
		var options search.Options
		if err := request.Read(&options); err != nil {
			fmt.Fprintln(os.Stderr, "the search index cannot be opened:", err)
			os.Exit(1)
		}
		return search.Open(out, options)
	}
	fmt.Fprintf(os.Stderr, "there is no service %q\n", request.Service)
	return nil
}

func end(name string, running part) {
	if err := running.Close(); err != nil {
		fmt.Fprintf(os.Stderr, "the %s service did not end cleanly: %v\n", name, err)
	}
}

// limitUse keeps the program out of the way of the agents and the interface: it works on two cores
// at most, on one where there are few, and gives memory back early.
func limitUse() {
	most := cores
	if runtime.NumCPU() <= 4 {
		most = 1
	}
	runtime.GOMAXPROCS(most)
	debug.SetGCPercent(100)
	debug.SetMemoryLimit(memoryLimit)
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

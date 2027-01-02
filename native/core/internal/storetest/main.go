// Command storetest keeps thread databases for the app's own tests of its database class, which set
// the time with every request: `pnpm test:core` puts it in place of that class. It is not part of the
// app.
package main

import (
	"fmt"
	"os"
	"sync/atomic"

	"github.com/kettuai/kettu/native/core/internal/pipe"
	"github.com/kettuai/kettu/native/core/internal/store/serve"
)

func main() {
	out := pipe.NewWriter(pipe.Stdout)
	services := map[string]*serve.Service{}
	var now atomic.Int64
	err := pipe.Serve(os.Stdin, func(request *pipe.Request) {
		var at struct {
			Now int64 `json:"now"`
		}
		if err := request.Read(&at); err != nil {
			panic(err)
		}
		now.Store(at.Now)
		running := services[request.Service]
		switch request.Op {
		case "open":
			options := serve.Options{Name: request.Service}
			if err := request.Read(&options); err != nil {
				panic(err)
			}
			options.Now = now.Load
			services[request.Service] = serve.Open(out, options)
		case "end":
			delete(services, request.Service)
			if err := running.Close(); err != nil {
				fmt.Fprintln(os.Stderr, err)
			}
			out.Send(map[string]any{"service": request.Service, "type": "ended"})
		default:
			running.Handle(request)
		}
	})
	if err != nil {
		panic(err)
	}
}

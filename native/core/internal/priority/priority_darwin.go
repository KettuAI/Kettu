// Package priority lets work that nobody waits for give way to everything else.
package priority

import (
	"sync"

	"github.com/ebitengine/purego"
)

const utility = 0x11

var setClass = sync.OnceValue(func() (set func(class uint32, relative int32) int32) {
	system, err := purego.Dlopen("/usr/lib/libSystem.B.dylib", purego.RTLD_NOW|purego.RTLD_GLOBAL)
	if err != nil {
		return nil
	}
	purego.RegisterLibFunc(&set, system, "pthread_set_qos_class_self_np")
	return set
})

// Lower does so for the calling thread, which its goroutine must be locked to. Where it fails, the
// work is done as well.
func Lower() {
	if set := setClass(); set != nil {
		set(utility, 0)
	}
}

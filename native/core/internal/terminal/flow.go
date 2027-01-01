package terminal

// How far a port may fall behind and how output is joined, as the app's terminals expect it; the
// counts are in its characters.
const (
	highWatermark = 100_000
	lowWatermark  = 5_000
	replayBytes   = 1 << 20
)

// flow counts what each port was sent and has not acknowledged. The shell's output pauses while any
// window's port is more than the high watermark behind and goes on once all are under the low one, so
// it never outruns what the slowest screen draws. A port that goes away holds nothing back.
type flow struct {
	unacked map[int]int
	paused  bool
}

func (f *flow) behind() int {
	most := 0
	for _, chars := range f.unacked {
		most = max(most, chars)
	}
	return most
}

// sent says whether output pauses now.
func (f *flow) sent(ports []int, chars int) bool {
	if len(ports) == 0 {
		return false
	}
	if f.unacked == nil {
		f.unacked = map[int]int{}
	}
	for _, port := range ports {
		f.unacked[port] += chars
	}
	if f.paused || f.behind() <= highWatermark {
		return false
	}
	f.paused = true
	return true
}

// ack says whether output goes on now.
func (f *flow) ack(port, chars int) bool {
	current, known := f.unacked[port]
	if !known {
		return false
	}
	f.unacked[port] = max(0, current-chars)
	return f.resumes()
}

func (f *flow) remove(port int) bool {
	if _, known := f.unacked[port]; !known {
		return false
	}
	delete(f.unacked, port)
	return f.resumes()
}

func (f *flow) resumes() bool {
	if !f.paused || f.behind() >= lowWatermark {
		return false
	}
	f.paused = false
	return true
}

// deviceFlow counts the same for paired devices, which never pause the output: a slow phone slows
// only itself. Once more than the high watermark behind it gets no more output, and once back under
// the low one it gets the terminal's replay instead of what it missed.
type deviceFlow struct{ ports map[int]*device }

type device struct {
	unacked int
	behind  bool
}

// sent is the ports among `ports` that get the next output; one this puts behind still does.
func (f *deviceFlow) sent(ports []int, chars int) []int {
	var receiving []int
	for _, port := range ports {
		state := f.ports[port]
		if state == nil {
			if f.ports == nil {
				f.ports = map[int]*device{}
			}
			state = &device{}
			f.ports[port] = state
		}
		if state.behind {
			continue
		}
		state.unacked += chars
		state.behind = state.unacked > highWatermark
		receiving = append(receiving, port)
	}
	return receiving
}

// ack says whether the port caught up with this.
func (f *deviceFlow) ack(port, chars int) bool {
	state := f.ports[port]
	if state == nil {
		return false
	}
	state.unacked = max(0, state.unacked-chars)
	if !state.behind || state.unacked >= lowWatermark {
		return false
	}
	state.behind = false
	return true
}

// reset has the port start over, as after an attach's replay.
func (f *deviceFlow) reset(port int) {
	if f.ports == nil {
		f.ports = map[int]*device{}
	}
	f.ports[port] = &device{}
}

func (f *deviceFlow) remove(port int) { delete(f.ports, port) }

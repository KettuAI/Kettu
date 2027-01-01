package serve

import (
	"encoding/binary"
	"encoding/json/v2"
	"fmt"
	"io"
	"os"
	"sync"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/terminal"
)

// What the desktop app gets is frames: the length of the rest in four bytes, its kind in one, and
// the content. Numbers are little-endian. The output of terminals is no JSON, so that the app's main
// process, which only passes it on, has nothing to parse.
const (
	// frameControl is a message for the app itself, as JSON.
	frameControl = iota
	// frameMessage is the ports, and a message for each of them as JSON.
	frameMessage
	// frameOutput is the flags, the ports, the terminal's name after its length in one byte, and its
	// output as text.
	frameOutput
	// frameClose is the ports to close.
	frameClose
)

const (
	// flagPlain: the text is ASCII.
	flagPlain = 1 << iota
	// flagReplay: the text is the whole screen, started over.
	flagReplay
)

// mostFrame is the largest buffer that is used again.
const mostFrame = 256 << 10

// desktop passes everything through the app's main process, which holds the windows' own ports.
type desktop struct {
	mu    sync.Mutex
	out   io.Writer
	frame []byte
}

func (d *desktop) write(kind byte, fill func(frame []byte) []byte) {
	d.mu.Lock()
	defer d.mu.Unlock()
	frame := fill(append(d.frame[:0], 0, 0, 0, 0, kind))
	binary.LittleEndian.PutUint32(frame, uint32(len(frame)-4))
	d.out.Write(frame) // The app is gone when that fails, and the end of its messages ends us.
	if d.frame = frame; cap(frame) > mostFrame {
		d.frame = nil
	}
}

func withPorts(frame []byte, ports []int) []byte {
	frame = binary.LittleEndian.AppendUint16(frame, uint16(len(ports)))
	for _, port := range ports {
		frame = binary.LittleEndian.AppendUint32(frame, uint32(port))
	}
	return frame
}

func (d *desktop) Control(message any) {
	if text, ok := encode(message); ok {
		d.write(frameControl, func(frame []byte) []byte { return append(frame, text...) })
	}
}

func (d *desktop) Send(ports []int, message any) {
	if text, ok := encode(message); ok && len(ports) > 0 {
		d.write(frameMessage, func(frame []byte) []byte { return append(withPorts(frame, ports), text...) })
	}
}

func (d *desktop) Output(ports []int, id string, text []byte) { d.text(0, ports, id, text) }

func (d *desktop) Replay(port int, id string, text []byte) { d.text(flagReplay, []int{port}, id, text) }

func (d *desktop) text(flags byte, ports []int, id string, text []byte) {
	if isASCII(text) {
		flags |= flagPlain
	}
	d.write(frameOutput, func(frame []byte) []byte {
		frame = withPorts(append(frame, flags), ports)
		frame = append(append(frame, byte(len(id))), id...)
		return append(frame, text...)
	})
}

func (d *desktop) Close(port int) {
	d.write(frameClose, func(frame []byte) []byte { return withPorts(frame, []int{port}) })
}

// take serves the ports: the app says when one opens, what comes through it, and when it is closed.
func (d *desktop) take(host *terminal.Host, kind string, message js.Value) (bool, error) {
	if kind != "terminal-host:connect" && kind != "port" && kind != "port-closed" {
		return false, nil
	}
	var m struct {
		Port    int      `json:"port"`
		Device  js.Value `json:"device"`
		Message js.Value `json:"message"`
	}
	if err := json.Unmarshal(message, &m, js.Lenient); err != nil {
		return false, fmt.Errorf("a message of a port cannot be read: %w", err)
	}
	switch kind {
	case "port":
		host.Receive(m.Port, m.Message)
	case "port-closed":
		host.Disconnect(m.Port)
	default:
		device, known := "", true
		if m.Device != nil {
			device, known = deviceOf(m.Device)
		}
		if !known || !host.Connect(m.Port, device) {
			d.Close(m.Port)
		}
	}
	return true, nil
}

func encode(message any) ([]byte, bool) {
	text, err := json.Marshal(message, js.Lenient)
	if err != nil {
		fmt.Fprintln(os.Stderr, "a message has no JSON form:", err)
	}
	return text, err == nil
}

func isASCII(text []byte) bool {
	for len(text) >= 8 {
		if binary.NativeEndian.Uint64(text)&0x8080808080808080 != 0 {
			return false
		}
		text = text[8:]
	}
	for _, c := range text {
		if c >= 0x80 {
			return false
		}
	}
	return true
}

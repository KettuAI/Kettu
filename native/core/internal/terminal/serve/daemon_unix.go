//go:build !windows

package serve

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sync"

	"golang.org/x/sys/unix"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/terminal"
	"github.com/kettuai/kettu/native/core/internal/terminal/queue"
)

const (
	// mostMessage is beyond any message of a client, so a longer length means it is none.
	mostMessage = 256 << 20
	// mostWaiting is how much of what the system still holds back for the app lets us go on.
	mostWaiting = 1 << 20
)

// widen lets a pipe take more before it makes us wait, for when the app's only thread is busy.
func widen(file *os.File) {
	unix.SetsockoptInt(int(file.Fd()), unix.SOL_SOCKET, unix.SO_SNDBUF, mostWaiting)
}

// readable opens a stream it reads from without holding a thread, which the runtime would keep an eye
// on all the time.
func readable(number int, name string) *os.File {
	unix.SetNonblock(number, true)
	return os.NewFile(uintptr(number), name)
}

func stdin() *os.File { return readable(0, "stdin") }

// daemon talks to Kettu's daemon over the channel Node gives a process it forks, one JSON object per
// line. Each client comes by itself, with a connection to a socket only this user can open: its
// messages are four bytes of length, most significant first, and that much JSON.
type daemon struct {
	mu      sync.Mutex
	channel io.Writer
	clients map[int]*queue.Writer
	last    int
}

func serveDaemon(number int) error {
	channel := readable(number, "channel")
	widen(channel)
	return run(channel, &daemon{channel: channel, clients: map[int]*queue.Writer{}})
}

func (d *daemon) Control(message any) {
	if text, ok := encode(message); ok {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.channel.Write(append(text, '\n'))
	}
}

func (d *daemon) Send(ports []int, message any) {
	if text, ok := encode(message); ok {
		d.send(ports, text)
	}
}

func (d *daemon) send(ports []int, text []byte) {
	length := binary.BigEndian.AppendUint32(nil, uint32(len(text)))
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, port := range ports {
		if client := d.clients[port]; client != nil {
			client.Write(length, text)
		}
	}
}

func (d *daemon) Output(ports []int, id string, text []byte) {
	d.text("terminal.data", "data", ports, id, text)
}

func (d *daemon) Replay(port int, id string, text []byte) {
	d.text("terminal.replay", "replay", []int{port}, id, text)
}

func (d *daemon) text(kind, field string, ports []int, id string, text []byte) {
	message := make([]byte, 0, len(text)+len(text)/8+96)
	message = append(message, `{"type":"event","event":{"type":"`...)
	message = append(append(message, kind...), `","id":`...)
	message, _ = jsontext.AppendQuote(message, id)
	message = append(append(append(message, `,"`...), field...), `":`...)
	message, _ = jsontext.AppendQuote(message, text)
	d.send(ports, append(message, "}}"...))
}

func (d *daemon) Close(port int) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if client := d.clients[port]; client != nil {
		delete(d.clients, port)
		client.Close()
	}
}

// take opens the socket before the terminals are told to begin, so that a client can come as soon as
// they are ready.
func (d *daemon) take(host *terminal.Host, kind string, message js.Value) (bool, error) {
	if kind != "terminal-host:init" {
		return false, nil
	}
	var m struct {
		SocketPath string `json:"socketPath"`
	}
	if err := json.Unmarshal(message, &m, js.Lenient); err != nil || m.SocketPath == "" {
		return false, errors.New("the daemon names no socket")
	}
	listener, err := net.Listen("unix", m.SocketPath)
	if err != nil {
		return false, fmt.Errorf("no client can connect: %w", err)
	}
	go func() {
		for {
			client, err := listener.Accept()
			if err != nil {
				fmt.Fprintln(os.Stderr, "no client can connect any more:", err)
				return
			}
			go d.serve(host, client)
		}
	}()
	return false, nil
}

// serve takes a client's messages. A paired device's connection begins with a message that names it;
// any other first message is a window's first request.
func (d *daemon) serve(host *terminal.Host, client net.Conn) {
	d.mu.Lock()
	d.last++
	port := d.last
	d.clients[port] = queue.New(client, func() { client.Close() })
	d.mu.Unlock()
	defer d.Close(port)
	in := bufio.NewReaderSize(client, 16<<10)
	first, err := read(in)
	if err != nil {
		return
	}
	device := ""
	connects := false
	if kind, _ := first.Object()["type"].String(); kind == "terminal-host:connect" {
		connects = true
		var known bool
		if device, known = deviceOf(first.Object()["device"]); !known {
			return
		}
	}
	if !host.Connect(port, device) {
		return
	}
	defer host.Disconnect(port)
	if !connects {
		host.Receive(port, first)
	}
	for {
		message, err := read(in)
		if err != nil {
			return
		}
		host.Receive(port, message)
	}
}

// read is the next message. Lengths with the top bit set belong to messages with binary parts, which
// no client of the terminals sends.
func read(in io.Reader) (js.Value, error) {
	var length uint32
	if err := binary.Read(in, binary.BigEndian, &length); err != nil {
		return nil, err
	}
	if length > mostMessage {
		return nil, errors.New("this is no message")
	}
	var text bytes.Buffer // It grows with what arrives, not with what was announced.
	if _, err := io.CopyN(&text, in, int64(length)); err != nil {
		return nil, err
	}
	return js.Parse(text.Bytes())
}

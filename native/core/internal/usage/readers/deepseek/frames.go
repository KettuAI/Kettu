package deepseek

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"io"
	"os"
	"slices"

	"github.com/klauspost/compress/zstd"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

const (
	frameMagic = 0xfd2fb528
	// A skippable frame starts with one of 16 numbers.
	skippableMagic = 0x184d2a50
	// maxFrame is how far one frame may inflate; a log with a larger one is left unread.
	maxFrame = 1 << 29
)

// readFrames reads the frames a compressed log gained since its cursor, which ends with one. Its
// tail is not checked: a log written anew has no frame where the last one ended.
func (r *reader) readFrames(scan *logs.Scan, item logs.Pending) ([]logs.Row, *logs.Cursor, error) {
	file, err := os.Open(item.File)
	if err != nil {
		return nil, nil, err
	}
	defer file.Close()
	size := item.Stamp.Size
	session, start := newState(item.File), int64(0)
	if known := restore(item.Cursor); known != nil && item.Cursor.Offset > 0 && item.Cursor.Offset <= size {
		session, start = known, item.Cursor.Offset
	}
	log := newFrames(file, start, size)
	if start > 0 {
		goesOn, err := log.goesOn()
		if err != nil {
			return nil, nil, err
		}
		if !goesOn {
			session, start = newState(item.File), 0
			log = newFrames(file, start, size)
		}
	}
	inflate, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1),
		zstd.WithDecoderMaxWindow(1<<27), zstd.WithDecoderMaxMemory(maxFrame))
	if err != nil {
		return nil, nil, err
	}
	defer inflate.Close()

	var rows []logs.Row
	var text []byte
	offset := start
	for {
		if err := scan.Err(); err != nil {
			return nil, nil, err
		}
		frame, err := log.next()
		if err != nil {
			return nil, nil, err
		}
		if frame == nil {
			break
		}
		if text, err = inflate.DecodeAll(frame, text[:0]); err != nil {
			return nil, nil, err
		}
		for line := range bytes.SplitSeq(text, []byte{'\n'}) {
			if !counts(line) {
				continue
			}
			if row := r.parse([]byte(js.Trim(string(line))), session, item.Stamp.MtimeNs/1e6); row != nil {
				rows = append(rows, *row)
			}
		}
		offset = log.at
	}
	return rows, &logs.Cursor{
		ID: item.File, AgentID: r.agentID, Size: size, MtimeNs: item.Stamp.MtimeNs,
		Offset: offset, State: new(js.Stringify(session)),
	}, nil
}

func counts(line []byte) bool {
	return slices.ContainsFunc(needles, func(needle []byte) bool { return bytes.Contains(line, needle) })
}

// frames splits a log into its zstd frames (RFC 8878) without inflating them, so that the last one,
// which the harness may still be writing, can be told from a damaged one.
type frames struct {
	in    *bufio.Reader
	at    int64  // The offset of what is read next.
	frame []byte // The one read last.
}

func newFrames(file *os.File, start, size int64) *frames {
	return &frames{in: bufio.NewReaderSize(io.NewSectionReader(file, start, size-start), 64<<10), at: start}
}

func isSkippable(magic uint32) bool { return magic&^0xf == skippableMagic }

// goesOn tells whether the log ends here or a frame follows.
func (f *frames) goesOn() (bool, error) {
	head, err := f.in.Peek(4)
	if err != nil && err != io.EOF {
		return false, err
	}
	if len(head) < 4 {
		return len(head) == 0, nil
	}
	magic := binary.LittleEndian.Uint32(head)
	return magic == frameMagic || isSkippable(magic), nil
}

// next is the next frame, which is there until the one after it is read; nil at the end of the
// log, at a frame that is not whole yet and at anything that is no frame.
func (f *frames) next() ([]byte, error) {
	for {
		f.frame = f.frame[:0]
		isFrame, err := f.read()
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			return nil, nil
		}
		if err != nil || !isFrame {
			return nil, err
		}
		if !isSkippable(binary.LittleEndian.Uint32(f.frame)) {
			return f.frame, nil
		}
	}
}

// read takes one frame, but for what a skippable one holds; false for anything else.
func (f *frames) read() (bool, error) {
	head, err := f.take(4)
	if err != nil {
		return false, err
	}
	magic := binary.LittleEndian.Uint32(head)
	if isSkippable(magic) {
		length, err := f.take(4)
		if err != nil {
			return false, err
		}
		n, err := io.CopyN(io.Discard, f.in, int64(binary.LittleEndian.Uint32(length)))
		f.at += n
		return true, err
	}
	if magic != frameMagic {
		return false, nil
	}
	if head, err = f.take(1); err != nil {
		return false, err
	}
	descriptor := head[0]
	if descriptor&0x18 != 0 { // Reserved bits.
		return false, nil
	}
	oneSegment, hasChecksum := descriptor&0x20 != 0, descriptor&0x04 != 0
	header := []int{0, 1, 2, 4}[descriptor&3] // The dictionary's id.
	if !oneSegment {
		header++ // The window's size.
	}
	if size := descriptor >> 6; size > 0 { // The content's.
		header += 1 << size
	} else if oneSegment {
		header++
	}
	if _, err := f.take(header); err != nil {
		return false, err
	}
	for last := false; !last; {
		block, err := f.take(3)
		if err != nil {
			return false, err
		}
		bits := int(block[0]) | int(block[1])<<8 | int(block[2])<<16
		last = bits&1 != 0
		size := bits >> 3
		switch bits >> 1 & 3 {
		case 1: // One byte, repeated.
			size = 1
		case 3: // Reserved.
			return false, nil
		}
		if _, err := f.take(size); err != nil {
			return false, err
		}
	}
	if hasChecksum {
		_, err = f.take(4)
	}
	return true, err
}

// take reads n bytes more of the frame.
func (f *frames) take(n int) ([]byte, error) {
	from := len(f.frame)
	f.frame = slices.Grow(f.frame, n)[:from+n]
	read, err := io.ReadFull(f.in, f.frame[from:])
	f.at += int64(read)
	return f.frame[from:], err
}

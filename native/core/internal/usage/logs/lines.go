package logs

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"

	"github.com/klauspost/compress/zstd"
)

const (
	// tailBytes before a cursor's offset must still match for the file to count as appended.
	tailBytes = 4096
	// MaxInflated is how far a compressed log may inflate; a larger one is left unread.
	MaxInflated = 1 << 30
	// MaxLine is the longest line that is read; a longer one is skipped up to its end.
	MaxLine   = 16 << 20
	firstRead = 256 << 10
)

// ErrTooLarge is a compressed log that goes on past its limit; reading it again ends the same way
// until it changes.
var ErrTooLarge = fmt.Errorf("it inflates to more than %d bytes", MaxInflated)

// Log is a log's bytes, read in place or inflated as they are read.
type Log struct {
	Path    string
	Size    int64
	MtimeNs int64
	// CutAtLimit ends a compressed log at the limit, with Cut set, instead of failing there.
	CutAtLimit bool
	// Cut tells that a compressed log was read only up to its limit, with more after it.
	Cut bool

	compressed bool
	limit      int64
	// length of the content; -1 for a compressed log until it has been read to its end.
	length int64
	// The hash of what is before keptAt, so that a compressed log is not inflated again for it.
	kept   uint32
	keptAt int64
}

// Open opens a log for reading. A `.zst` file is inflated, and its size is the compressed one.
func Open(path string) (*Log, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	log := &Log{Path: path, Size: info.Size(), MtimeNs: info.ModTime().UnixNano(), limit: MaxInflated}
	log.length = log.Size
	if strings.HasSuffix(path, ".zst") {
		log.compressed, log.length = true, -1
	}
	return log, nil
}

// Changed is when the log was last written, in ms.
func (l *Log) Changed() int64 { return floorDiv(l.MtimeNs, 1_000_000) }

func floorDiv(a, b int64) int64 {
	q := a / b
	if a%b < 0 {
		q--
	}
	return q
}

func (l *Log) reader(start int64) (io.Reader, func(), error) {
	file, err := os.Open(l.Path)
	if err != nil {
		return nil, nil, err
	}
	if !l.compressed {
		// What is appended after the size was taken is left for the next scan.
		return io.NewSectionReader(file, start, max(0, l.length-start)), func() { file.Close() }, nil
	}
	if l.Size == 0 {
		// It is being written: even an empty log has a few bytes once it is compressed.
		file.Close()
		return nil, nil, io.ErrUnexpectedEOF
	}
	inflated, err := zstd.NewReader(file, zstd.WithDecoderConcurrency(1),
		zstd.WithDecoderLowmem(true), zstd.WithDecoderMaxWindow(1<<27))
	if err != nil {
		file.Close()
		return nil, nil, err
	}
	done := func() { inflated.Close(); file.Close() }
	if start > 0 {
		if _, err := io.CopyN(io.Discard, inflated, start); err != nil && err != io.EOF {
			done()
			return nil, nil, err
		}
	}
	return inflated, done, nil
}

func hashOf(content []byte) uint32 {
	sum := sha1.Sum(content)
	return binary.BigEndian.Uint32(sum[:4])
}

// Tail is 32 bits of a hash of the bytes before offset; nil at the start of the log.
func (l *Log) Tail(offset int64) (*uint32, error) {
	hash, _, err := l.tail(offset)
	return hash, err
}

func (l *Log) tail(offset int64) (hash *uint32, whole bool, err error) {
	if offset <= 0 {
		return nil, false, nil
	}
	if l.keptAt == offset {
		return new(l.kept), true, nil
	}
	start := max(0, offset-tailBytes)
	r, done, err := l.reader(start)
	if err != nil {
		return nil, false, err
	}
	defer done()
	content := make([]byte, offset-start)
	n, err := io.ReadFull(r, content)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return nil, false, err
	}
	return new(hashOf(content[:n])), n == len(content), nil
}

// Resume is where reading goes on: the cursor's offset while the bytes before it are unchanged,
// else 0, since a shorter file or a different tail means it was written anew.
func (l *Log) Resume(cursor *Cursor) (int64, error) {
	if cursor == nil || cursor.Offset <= 0 || cursor.Tail == nil {
		return 0, nil
	}
	if l.length >= 0 && cursor.Offset > l.length {
		return 0, nil
	}
	hash, whole, err := l.tail(cursor.Offset)
	if err != nil || !whole || *hash != *cursor.Tail {
		return 0, err
	}
	return cursor.Offset, nil
}

var buffers = sync.Pool{New: func() any { return new(make([]byte, firstRead)) }}

// Lines calls `line` with every complete line from start, without its line break, and the offset
// just past it. The bytes are only there during the call. With `contains`, only lines holding one
// of these are passed on. It returns the offset after the last complete line and what follows it,
// which the agent may still be writing.
func (l *Log) Lines(
	ctx context.Context, start int64, line func(text []byte, end int64), contains ...[]byte,
) (offset int64, rest []byte, err error) {
	r, done, err := l.reader(start)
	if err != nil {
		return 0, nil, err
	}
	defer done()
	shared := buffers.Get().(*[]byte)
	defer buffers.Put(shared)
	buffer := *shared // A longer one, for a rare long line, is not kept.
	wanted := func(text []byte) bool {
		for _, part := range contains {
			if bytes.Contains(text, part) {
				return true
			}
		}
		return len(contains) == 0
	}

	offset = start
	filled := 0   // Bytes of the buffer in use; the first belongs to `offset` unless skipping.
	searched := 0 // How far the unfinished line holds no line break.
	total := start
	skipping := false
	tail := make([]byte, 0, tailBytes) // The bytes before `offset`, as far as this read saw them.
	keepTail := func(read []byte) {
		if !l.compressed {
			return
		}
		if len(read) >= tailBytes {
			tail = append(tail[:0], read[len(read)-tailBytes:]...)
			return
		}
		if over := len(tail) + len(read) - tailBytes; over > 0 {
			tail = append(tail[:0], tail[over:]...)
		}
		tail = append(tail, read...)
	}
	for {
		if err := ctx.Err(); err != nil {
			return 0, nil, err
		}
		if filled == len(buffer) {
			if filled > MaxLine {
				keepTail(buffer[:filled])
				offset += int64(filled)
				filled, searched, skipping = 0, 0, true
			} else {
				longer := make([]byte, min(len(buffer)*2, MaxLine+1))
				copy(longer, buffer[:filled])
				buffer = longer
			}
		}
		n, err := r.Read(buffer[filled:])
		if l.compressed && total+int64(n) > l.limit {
			if !l.CutAtLimit {
				return 0, nil, ErrTooLarge
			}
			n = int(l.limit - total)
			l.Cut, err = true, io.EOF
		}
		total += int64(n)
		filled += n
		from := 0
		for {
			at := bytes.IndexByte(buffer[max(from, searched):filled], '\n')
			if at < 0 {
				break
			}
			at += max(from, searched)
			text := buffer[from:at]
			end := offset + int64(len(text)) + 1
			if skipping {
				skipping = false
			} else if len(text) > 0 && len(text) <= MaxLine && wanted(text) {
				line(bytes.TrimSuffix(text, []byte{'\r'}), end)
			}
			offset, from, searched = end, at+1, 0
		}
		if from > 0 {
			keepTail(buffer[:from])
			filled = copy(buffer, buffer[from:filled])
		}
		if skipping {
			keepTail(buffer[:filled])
			offset += int64(filled)
			filled = 0
		}
		searched = filled
		if err == io.EOF {
			if l.compressed {
				l.length = total
				if offset-start >= tailBytes || start == 0 {
					l.kept, l.keptAt = hashOf(tail), offset
				}
			}
			return offset, bytes.Clone(buffer[:filled]), nil
		}
		if err != nil {
			return 0, nil, err
		}
	}
}

// IsMissing tells whether an error says that a file or folder is not there.
func IsMissing(err error) bool {
	return errors.Is(err, os.ErrNotExist) || isNotFolder(err)
}

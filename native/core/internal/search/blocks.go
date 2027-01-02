package search

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"slices"

	"github.com/klauspost/compress/zstd"

	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

// A message is kept in a block with the ones beside it in its session: text that is alike packs
// well together, and a search reads a few hundred blocks instead of every message on its own.

// blockSize is how much text a block holds before the next one begins.
const blockSize = 64 << 10

var errDamaged = errors.New("a block of the search index is damaged")

// kept is a message in a block.
type kept struct {
	pos   int64
	flags byte
	id    []byte
	text  []byte // Folded.
}

const (
	isUser = 1 << iota
	isWritten
)

func appendKept(to []byte, m *kept) []byte {
	to = binary.AppendUvarint(to, uint64(m.pos))
	to = append(to, m.flags)
	to = binary.AppendUvarint(to, uint64(len(m.id)))
	to = append(to, m.id...)
	to = binary.AppendUvarint(to, uint64(len(m.text)))
	return append(to, m.text...)
}

// nextKept takes the first message off a block. It points into the block.
func nextKept(block []byte) (m kept, rest []byte, err error) {
	number := func() (n int) {
		value, size := binary.Uvarint(block)
		if size <= 0 || value > 1<<40 {
			err = errDamaged
			return 0
		}
		block = block[size:]
		return int(value)
	}
	some := func(n int) (piece []byte) {
		if err != nil || n > len(block) {
			err = errDamaged
			return nil
		}
		piece, block = block[:n], block[n:]
		return piece
	}
	m.pos = int64(number())
	if flags := some(1); err == nil {
		m.flags = flags[0]
	}
	m.id = some(number())
	m.text = some(number())
	return m, block, err
}

func splitBlock(block []byte) (list []kept, err error) {
	for len(block) > 0 {
		var m kept
		if m, block, err = nextKept(block); err != nil {
			return nil, err
		}
		list = append(list, m)
	}
	return list, nil
}

// store is one of the two tables with blocks. Each row's id is its session's number and the first
// position it holds; `last` is the last one.
type store struct {
	db     *sqlite.DB
	name   string
	pack   func(to, block []byte) []byte
	unpack func(to, stored []byte) ([]byte, error)
	// These are used again for the next block that is written.
	block, packed []byte
}

func plain(db *sqlite.DB, name string) *store {
	return &store{db: db, name: name,
		pack:   func(_, block []byte) []byte { return block },
		unpack: func(_, stored []byte) ([]byte, error) { return stored, nil }}
}

func compressed(db *sqlite.DB, name string) *store {
	encoder, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1), zstd.WithWindowSize(128<<10), zstd.WithLowerEncoderMem(true))
	if err != nil {
		panic(err) // Only for options that do not go together.
	}
	decoder, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1), zstd.WithDecoderLowmem(true))
	if err != nil {
		panic(err)
	}
	return &store{db: db, name: name,
		pack: func(to, block []byte) []byte { return encoder.EncodeAll(block, to[:0]) },
		unpack: func(to, stored []byte) ([]byte, error) {
			block, err := decoder.DecodeAll(stored, to[:0])
			if err != nil {
				return nil, errDamaged
			}
			return block, nil
		}}
}

func (s *store) table() string {
	return fmt.Sprintf("CREATE TABLE %s (id INTEGER PRIMARY KEY, last INTEGER NOT NULL, texts BLOB NOT NULL) STRICT;", s.name)
}

// first is the id a session's rows begin from.
func first(session int64) int64 { return session << 32 }

// write stores messages as one block or more.
func (s *store) write(session int64, list []kept) error {
	from, block := 0, s.block[:0]
	for i := range list {
		block = appendKept(block, &list[i])
		if len(block) < blockSize && i+1 < len(list) {
			continue
		}
		s.block, s.packed = block, s.pack(s.packed, block)
		if _, err := s.db.Exec("INSERT INTO "+s.name+" (id, last, texts) VALUES (?, ?, ?)",
			first(session)|list[from].pos, list[i].pos, s.packed); err != nil {
			return err
		}
		block, from = block[:0], i+1
	}
	return nil
}

func (s *store) drop(from, to int64) error {
	_, err := s.db.Exec("DELETE FROM "+s.name+" WHERE id >= ? AND id < ?", from, to)
	return err
}

// around finds the block that holds a position or that it belongs into, and where the one after it
// begins. There is none when the session has no block, or when the position comes after all of them
// and the last is full.
func (s *store) around(session, pos int64) (id, next int64, list []kept, err error) {
	at, end := first(session)|pos, first(session+1)
	id, next = -1, end
	var last int64
	var stored []byte
	take := func(row []any) error {
		id, last = sqlite.Int(row[0]), sqlite.Int(row[1])
		stored, _ = row[2].([]byte)
		return nil
	}
	if err = s.db.Each("SELECT id, last, texts FROM "+s.name+" WHERE id >= ? AND id <= ? ORDER BY id DESC LIMIT 1", take, first(session), at); err != nil {
		return
	}
	if id < 0 { // It comes before all of them.
		if err = s.db.Each("SELECT id, last, texts FROM "+s.name+" WHERE id > ? AND id < ? ORDER BY id LIMIT 1", take, at, end); err != nil || id < 0 {
			return
		}
	}
	if err = s.db.Each("SELECT id FROM "+s.name+" WHERE id > ? AND id < ? ORDER BY id LIMIT 1", func(row []any) error {
		next = sqlite.Int(row[0])
		return nil
	}, id, end); err != nil {
		return
	}
	var block []byte
	if block, err = s.unpack(nil, stored); err != nil {
		return
	}
	if next == end && pos > last && len(block) >= blockSize {
		return -1, next, nil, nil
	}
	list, err = splitBlock(block)
	return
}

// change puts messages at their positions, which ascend; one without text leaves its position
// empty.
func (s *store) change(session int64, messages []kept) error {
	last := int64(-1)
	if err := s.db.Each("SELECT last FROM "+s.name+" WHERE id >= ? AND id < ? ORDER BY id DESC LIMIT 1", func(row []any) error {
		last = sqlite.Int(row[0])
		return nil
	}, first(session), first(session+1)); err != nil {
		return err
	}
	messages = slices.DeleteFunc(messages, func(m kept) bool { return len(m.text) == 0 && m.pos > last })
	for len(messages) > 0 {
		id, next, list, err := s.around(session, messages[0].pos)
		if err != nil {
			return err
		}
		different := false
		for len(messages) > 0 && first(session)|messages[0].pos < next {
			m := messages[0]
			messages = messages[1:]
			i, there := slices.BinarySearchFunc(list, m.pos, func(k kept, pos int64) int { return int(k.pos - pos) })
			switch {
			case len(m.text) == 0:
				if there {
					list, different = slices.Delete(list, i, i+1), true
				}
			case !there:
				list, different = slices.Insert(list, i, m), true
			case list[i].flags != m.flags || !bytes.Equal(list[i].id, m.id) || !bytes.Equal(list[i].text, m.text):
				list[i], different = m, true
			}
		}
		if !different {
			continue
		}
		if id >= 0 {
			if err := s.drop(id, id+1); err != nil {
				return err
			}
		}
		if err := s.write(session, list); err != nil {
			return err
		}
	}
	return nil
}

// cut drops what a session has from a position on.
func (s *store) cut(session, pos int64) error {
	if pos > 0 {
		id, _, list, err := s.around(session, pos)
		if err != nil {
			return err
		}
		keep := slices.IndexFunc(list, func(k kept) bool { return k.pos >= pos })
		if id >= 0 && id < first(session)|pos && keep > 0 {
			if err := s.drop(id, id+1); err != nil {
				return err
			}
			if err := s.write(session, list[:keep]); err != nil {
				return err
			}
		}
	}
	return s.drop(first(session)|pos, first(session+1))
}

// each reads the blocks of a range of ids, the newest first where that is asked for. A block is
// valid until the next one is read.
func (s *store) each(from, to int64, newest bool, use func(id int64, block []byte) error) error {
	order := ""
	if newest {
		order = " DESC"
	}
	var buffer []byte
	return s.db.Each("SELECT id, texts FROM "+s.name+" WHERE id >= ? AND id < ? ORDER BY id"+order, func(row []any) error {
		stored, _ := row[1].([]byte)
		block, err := s.unpack(buffer, stored)
		if err != nil {
			return err
		}
		if err := use(sqlite.Int(row[0]), block); err != nil {
			return err
		}
		buffer = block
		return nil
	}, from, to)
}

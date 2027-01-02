package store

import (
	"bytes"
	"encoding/base64"
	"encoding/json/v2"
	"io"
	"slices"

	"github.com/klauspost/compress/gzip"
	"github.com/klauspost/compress/zstd"

	"github.com/kettuai/kettu/native/core/internal/js"
)

const (
	// packFrom is how long an entry is at least before it is compressed: one page of SQLite's.
	packFrom = 4 << 10
	// packedShare is how much of its length may be left for the compressed form to be kept.
	packedShare = 0.85
	// mostKept is the largest buffer that is used again.
	mostKept = 1 << 20
)

// gzipped is what an entry begins with that is stored as gzip in base64, as earlier versions did.
const gzipped = "KTGZ:"

// codec packs entries and unpacks them.
type codec struct {
	pack   *zstd.Encoder
	unpack *zstd.Decoder
	gzip   gzip.Reader
	// gzips packs entries as gzip; it is made for the first one, since it takes almost 1 MB.
	gzips *gzip.Writer
	// buffer holds the last text packed as gzip, without base64.
	buffer []byte
}

func newCodec() *codec {
	// Neither fails without options that exclude each other. Text that repeats nothing, such as
	// base64, gets smaller only by its letters.
	pack, _ := zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault), zstd.WithAllLitEntropyCompression(true), zstd.WithEncoderConcurrency(1), zstd.WithLowerEncoderMem(true))
	unpack, _ := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1), zstd.WithDecoderLowmem(true))
	return &codec{pack: pack, unpack: unpack}
}

func (c *codec) shrink() { c.buffer, c.gzips = nil, nil }

// keep holds on to a buffer for the next entry, unless it is large.
func (c *codec) keep(buffer []byte) {
	if c.buffer = buffer[:0]; cap(buffer) > mostKept {
		c.buffer = nil
	}
}

// unpacked is an entry's JSON from its two columns; ok is false for one that is damaged.
func (c *codec) unpacked(text, compressed any) (raw []byte, ok bool) {
	if compressed != nil {
		data, _ := compressed.([]byte)
		if len(data) == 0 {
			return nil, false
		}
		raw, err := c.unpack.DecodeAll(data, nil)
		return raw, err == nil
	}
	switch stored := text.(type) {
	case []byte:
		raw = stored
	case string:
		raw = []byte(stored)
	default:
		return nil, false
	}
	packed, is := bytes.CutPrefix(raw, []byte(gzipped))
	if !is {
		return raw, true
	}
	return c.gunzip(packed)
}

func (c *codec) gunzip(text []byte) ([]byte, bool) {
	packed, err := base64.StdEncoding.AppendDecode(c.buffer[:0], text)
	defer c.keep(packed)
	if err != nil || c.gzip.Reset(bytes.NewReader(packed)) != nil {
		return nil, false
	}
	raw, err := io.ReadAll(&c.gzip)
	return raw, err == nil
}

// columns are what a row of `entries` holds of an entry: its JSON, or nothing and its JSON packed.
type columns struct {
	text   string
	packed any // []byte, or nil
}

func (c *codec) columns(e *entry, legacy bool) columns {
	if legacy {
		return columns{text: c.legacy(e)}
	}
	if len(e.raw) >= packFrom && e.packs() {
		packed := c.pack.EncodeAll(e.raw, nil)
		if float64(len(packed)) <= float64(len(e.raw))*packedShare {
			return columns{packed: packed}
		}
	}
	return columns{text: string(e.raw)}
}

// legacy is an entry as versions before 0.1.112 wrote it, which tables without a column for the
// packed form still hold.
func (c *codec) legacy(e *entry) string {
	units := unitsOf(e.raw)
	if units >= packFrom && e.packs() && !e.namesMedia() {
		packed := c.gzipped(e.raw)
		if float64(len(gzipped)+base64.StdEncoding.EncodedLen(len(packed))) < float64(units)*packedShare {
			return gzipped + base64.StdEncoding.EncodeToString(packed)
		}
	}
	return string(e.raw)
}

// gzipped is valid until the next entry is packed or unpacked.
func (c *codec) gzipped(raw []byte) []byte {
	packed := bytes.NewBuffer(c.buffer[:0])
	if c.gzips == nil {
		c.gzips, _ = gzip.NewWriterLevel(packed, 3) // It fails for an unknown level only.
	} else {
		c.gzips.Reset(packed)
	}
	c.gzips.Write(raw)
	c.gzips.Close()
	c.keep(packed.Bytes())
	return packed.Bytes()
}

// unitsOf is how long a text is in JavaScript, where a character past U+FFFF counts twice.
func unitsOf[Text ~[]byte | ~string](text Text) int {
	n := 0
	for i := range len(text) {
		if text[i]&0xc0 != 0x80 { // The bytes after a character's first one.
			n++
		}
		if text[i] >= 0xf0 {
			n++
		}
	}
	return n
}

// entry is one entry of a conversation: its JSON and what the store has to know of it.
type entry struct {
	raw     js.Value
	members []js.Member
	// refers is set when it may hold bytes, or name those the store keeps.
	refers   bool
	id, kind string
}

// readEntry reads what the store has to know; ok is false for what is no entry at all.
func readEntry(raw js.Value) (e *entry, ok bool) {
	e = &entry{raw: raw}
	e.members, e.refers, ok = raw.Noting("blob", "data")
	e.id, _ = e.member("id").String()
	e.kind, _ = e.member("kind").String()
	return e, ok && e.kind != ""
}

func (e *entry) member(name string) js.Value {
	for _, member := range e.members {
		if member.Name == name {
			return member.Value
		}
	}
	return nil
}

// with is the entry with a member of another value.
func (e *entry) with(name string, value js.Value) *entry {
	changed := *e
	changed.members = withOne(slices.Clone(e.members), name, value)
	changed.raw = written(changed.members)
	return &changed
}

// packs tells whether the entry is one that stays as it is from now on, or nearly so.
func (e *entry) packs() bool {
	switch e.kind {
	case "tool":
		return true
	case "agent", "thought":
		streaming := e.member("streaming")
		return streaming.IsBool() && !streaming.IsTrue()
	}
	return false
}

// named gives the entry an id.
func (e *entry) named(id string) *entry {
	named := e.with("id", quoted(id))
	named.id = id
	return named
}

// turn is the position of the entry that opened this one's turn, when it is stored at `pos` after
// `previous`, the kind and turn of the entry before, if there is one.
func (e *entry) turn(pos int64, previous *before) int64 {
	switch {
	case previous == nil,
		e.kind == "user" && !e.member("steered").IsTrue(),
		e.kind != "user" && previous.kind == "turn_end":
		return pos
	}
	return previous.turn
}

type before struct {
	kind string
	turn int64
}

// quoted is a text as JSON.
func quoted(text string) js.Value { return jsonOf(text) }

// jsonOf is a value of plain fields as JSON, which it always has.
func jsonOf(value any) js.Value {
	raw, _ := json.Marshal(value, js.Lenient)
	return raw
}

// withMember sets a member of an object where it is, or as the last one.
func withMember(object js.Value, name string, value js.Value) js.Value {
	return written(withOne(object.Members(), name, value))
}

func withOne(members []js.Member, name string, value js.Value) []js.Member {
	for i := range members {
		if members[i].Name == name {
			members[i].Value = value
			return members
		}
	}
	return append(members, js.Member{Name: name, Value: value})
}

// without leaves a member out.
func without(members []js.Member, name string) []js.Member {
	kept := members[:0:0]
	for _, member := range members {
		if member.Name != name {
			kept = append(kept, member)
		}
	}
	return kept
}

func written(members []js.Member) js.Value {
	size := 2
	for _, member := range members {
		size += len(member.Name) + len(member.Value) + 4
	}
	out := append(make(js.Value, 0, size), '{')
	for i, member := range members {
		if i > 0 {
			out = append(out, ',')
		}
		out = append(out, quoted(member.Name)...)
		out = append(out, ':')
		out = append(out, bytes.TrimSpace(member.Value)...)
	}
	return append(out, '}')
}

func list(items []js.Value) js.Value {
	out := js.Value{'['}
	for i, item := range items {
		if i > 0 {
			out = append(out, ',')
		}
		out = append(out, bytes.TrimSpace(item)...)
	}
	return append(out, ']')
}

// eachReference passes every content reference of the entry through `change`, which returns what
// takes its place, or nil to leave it. Without one that changes, the entry is the same.
func (e *entry) eachReference(change func(ref js.Value) js.Value) *entry {
	if !e.refers {
		return e
	}
	var key, inner string
	switch e.kind {
	case "decision":
		key, inner = "fallbackImages", "image"
	case "agent":
		key = "attachments"
	case "user", "session_message", "tool":
		key, inner = "content", "ref"
	default:
		return e
	}
	items := e.member(key).Array()
	changed := false
	for i, item := range items {
		ref := item
		if inner != "" {
			object := item.Object()
			if kind, _ := object["type"].String(); inner == "ref" && kind != "ref" {
				continue
			}
			ref = object[inner]
		}
		if !ref.IsObject() {
			continue
		}
		next := change(ref)
		if next == nil {
			continue
		}
		if inner != "" {
			next = withMember(item, inner, next)
		}
		items[i], changed = next, true
	}
	if !changed {
		return e
	}
	return e.with(key, list(items))
}

func isMedia(kind js.Value) bool {
	switch text, _ := kind.String(); text {
	case "image", "audio", "video":
		return true
	}
	return false
}

// mediaNames adds the hashes of the bytes the entry names in the store: what the user attached, and
// the images, sounds and clips it refers to.
func (e *entry) mediaNames(add func(hash string)) {
	e.eachReference(func(raw js.Value) js.Value {
		ref := raw.Object()
		kind := ref["kind"]
		if isMedia(kind) {
			if hash := ref["blob"].Text(); hash != nil {
				add(*hash)
			}
		} else if name, _ := kind.String(); name == "attachment" && (e.kind == "user" || e.kind == "session_message") {
			if hash := ref.Object("attachment")["blob"].Text(); hash != nil {
				add(*hash)
			}
		}
		return nil
	})
	if e.kind == "decision" {
		decisionMedia(e.raw, add)
	}
}

// namesMedia tells whether the entry refers to bytes in the store.
func (e *entry) namesMedia() bool {
	found := false
	e.eachReference(func(raw js.Value) js.Value {
		ref := raw.Object()
		kind, _ := ref["kind"].String()
		if ref["blob"].Text() != nil || kind == "attachment" && ref.Object("attachment")["blob"].Text() != nil {
			found = true
		}
		return nil
	})
	return found
}

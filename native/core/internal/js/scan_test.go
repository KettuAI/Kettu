package js

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"math/rand/v2"
	"reflect"
	"strings"
	"testing"
)

// What is read here has to be what the standard library reads, also of text that is broken anywhere.
func TestReadsAsTheStandardLibrary(t *testing.T) {
	whole := []string{
		`{"a":1,"b":[true,false,null,-0.5e+10,1E3,0],"c":{"d":"\u00e9\n\\\"","e":{}},"lines":"one\ntwo\\n\n","a":"twice","10":1,"9":[]}`,
		` [ "a string longer than eight bytes, with \"quotes\" and \\ in it" , { "名字" : "值\ud83d\ude00\ud800" } ] `,
		`[[[[]]],{"":{"":""}},"\/\b\f\r\t"," plain ",1.25,-1]`, `"text"`, `-12.5`, `0`, `null`, `{}`, `[]`, "", " ",
		`{"invalid":"` + "\xff\xc0" + `","` + "\xff" + `":1}`, strings.Repeat("[", 50) + strings.Repeat("]", 50),
	}
	pieces := []byte("{}[]\",:\\/utrnbfalse0123456789+-.eE \t\n\r\x00\x1f\x7f\xc3\xa9")
	r := rand.New(rand.NewPCG(1, 2))
	for range 200_000 {
		text := []byte(whole[r.IntN(len(whole))])
		for range r.IntN(4) {
			at := r.IntN(len(text) + 1)
			switch c := pieces[r.IntN(len(pieces))]; r.IntN(3) {
			case 0:
				text = append(text[:at:at], append([]byte{c}, text[at:]...)...)
			case 1:
				text = append(text[:at:at], text[min(at+1+r.IntN(3), len(text)):]...)
			case 2:
				if at < len(text) {
					text[at] = c
				}
			}
		}
		if _, err := Parse(text); (err == nil) != jsontext.Value(text).IsValid(Lenient) {
			t.Fatalf("%q: %v", text, err)
		}
		var object Object
		if Value(text).IsObject() && json.Unmarshal(text, &object, Lenient) != nil {
			object = nil
		}
		if read := Value(text).Object(); !reflect.DeepEqual(read, object) {
			t.Fatalf("%q: %q instead of %q", text, read, object)
		}
		for _, member := range Value(text).Members() {
			if written, ok := member.Value.String(); ok {
				size, lines, _ := member.Value.Size()
				if breaks := strings.Count(written, "\n"); size != len(written) || lines != breaks && (lines != breaks+1 || strings.HasSuffix(written, "\n")) {
					t.Fatalf("%q has %d bytes and %d lines", written, size, lines)
				}
			}
			if string(object[member.Name]) != string(member.Value) {
				t.Fatalf("%q: %q is %q", text, member.Name, member.Value)
			}
		}
		var items []Value
		if Value(text).IsArray() && json.Unmarshal(text, &items, Lenient) != nil {
			items = nil
		}
		if read := Value(text).Array(); !reflect.DeepEqual(read, items) {
			t.Fatalf("%q: %q instead of %q", text, read, items)
		}
	}
	for _, depth := range []int{deepest - 1, deepest, deepest + 1} {
		text := []byte(strings.Repeat("[", depth) + strings.Repeat("]", depth))
		if _, err := Parse(text); (err == nil) != jsontext.Value(text).IsValid(Lenient) {
			t.Fatalf("%d levels: %v", depth, err)
		}
	}
}

func BenchmarkScan(b *testing.B) {
	line := `const a = b.map((c) => c.d)\n  return \"x\" // some more text, as source code is\n`
	text := []byte(`{"kind":"tool","content":[{"type":"markdown","markdown":"` + strings.Repeat(line, 2000) + `"}]}`)
	b.SetBytes(int64(len(text)))
	b.Run("scan", func(b *testing.B) {
		b.SetBytes(int64(len(text)))
		for b.Loop() {
			Parse(text)
		}
	})
	b.Run("library", func(b *testing.B) {
		b.SetBytes(int64(len(text)))
		for b.Loop() {
			jsontext.Value(text).IsValid(Lenient)
		}
	})
}

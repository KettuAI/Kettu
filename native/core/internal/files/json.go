package files

import (
	"crypto/sha256"
	"encoding/hex"
	"strconv"
	"unicode/utf8"
)

// appendText writes a string as JSON.stringify does, so that a list has the same digest whoever of
// the two made it.
func appendText(to []byte, text string) []byte {
	to = append(to, '"')
	from := 0
	for i := 0; i < len(text); {
		c := text[i]
		if c >= ' ' && c != '"' && c != '\\' && c < utf8.RuneSelf {
			i++
			continue
		}
		if c >= utf8.RuneSelf {
			r, size := utf8.DecodeRuneInString(text[i:])
			if r == utf8.RuneError && size == 1 { // A name that is no UTF-8, as the app reads it.
				to = append(append(to, text[from:i]...), "\uFFFD"...)
				from = i + 1
			}
			i += size
			continue
		}
		to = append(to, text[from:i]...)
		switch c {
		case '"', '\\':
			to = append(to, '\\', c)
		case '\b':
			to = append(to, '\\', 'b')
		case '\f':
			to = append(to, '\\', 'f')
		case '\n':
			to = append(to, '\\', 'n')
		case '\r':
			to = append(to, '\\', 'r')
		case '\t':
			to = append(to, '\\', 't')
		default:
			to = append(to, '\\', 'u', '0', '0', "0123456789abcdef"[c>>4], "0123456789abcdef"[c&15])
		}
		i++
		from = i
	}
	return append(append(to, text[from:]...), '"')
}

func appendTexts(to []byte, name string, texts []string) []byte {
	to = append(append(to, '"'), name...)
	to = append(to, `":[`...)
	for i, text := range texts {
		if i > 0 {
			to = append(to, ',')
		}
		to = appendText(to, text)
	}
	return append(to, "],"...)
}

// JSON is the list as the app's own code would write it, and the digest of that.
func (l *List) JSON() (text []byte, digest string) {
	size := 128
	for _, paths := range [][]string{l.paths, l.folders, l.ignored, l.ignoredFolders, l.partial, l.external} {
		for _, path := range paths {
			size += len(path) + 3
		}
	}
	text = append(make([]byte, 0, size), '{')
	text = appendTexts(text, "paths", l.paths)
	text = appendTexts(text, "folders", l.folders)
	if l.rules {
		text = appendTexts(text, "ignored", l.ignored)
		text = appendTexts(text, "ignoredFolders", l.ignoredFolders)
	}
	if len(l.partial) > 0 {
		text = appendTexts(text, "partialFolders", l.partial)
	}
	if len(l.external) > 0 {
		text = appendTexts(text, "externalSymlinks", l.external)
	}
	text = strconv.AppendBool(append(text, `"truncated":`...), l.truncated)
	text = append(text, '}')
	sum := sha256.Sum256(text)
	return text, hex.EncodeToString(sum[:16])
}

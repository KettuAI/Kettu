package js

import (
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// strings.ToLower maps one rune to one, so it leaves İ and a word's last Σ other than JavaScript.
func lowerUnicode(s string) string { return cases.Lower(language.Und).String(s) }

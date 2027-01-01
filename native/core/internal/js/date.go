package js

import (
	"strings"
	"time"
)

// ParseDate reads the times logs hold, as Date.parse does: an ISO date, alone or with a time after
// a T or a space, a fraction of any length and an offset. A date alone is UTC, and a time without
// an offset is the computer's own. A day the month does not have is one of the next, as 2026-02-30
// is March 2nd. The result is in ms.
func ParseDate(text string) (ms int64, ok bool) {
	t, ok := parseTime(Trim(text))
	if !ok {
		return 0, false
	}
	return t.UnixMilli(), true
}

// Date is the time a string holds, as ParseDate reads it; ok is false for any other value.
func (v Value) Date() (ms int64, ok bool) {
	text, ok := v.String()
	if !ok {
		return 0, false
	}
	return ParseDate(text)
}

type scanner struct {
	text string
	bad  bool
}

func (s *scanner) digits(n int) int {
	if s.bad || len(s.text) < n {
		s.bad = true
		return 0
	}
	value := 0
	for i := range n {
		c := s.text[i]
		if c < '0' || c > '9' {
			s.bad = true
			return 0
		}
		value = value*10 + int(c-'0')
	}
	s.text = s.text[n:]
	return value
}

func (s *scanner) take(chars string) byte {
	if s.text == "" || strings.IndexByte(chars, s.text[0]) < 0 {
		return 0
	}
	c := s.text[0]
	s.text = s.text[1:]
	return c
}

func parseTime(text string) (time.Time, bool) {
	s := scanner{text: text}
	year := 0
	if sign := s.take("+-"); sign != 0 {
		year = s.digits(6)
		if sign == '-' {
			if year == 0 {
				return time.Time{}, false
			}
			year = -year
		}
	} else {
		year = s.digits(4)
	}
	month, day := 1, 1
	if s.take("-") != 0 {
		month = s.digits(2)
		if s.take("-") != 0 {
			day = s.digits(2)
		}
	}
	if s.bad || month < 1 || month > 12 || day < 1 || day > 31 {
		return time.Time{}, false
	}
	if s.text == "" {
		return time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC), true
	}
	if s.take("Tt ") == 0 {
		return time.Time{}, false
	}
	hour := s.digits(2)
	if s.take(":") == 0 {
		return time.Time{}, false
	}
	minute, second, nano := s.digits(2), 0, 0
	if s.take(":") != 0 {
		second = s.digits(2)
		if s.take(".,") != 0 {
			n, scale := 0, 100_000_000
			for len(s.text) > 0 && s.text[0] >= '0' && s.text[0] <= '9' {
				n += int(s.text[0]-'0') * scale
				scale /= 10
				s.text = s.text[1:]
			}
			nano = n
		}
	}
	if s.bad || hour > 24 || minute > 59 || second > 59 || (hour == 24 && minute+second+nano > 0) {
		return time.Time{}, false
	}
	var zone *time.Location
	rest := strings.TrimPrefix(s.text, " ")
	switch {
	case rest == "":
		return local(time.Date(year, time.Month(month), day, hour, minute, second, nano, time.UTC)), true
	case strings.EqualFold(rest, "z"), strings.EqualFold(rest, "utc"), strings.EqualFold(rest, "gmt"):
		zone = time.UTC
	default:
		z := scanner{text: rest}
		sign := z.take("+-")
		hours := z.digits(2)
		z.take(":")
		minutes := 0
		if z.text != "" {
			minutes = z.digits(2)
		}
		if sign == 0 || z.bad || z.text != "" || hours > 23 || minutes > 59 {
			return time.Time{}, false
		}
		offset := (hours*60 + minutes) * 60
		if sign == '-' {
			offset = -offset
		}
		zone = time.FixedZone("", offset)
	}
	return time.Date(year, time.Month(month), day, hour, minute, second, nano, zone), true
}

// local is the time the computer's clock shows what wall, in UTC, says. Of an hour the clock shows
// twice it is the first, and one the clock skips is counted from before the skip, as JavaScript does
// it; Go leaves open which of the two it takes.
func local(wall time.Time) time.Time {
	at := func(near time.Time) time.Time {
		_, offset := near.In(time.Local).Zone()
		return wall.Add(-time.Duration(offset) * time.Second)
	}
	before := at(wall.AddDate(0, 0, -1))
	if at(before).Equal(before) {
		return before
	}
	if after := at(before); at(after).Equal(after) {
		return after
	}
	return before
}

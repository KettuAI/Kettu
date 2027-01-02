package store

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
)

const (
	site = "github.com/"
	// afterLink is what an address may go on with, besides letters and digits. All of it is ASCII, so
	// that other punctuation right after an address stays out.
	afterLink = `_-./?#=&%~+:@!$*,;`
	// beforeLink is what one without `https://` may not come after: it is a part of something else.
	beforeLink = `_.@/:=?&%#~+-`
)

var (
	shortLink = regexp.MustCompile(`^github\.com/[\w.-]+/[\w.-]+/(?:issues|pull|stacks)/\d+`)
	isLogin   = regexp.MustCompile(`^[A-Za-z0-9][\w-]{0,99}$`).MatchString
	isProject = regexp.MustCompile(`^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$`).MatchString
)

// githubLinks are the addresses of the pull requests, issues and stacks a text links, in its order:
// src/shared/git.ts.
func githubLinks(text string) []string {
	var links []string
	add := func(link string) {
		if address := reference(strings.TrimRight(link, ".,;:!?")); address != "" {
			links = append(links, address)
		}
	}
	fullEnd, shortEnd := 0, 0
	for from := 0; ; from += len(site) {
		next := strings.Index(text[from:], site)
		if next < 0 {
			return links
		}
		from += next
		before := strings.TrimSuffix(text[:from], "www.")
		if strings.HasSuffix(before, "https://") {
			if rest := from + len(site); from >= fullEnd {
				fullEnd = rest + run(text[rest:], afterLink)
				add(text[from:fullEnd])
			}
			continue
		}
		if from < shortEnd || before != "" && isOf(before[len(before)-1], beforeLink) {
			continue
		}
		end := from + len(shortLink.FindString(text[from:]))
		if end == from {
			continue
		}
		if end < len(text) && strings.IndexByte("/?#", text[end]) >= 0 {
			end += run(text[end:], afterLink)
		} else if end < len(text) && isOf(text[end], "_-") {
			continue
		}
		shortEnd = end
		add(text[from:end])
	}
}

// run is how far a text holds letters, digits and `more` alone.
func run(text, more string) int {
	for i := range len(text) {
		if !isOf(text[i], more) {
			return i
		}
	}
	return len(text)
}

func isOf(c byte, more string) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte(more, c) >= 0
}

// reference is the address of what a link to GitHub points into, or nothing for any other.
func reference(link string) string {
	if end := strings.IndexAny(link, "?#"); end >= 0 {
		link = link[:end]
	}
	var parts []string
	for part := range strings.SplitSeq(strings.TrimPrefix(link, site), "/") {
		switch strings.ReplaceAll(strings.ToLower(part), "%2e", ".") {
		case ".":
		case "..":
			parts = parts[:max(0, len(parts)-1)]
		default:
			parts = append(parts, part)
		}
	}
	if len(parts) < 4 || !isLogin(parts[0]) || !isProject(parts[1]) || parts[2] != "pull" && parts[2] != "issues" && parts[2] != "stacks" {
		return ""
	}
	number, err := strconv.ParseUint(parts[3], 10, 64)
	if err != nil || number < 1 || number > js.MaxSafe {
		return ""
	}
	return "https://" + site + parts[0] + "/" + parts[1] + "/" + parts[2] + "/" + strconv.FormatUint(number, 10)
}

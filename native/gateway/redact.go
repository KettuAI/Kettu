package main

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

const maxErrorTextBytes = 2048

var (
	reBearerHeader = regexp.MustCompile(`(?i)\b(bearer\s+)[A-Za-z0-9._\-~+/=]{6,}`)
	reAuthHeader   = regexp.MustCompile(`(?i)((?:x-api-key|api-key|authorization)\s*[:=]\s*["']?)([^\s"',;}{]+)`)
	reQuerySecret  = regexp.MustCompile(`(?i)([?&](?:api_key|apikey|key|token|access_token)=)([^&\s"']+)`)
	rePrefixedKey  = regexp.MustCompile(`\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-or-v1-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|kgw_[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|gsk_[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,})`)
)

// redactErrorText strips known secrets and common credential patterns, then truncates to 2 KB
// on a valid UTF-8 boundary.
func redactErrorText(raw string, secrets ...string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	for _, secret := range secrets {
		if len(secret) >= 4 {
			s = strings.ReplaceAll(s, secret, "[REDACTED]")
		}
	}
	s = reBearerHeader.ReplaceAllString(s, "${1}[REDACTED]")
	s = reAuthHeader.ReplaceAllString(s, "${1}[REDACTED]")
	s = reQuerySecret.ReplaceAllString(s, "${1}[REDACTED]")
	s = rePrefixedKey.ReplaceAllString(s, "[REDACTED]")
	return truncateUTF8(s, maxErrorTextBytes)
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
}

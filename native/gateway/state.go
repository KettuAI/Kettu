package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"strings"
	"sync"
	"time"
)

type Provider struct {
	ID        string
	Endpoints Endpoints
	Key       string
	Auth      string
	Headers   map[string]string
	Local     bool
	// nil when omitted from config; non-nil (possibly empty) when explicitly provided.
	Models   []ModelSpec
	ModelSet map[string]struct{}
}

type SessionEntry struct {
	TokenHash [32]byte
	Source    Source
	Provider  string
}

type KeyEntry struct {
	ID            string
	Name          string
	Hash          [32]byte
	AllProviders  bool
	Providers     []string
	ProviderSet   map[string]struct{}
	Blocked       bool
	BlockedReason string
	Expires       time.Time
}

type AuthKind int

const (
	AuthNone AuthKind = iota
	AuthSession
	AuthKey
)

type AuthResult struct {
	Kind      AuthKind
	Source    Source
	Session   *SessionEntry
	Key       *KeyEntry
	Denied429 string
}

type State struct {
	mu            sync.RWMutex
	providers     map[string]*Provider
	providerOrder []string
	sessions      map[[32]byte]*SessionEntry
	keys          []*KeyEntry
	now           func() time.Time
}

func NewState(now func() time.Time) *State {
	if now == nil {
		now = time.Now
	}
	return &State{
		providers: make(map[string]*Provider),
		sessions:  make(map[[32]byte]*SessionEntry),
		now:       now,
	}
}

func (s *State) SetProviders(configs []ProviderConfig) {
	next := make(map[string]*Provider, len(configs))
	order := make([]string, 0, len(configs))
	for _, cfg := range configs {
		id := strings.TrimSpace(cfg.ID)
		if id == "" {
			continue
		}
		headers := make(map[string]string, len(cfg.Headers))
		for k, v := range cfg.Headers {
			if strings.TrimSpace(k) != "" {
				headers[k] = v
			}
		}
		var models []ModelSpec
		var modelSet map[string]struct{}
		if cfg.Models != nil {
			models = make([]ModelSpec, 0, len(cfg.Models))
			modelSet = make(map[string]struct{}, len(cfg.Models))
			for _, m := range cfg.Models {
				mid := strings.TrimSpace(m.ID)
				if mid == "" {
					continue
				}
				var protos []string
				if len(m.Protocols) > 0 {
					protos = append([]string(nil), m.Protocols...)
				}
				models = append(models, ModelSpec{ID: mid, Protocols: protos})
				modelSet[mid] = struct{}{}
			}
		}
		if _, exists := next[id]; !exists {
			order = append(order, id)
		}
		next[id] = &Provider{
			ID:        id,
			Endpoints: cfg.Endpoints,
			Key:       cfg.Key,
			Auth:      strings.ToLower(strings.TrimSpace(cfg.Auth)),
			Headers:   headers,
			Local:     cfg.Local,
			Models:    models,
			ModelSet:  modelSet,
		}
	}
	s.mu.Lock()
	s.providers = next
	s.providerOrder = order
	s.mu.Unlock()
}

func (s *State) AddSession(token string, source Source, provider string) {
	if token == "" || strings.TrimSpace(provider) == "" {
		return
	}
	hash := sha256.Sum256([]byte(token))
	entry := &SessionEntry{
		TokenHash: hash,
		Source:    source,
		Provider:  strings.TrimSpace(provider),
	}
	s.mu.Lock()
	s.sessions[hash] = entry
	s.mu.Unlock()
}

func (s *State) RemoveSession(token string) {
	if token == "" {
		return
	}
	hash := sha256.Sum256([]byte(token))
	s.mu.Lock()
	delete(s.sessions, hash)
	s.mu.Unlock()
}

func (s *State) SetKeys(configs []KeyConfig) {
	next := make([]*KeyEntry, 0, len(configs))
	for _, cfg := range configs {
		rawHash, err := hex.DecodeString(strings.ToLower(strings.TrimSpace(cfg.Hash)))
		if err != nil || len(rawHash) != sha256.Size {
			continue
		}
		var digest [32]byte
		copy(digest[:], rawHash)

		entry := &KeyEntry{
			ID:           strings.TrimSpace(cfg.ID),
			Name:         strings.TrimSpace(cfg.Name),
			Hash:         digest,
			AllProviders: cfg.Providers == nil,
			Blocked:      cfg.Blocked.Blocked,
			Expires:      cfg.Expires.Time,
		}
		if entry.Blocked {
			reason := firstNonEmpty(cfg.Blocked.Reason, cfg.BlockedReason, cfg.Reason)
			if reason == "" {
				label := firstNonEmpty(entry.Name, entry.ID, "key")
				reason = fmt.Sprintf("Kettu gateway: key %s is blocked", label)
			}
			entry.BlockedReason = singleLine(reason)
		}
		if !entry.AllProviders {
			entry.Providers = make([]string, 0, len(cfg.Providers))
			entry.ProviderSet = make(map[string]struct{}, len(cfg.Providers))
			for _, pid := range cfg.Providers {
				pid = strings.TrimSpace(pid)
				if pid == "" {
					continue
				}
				if _, seen := entry.ProviderSet[pid]; !seen {
					entry.ProviderSet[pid] = struct{}{}
					entry.Providers = append(entry.Providers, pid)
				}
			}
		}
		next = append(next, entry)
	}
	s.mu.Lock()
	s.keys = next
	s.mu.Unlock()
}

func (s *State) Authenticate(rawToken string) AuthResult {
	if rawToken == "" {
		return AuthResult{Kind: AuthNone}
	}
	digest := sha256.Sum256([]byte(rawToken))

	s.mu.RLock()
	if sess, ok := s.sessions[digest]; ok && subtle.ConstantTimeCompare(sess.TokenHash[:], digest[:]) == 1 {
		s.mu.RUnlock()
		return AuthResult{
			Kind:    AuthSession,
			Source:  sess.Source,
			Session: sess,
		}
	}
	var matched *KeyEntry
	for _, key := range s.keys {
		if subtle.ConstantTimeCompare(key.Hash[:], digest[:]) == 1 {
			matched = key
		}
	}
	now := s.now()
	s.mu.RUnlock()

	if matched == nil {
		return AuthResult{Kind: AuthNone}
	}
	res := AuthResult{
		Kind:   AuthKey,
		Source: Source{Kind: "key", Key: matched.ID},
		Key:    matched,
	}
	if matched.Blocked {
		res.Denied429 = matched.BlockedReason
		return res
	}
	if !matched.Expires.IsZero() && now.After(matched.Expires) {
		label := firstNonEmpty(matched.Name, matched.ID, "key")
		res.Denied429 = fmt.Sprintf("Kettu gateway: key %s has expired", label)
		return res
	}
	return res
}

// ResolveRoute resolves the target provider and the upstream model name (prefix stripped) for a credential.
func (s *State) ResolveRoute(auth AuthResult, requestedModel string) (provider *Provider, upstreamModel string, statusCode int, errMsg string) {
	model := strings.TrimSpace(requestedModel)
	if model == "" {
		return nil, "", 400, "request model is required"
	}

	s.mu.RLock()
	defer s.mu.RUnlock()

	switch auth.Kind {
	case AuthSession:
		pid := auth.Session.Provider
		p, ok := s.providers[pid]
		if !ok {
			return nil, "", 400, fmt.Sprintf("unknown provider %q", pid)
		}
		upstream := model
		if strings.HasPrefix(model, pid+"/") {
			stripped := strings.TrimPrefix(model, pid+"/")
			if stripped == "" {
				return nil, "", 400, "model name after provider prefix is empty"
			}
			upstream = stripped
		}
		return p, upstream, 0, ""

	case AuthKey:
		key := auth.Key
		if !key.AllProviders && len(key.Providers) == 0 {
			return nil, "", 403, "gateway key is not allowed to access any provider"
		}
		// Single-provider key accepts both "<provider>/<model>" and bare "<model>".
		if !key.AllProviders && len(key.Providers) == 1 {
			onlyID := key.Providers[0]
			onlyProvider, onlyOK := s.providers[onlyID]
			if strings.HasPrefix(model, onlyID+"/") {
				if !onlyOK {
					return nil, "", 400, fmt.Sprintf("unknown provider %q", onlyID)
				}
				stripped := strings.TrimPrefix(model, onlyID+"/")
				if stripped == "" {
					return nil, "", 400, "model name after provider prefix is empty"
				}
				return onlyProvider, stripped, 0, ""
			}
			if prefix, _, hasSlash := strings.Cut(model, "/"); hasSlash && prefix != "" {
				// Reject explicit prefix for another configured provider unless the allowed provider lists this exact model id.
				if _, isOtherProvider := s.providers[prefix]; isOtherProvider && prefix != onlyID {
					if !onlyOK || onlyProvider.ModelSet == nil {
						return nil, "", 403, fmt.Sprintf("gateway key is not allowed to use provider %q", prefix)
					}
					if _, listed := onlyProvider.ModelSet[model]; !listed {
						return nil, "", 403, fmt.Sprintf("gateway key is not allowed to use provider %q", prefix)
					}
				}
			}
			if !onlyOK {
				return nil, "", 400, fmt.Sprintf("unknown provider %q", onlyID)
			}
			return onlyProvider, model, 0, ""
		}

		// Multi-provider or unrestricted key requires "<provider>/<model>".
		prefix, rest, hasSlash := strings.Cut(model, "/")
		if !hasSlash || prefix == "" || rest == "" {
			return nil, "", 400, `model must use "<provider>/<model>" format for this key`
		}
		if !key.AllProviders {
			if _, allowed := key.ProviderSet[prefix]; !allowed {
				return nil, "", 403, fmt.Sprintf("gateway key is not allowed to use provider %q", prefix)
			}
		}
		p, ok := s.providers[prefix]
		if !ok {
			return nil, "", 400, fmt.Sprintf("unknown provider %q", prefix)
		}
		return p, rest, 0, ""

	default:
		return nil, "", 401, "unauthorized"
	}
}

// AllowedProviders returns the ordered list of providers visible to this credential and whether
// model ids should omit the "<provider>/" prefix.
func (s *State) AllowedProviders(auth AuthResult) (providers []*Provider, bareNames bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	switch auth.Kind {
	case AuthSession:
		if p, ok := s.providers[auth.Session.Provider]; ok {
			return []*Provider{p}, true
		}
		return nil, true
	case AuthKey:
		key := auth.Key
		if key.AllProviders {
			out := make([]*Provider, 0, len(s.providerOrder))
			for _, id := range s.providerOrder {
				if p, ok := s.providers[id]; ok {
					out = append(out, p)
				}
			}
			return out, false
		}
		bare := len(key.Providers) == 1
		out := make([]*Provider, 0, len(key.Providers))
		for _, id := range s.providerOrder {
			if _, allowed := key.ProviderSet[id]; allowed {
				if p, ok := s.providers[id]; ok {
					out = append(out, p)
				}
			}
		}
		return out, bare
	default:
		return nil, false
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func singleLine(s string) string {
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	return strings.TrimSpace(s)
}

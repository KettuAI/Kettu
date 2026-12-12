package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"strings"
	"sync"
)

const maxControlLineBytes = 4 * 1024 * 1024

type bridgeInMessage struct {
	Type             string            `json:"type"`
	Token            string            `json:"token,omitempty"`
	UpstreamURL      string            `json:"upstreamUrl,omitempty"`
	AgentProtocol    string            `json:"agentProtocol,omitempty"`
	UpstreamProtocol string            `json:"upstreamProtocol,omitempty"`
	AuthKind         string            `json:"authKind,omitempty"`
	APIKey           string            `json:"apiKey,omitempty"`
	Headers          map[string]string `json:"headers,omitempty"`
	ProxyURL         string            `json:"proxyUrl,omitempty"`
}

type bridgeOutMessage struct {
	Type    string `json:"type"`
	Host    string `json:"host,omitempty"`
	Port    int    `json:"port,omitempty"`
	Version string `json:"version,omitempty"`
	Token   string `json:"token,omitempty"`
	Status  int    `json:"status,omitempty"`
	Stage   string `json:"stage,omitempty"`
	Detail  string `json:"detail,omitempty"`
	Error   string `json:"error,omitempty"`
	Message string `json:"message,omitempty"`
}

type Lease struct {
	Token            string
	UpstreamURL      string
	AgentProtocol    string
	UpstreamProtocol string
	AuthKind         string
	APIKey           string
	Headers          map[string]string
	ProxyURL         string
}

type LeaseStore struct {
	mu           sync.RWMutex
	leases       map[string]*Lease
	defaultProxy string
}

func newLeaseStore() *LeaseStore {
	return &LeaseStore{
		leases: make(map[string]*Lease),
	}
}

func (s *LeaseStore) Set(lease Lease) {
	if lease.Token == "" {
		return
	}
	copiedHeaders := make(map[string]string, len(lease.Headers))
	for k, v := range lease.Headers {
		key := strings.TrimSpace(k)
		if key != "" {
			copiedHeaders[key] = v
		}
	}
	entry := &Lease{
		Token:            lease.Token,
		UpstreamURL:      strings.TrimRight(strings.TrimSpace(lease.UpstreamURL), "/"),
		AgentProtocol:    strings.TrimSpace(lease.AgentProtocol),
		UpstreamProtocol: strings.TrimSpace(lease.UpstreamProtocol),
		AuthKind:         normalizeAuthKind(lease.AuthKind),
		APIKey:           lease.APIKey,
		Headers:          copiedHeaders,
		ProxyURL:         strings.TrimSpace(lease.ProxyURL),
	}
	s.mu.Lock()
	s.leases[entry.Token] = entry
	s.mu.Unlock()
}

func (s *LeaseStore) Delete(token string) {
	if token == "" {
		return
	}
	s.mu.Lock()
	delete(s.leases, token)
	s.mu.Unlock()
}

func (s *LeaseStore) Get(token string) (*Lease, bool) {
	if token == "" {
		return nil, false
	}
	s.mu.RLock()
	lease, ok := s.leases[token]
	s.mu.RUnlock()
	return lease, ok
}

func (s *LeaseStore) SetDefaultProxy(proxyURL string) {
	s.mu.Lock()
	s.defaultProxy = strings.TrimSpace(proxyURL)
	s.mu.Unlock()
}

func (s *LeaseStore) EffectiveProxy(lease *Lease) string {
	if lease != nil && lease.ProxyURL != "" {
		return lease.ProxyURL
	}
	s.mu.RLock()
	proxy := s.defaultProxy
	s.mu.RUnlock()
	return proxy
}

func normalizeAuthKind(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "bearer":
		return "bearer"
	case "x-api-key":
		return "x-api-key"
	case "none":
		return "none"
	default:
		return "bearer"
	}
}

type controlWriter struct {
	mu  sync.Mutex
	out io.Writer
}

func newControlWriter(w io.Writer) *controlWriter {
	return &controlWriter{out: w}
}

func (w *controlWriter) Send(msg bridgeOutMessage) error {
	if w == nil || w.out == nil {
		return nil
	}
	data, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	w.mu.Lock()
	defer w.mu.Unlock()
	_, err = w.out.Write(data)
	return err
}

func runControlLoop(
	ctx context.Context,
	r io.Reader,
	store *LeaseStore,
	writer *controlWriter,
	onShutdown func(),
) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), maxControlLineBytes)
	for scanner.Scan() {
		select {
		case <-ctx.Done():
			return
		default:
		}
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var msg bridgeInMessage
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			_ = writer.Send(bridgeOutMessage{
				Type:    "error",
				Message: "invalid control message",
			})
			continue
		}
		switch msg.Type {
		case "lease_set":
			store.Set(Lease{
				Token:            msg.Token,
				UpstreamURL:      msg.UpstreamURL,
				AgentProtocol:    msg.AgentProtocol,
				UpstreamProtocol: msg.UpstreamProtocol,
				AuthKind:         msg.AuthKind,
				APIKey:           msg.APIKey,
				Headers:          msg.Headers,
				ProxyURL:         msg.ProxyURL,
			})
		case "lease_delete":
			store.Delete(msg.Token)
		case "proxy_set":
			store.SetDefaultProxy(msg.ProxyURL)
		case "shutdown":
			if onShutdown != nil {
				onShutdown()
			}
			return
		}
	}
}

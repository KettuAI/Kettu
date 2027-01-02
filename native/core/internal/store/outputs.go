package store

import (
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/threads"
)

const (
	// mostTitleText is how much of a message stands for it in the outline: src/shared/outline.ts.
	mostTitleText = 500
	// mostReply and mostLinks are what a session's card shows at most.
	mostReply = 600
	mostLinks = 50
)

// Outline is the user's messages of a conversation.
type Outline struct {
	*View
	Entries []Heading `json:"entries"`
}

// Heading is one message and the title it was given.
type Heading struct {
	Pos     int64    `json:"pos"`
	Entry   string   `json:"entryId"`
	Text    string   `json:"text"`
	Title   *string  `json:"title"`
	At      js.Value `json:"at,omitzero"`
	Steered bool     `json:"steered,omitzero"`
}

// Outline reads the user's own messages, oldest first, without those Kettu or another session sent.
func (s *Store) Outline(session string) (outline *Outline, err error) {
	err = s.read(func() error {
		view, err := s.view(session)
		if err != nil || view == nil {
			return err
		}
		outline = &Outline{view, []Heading{}}
		return s.db.Each(`SELECT e.pos, CAST(e.json AS BLOB), e.json_zstd, e.entry_id, t.title
			FROM entries e INDEXED BY entries_by_kind LEFT JOIN outline_titles t ON t.session_id = e.session_id AND t.pos = e.pos
			WHERE e.session_id = ? AND e.kind = 'user' ORDER BY e.pos`, func(v []any) error {
			raw, _ := s.codec.unpacked(v[1], v[2])
			message := js.ParseObject(raw)
			if message == nil || !message["from"].IsNull() || !message["approval"].IsNull() || !message["kettu"].IsNull() {
				return nil
			}
			heading := Heading{Pos: sqlite.Int(v[0]), Title: sqlite.TextOrNil(v[4]), Steered: message["steered"].IsTrue()}
			heading.Entry, _ = sqlite.Text(v[3])
			if message["at"].IsNumber() {
				heading.At = message["at"]
			}
			heading.Text = headingText(message["content"].Array())
			outline.Entries = append(outline.Entries, heading)
			return nil
		}, session)
	})
	return outline, err
}

// headingText is the start of a message, or what was sent with it when it has no text.
func headingText(content []js.Value) string {
	var texts, names []string
	for _, item := range content {
		part := item.Object()
		switch kind, _ := part["type"].String(); kind {
		case "text":
			if text, ok := part["text"].String(); ok {
				texts = append(texts, text)
			}
		case "ref":
			ref := part.Object("ref")
			name, ok := ref.Object("attachment")["name"].String()
			if !ok {
				name, ok = ref["name"].String()
			}
			if ok {
				names = append(names, name)
			}
		}
	}
	if text := begin(threads.WithoutBotContext(strings.Join(texts, "\n")), mostTitleText); text != "" {
		return text
	}
	return strings.Join(names, ", ")
}

// begin is the first `most` UTF-16 units of a text, without half a character at its end.
func begin(text string, most int) string {
	units := 0
	for at, r := range text {
		if units++; r > 0xffff {
			units++
		}
		if units > most {
			return text[:at]
		}
	}
	return text
}

// SetTitles keeps the titles of messages; false without a stored conversation.
func (s *Store) SetTitles(session string, titles []Title) (kept bool, err error) {
	err = s.read(func() error {
		return s.db.Transaction(func() error {
			there, err := s.exists("SELECT 1 FROM threads WHERE session_id = ?", session)
			if err != nil || !there {
				return err
			}
			for _, title := range titles {
				if err := s.putTitle(session, title.Pos, title.Title); err != nil {
					return err
				}
			}
			kept = true
			return nil
		})
	})
	return kept, err
}

// Made is what a session made.
type Made struct {
	*View
	Artifacts  []MadeArtifact `json:"artifacts"`
	References []string       `json:"references"`
	// Reply is the start of what the agent wrote last.
	Reply  *string  `json:"reply"`
	TurnMs js.Value `json:"turnMs"`
	// Plan is the latest plan, which the app reads.
	Plan *Positioned `json:"plan"`
}

// MadeArtifact is an artifact as it was called when the session last wrote it.
type MadeArtifact struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// Outputs reads what a session made, for the account `account`.
func (s *Store) Outputs(session string, account *string) (made *Made, err error) {
	err = s.read(func() error {
		view, err := s.view(session)
		if err != nil || view == nil {
			return err
		}
		found := &Made{View: view.bare()}
		if found.Artifacts, err = s.madeArtifacts(session, account); err != nil {
			return err
		}
		if found.References, err = s.linksOf(session, view.updated); err != nil {
			return err
		}
		if found.Reply, err = s.replyStart(session); err != nil {
			return err
		}
		if err = s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'turn_end' ORDER BY pos DESC LIMIT 1", func(_ int64, raw []byte) error {
			if took := js.ParseObject(raw)["durationMs"]; took.IsNumber() {
				found.TurnMs = took
			}
			return nil
		}, session); err != nil {
			return err
		}
		made = found
		return s.each(latestPlan, func(pos int64, raw []byte) error {
			e, err := s.shown(session, pos, raw, false)
			if e != nil {
				made.Plan = &Positioned{pos, e.raw}
			}
			return err
		}, session)
	})
	return made, err
}

// madeArtifacts are the artifacts a session wrote, the last written first. The latest write decides:
// one that was deleted is gone even when earlier turns wrote it.
func (s *Store) madeArtifacts(session string, account *string) ([]MadeArtifact, error) {
	type write struct {
		MadeArtifact
		gone bool
	}
	var writes []write
	seen := map[string]bool{}
	err := s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'artifact' ORDER BY pos DESC", func(_ int64, raw []byte) error {
		e := js.ParseObject(raw)
		id, _ := e["artifactId"].String()
		if id == "" || seen[id] {
			return nil
		}
		seen[id] = true
		title, _ := e["title"].String()
		action, _ := e["action"].String()
		writes = append(writes, write{MadeArtifact{id, title}, action == "delete"})
		return nil
	}, session)
	made := []MadeArtifact{}
	for _, w := range writes {
		if w.gone || err != nil {
			continue
		}
		var owner any
		if owner, err = s.db.Value("SELECT owner_account_id FROM artifacts WHERE id = ?", w.ID); err != nil {
			return nil, err
		}
		if of := sqlite.TextOrNil(owner); of == nil || account != nil && *of == *account {
			made = append(made, w.MadeArtifact)
		}
	}
	return made, err
}

// linksOf finds the pull requests and issues the agent's messages link, the last written first.
func (s *Store) linksOf(session string, updated int64) ([]string, error) {
	if links := s.references.get(session, updated); links != nil {
		return links, nil
	}
	links := []string{}
	seen := map[string]bool{}
	// SQLite would take many times as long to look for the address.
	err := s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'agent' ORDER BY pos DESC", func(_ int64, raw []byte) error {
		if !contains(raw, "github.com/") {
			return nil
		}
		text, _ := js.ParseObject(raw)["markdown"].String()
		found := githubLinks(text)
		for i := len(found) - 1; i >= 0; i-- {
			if seen[found[i]] {
				continue
			}
			seen[found[i]] = true
			if links = append(links, found[i]); len(links) >= mostLinks {
				return enough
			}
		}
		return nil
	}, session)
	if err == nil {
		s.references.put(session, updated, links)
	}
	return links, err
}

func (s *Store) replyStart(session string) (start *string, err error) {
	err = s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'agent' ORDER BY pos DESC", func(_ int64, raw []byte) error {
		if text, _ := js.ParseObject(raw)["markdown"].String(); js.Trim(text) != "" {
			start = new(begin(text, mostReply))
			return enough
		}
		return nil
	}, session)
	return start, err
}

// Costs is a session's view and what its turns cost, from which the app works out the session's cost
// when the agent does not tell it.
type Costs struct {
	*View
	Turns []TurnCost `json:"turns"`
}

// TurnCost is what one turn cost in dollars, nil when its model has no known price.
type TurnCost struct {
	USD     js.Value `json:"costUsd"`
	Partial bool     `json:"partialCost,omitzero"`
}

// Usages reads the usage of each session, nil for one without a stored conversation.
func (s *Store) Usages(sessions []string) (usages map[string]*Costs, err error) {
	usages = map[string]*Costs{}
	err = s.read(func() error {
		for _, session := range sessions {
			view, err := s.view(session)
			if err != nil {
				return err
			}
			if usages[session] = nil; view == nil {
				continue
			}
			costs := &Costs{View: view, Turns: []TurnCost{}}
			usages[session] = costs
			if err := s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'turn_end' ORDER BY pos", func(_ int64, raw []byte) error {
				usage := js.ParseObject(raw).Object("usage")
				if cost := usage["costUsd"]; usage != nil && cost.Exists() && (cost.IsNull() || cost.IsNumber()) {
					costs.Turns = append(costs.Turns, TurnCost{cost, usage["partialCost"].IsTrue()})
				}
				return nil
			}, session); err != nil {
				return err
			}
		}
		return nil
	})
	return usages, err
}

// Mentions tells whether an entry allows reading `text`, a path or an address: a message that holds
// it, or a tool call at it.
func (s *Store) Mentions(session, text string) (found bool, err error) {
	if text == "" {
		return false, nil
	}
	// JSON writes it as it is, unless it has to be escaped.
	plain := text
	if strings.ContainsFunc(text, func(r rune) bool { return r < 0x20 || r == '"' || r == '\\' }) {
		plain = ""
	}
	err = s.read(func() error {
		return s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries WHERE session_id = ? AND kind IN ('user', 'agent', 'tool') ORDER BY pos DESC", func(_ int64, raw []byte) error {
			if contains(raw, plain) && mentions(js.ParseObject(raw), text) {
				found = true
				return enough
			}
			return nil
		}, session)
	})
	return found, err
}

func mentions(entry js.Object, text string) bool {
	holds := func(v js.Value) bool { s, _ := v.String(); return strings.Contains(s, text) }
	is := func(v js.Value, text string) bool { s, ok := v.String(); return ok && s == text }
	switch kind, _ := entry["kind"].String(); kind {
	case "agent":
		return holds(entry["markdown"])
	case "user":
		for _, item := range entry["content"].Array() {
			if part := item.Object(); is(part["type"], "text") && holds(part["text"]) {
				return true
			}
		}
	case "tool":
		if is(entry["toolKind"], "delete") {
			return false
		}
		there := false
		for _, item := range entry["content"].Array() {
			part := item.Object()
			if is(part["type"], "ref") && is(part.Object("ref")["kind"], "image") {
				return false // Its bytes are in the conversation.
			}
			there = there || is(part["type"], "diff") && is(part["path"], text)
		}
		for _, location := range entry["locations"].Array() {
			there = there || is(location.Object()["path"], text)
		}
		return there
	}
	return false
}

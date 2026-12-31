// Package gemini reads Gemini CLI's usage from its sessions, `tmp/<project>/chats/session-*.jsonl`,
// those of its subagents, `chats/<session>/*.jsonl`, and the `session-*.json` older versions wrote.
// A session's log is a list of changes to its messages, so it is always read from its start.
package gemini

import (
	"bufio"
	"bytes"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const (
	agent = "gemini"
	// maxBytes is the size past which a session is left unread, as a damaged one.
	maxBytes = 64 << 20
	// subagentState marks a subagent's log as read by a version that finds all its rows.
	subagentState = "gemini-subagent-v1"
)

type reader struct {
	agentID string
	failed  logs.FailedReads
}

// New is the reader of Gemini CLI's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return &reader{agentID: agentID} }

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

func folders(scan *logs.Scan) []string {
	own := filepath.Join(logs.ConfigFolder(agent, scan.Env, scan.Home), "tmp")
	return shared.WithExtras(scan, []string{own}, func(folder string) string {
		if name := filepath.Base(folder); name == "tmp" || name == "chats" {
			return folder
		}
		for _, nested := range []string{filepath.Join(folder, "tmp"), filepath.Join(folder, ".gemini", "tmp")} {
			if logs.Exists(nested) {
				return nested
			}
		}
		return folder
	})
}

// sessions are the logs found in one scan.
type sessions struct {
	scan  *logs.Scan
	files shared.Files
	// projects holds the folder of each log's project, and parents the session of a subagent's log.
	projects, parents map[string]string
	// roots are the working folders of the projects, once read; nil for one that names none.
	roots map[string]*string
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	s := &sessions{scan: scan, projects: map[string]string{}, parents: map[string]string{}, roots: map[string]*string{}}
	for _, folder := range folders(scan) {
		entries, err := os.ReadDir(folder)
		if err != nil {
			if logs.IsMissing(err) {
				continue
			}
			return false, err
		}
		found = true
		if filepath.Base(folder) == "chats" {
			s.list(folder, entries)
			continue
		}
		for _, project := range entries {
			if logs.MayBeFolder(project) {
				chats := filepath.Join(folder, project.Name(), "chats")
				s.list(chats, scan.List(chats))
			}
		}
	}
	if !found {
		return false, nil
	}
	whole := shared.Rewritten{
		AgentID: r.agentID, Name: "Gemini session file", Limit: maxBytes,
		// A version before the mark stored a subagent's cursor without finding its rows.
		Again: func(file string, cursor *logs.Cursor) bool {
			_, isSubagent := s.parents[file]
			return isSubagent && cursor.State == nil
		},
	}
	return true, whole.ReadChanged(scan, s.files.Paths, &r.failed, func(item logs.Pending) ([]logs.Row, *string, error) {
		session, err := read(item.File)
		if err != nil {
			return nil, nil, err
		}
		return r.rows(session, item, s)
	})
}

// list adds the sessions in a project's `chats` and those of their subagents.
func (s *sessions) list(chats string, entries []os.DirEntry) {
	add := func(folder string, entry os.DirEntry) (path string, added bool) {
		path = filepath.Join(folder, entry.Name())
		if added = s.files.Add(folder, entry); added {
			s.projects[path] = filepath.Dir(chats)
		}
		return path, added
	}
	var subagents []string
	for _, entry := range entries {
		name := entry.Name()
		stem, isOld := strings.CutSuffix(name, ".json")
		switch isSession := strings.HasPrefix(name, "session-") && (isOld || strings.HasSuffix(name, ".jsonl")); {
		case entry.IsDir() || (!isSession && logs.MayBeFolder(entry)):
			subagents = append(subagents, name)
		case isSession:
			// Gemini CLI leaves the old file beside the log it moved the session to.
			_, moved := slices.BinarySearchFunc(entries, stem+".jsonl", func(entry os.DirEntry, name string) int {
				return strings.Compare(entry.Name(), name)
			})
			if !isOld || !moved {
				add(chats, entry)
			}
		}
	}
	for _, parent := range subagents {
		folder := filepath.Join(chats, parent)
		for _, entry := range s.scan.List(folder) {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".jsonl") {
				continue
			}
			if path, added := add(folder, entry); added {
				s.parents[path] = parent
			}
		}
	}
}

// root is the working folder of a log's project.
func (s *sessions) root(file string) *string {
	folder := s.projects[file]
	root, known := s.roots[folder]
	if !known {
		text, _ := os.ReadFile(filepath.Join(folder, ".project_root")) // Not every project names it.
		if path := js.Trim(string(text)); path != "" {
			root = &path
		}
		s.roots[folder] = root
	}
	return root
}

func (r *reader) rows(session *session, item logs.Pending, s *sessions) (rows []logs.Row, state *string, err error) {
	id := shared.Stem(item.File)
	if session.id != nil {
		id = *session.id
	}
	owner := id
	if parent, isSubagent := s.parents[item.File]; isSubagent {
		owner, state = parent, new(subagentState)
	}
	// The rows another instance stored are not taken from it by reading an unchanged log again.
	again := item.Cursor.Unchanged(item.Stamp.Size, item.Stamp.MtimeNs)
	for i, message := range session.messages {
		if kind, _ := message.Type.String(); kind != "gemini" {
			continue
		}
		tokens := message.Tokens.Object()
		input, cached := tokens["input"].Count(), tokens["cached"].Count()
		if input > 0 {
			// The input includes the cached part.
			cached = min(cached, input)
		}
		row := logs.Row{
			Source: "log", AgentID: r.agentID, SessionID: &owner, InsertOnly: again,
			Input: max(0, input-cached), Output: tokens["output"].Count(), CacheRead: cached,
		}
		if thoughts := tokens["thoughts"].Count(); thoughts > 0 {
			row.Reasoning = &thoughts
		}
		if row.Total() == 0 {
			continue
		}
		name := message.ID.Trimmed()
		if name == nil {
			name = new("idx-" + strconv.Itoa(i))
		}
		row.Key = "gemini:" + id + ":" + *name
		row.Project, row.Model = s.root(item.File), logs.ModelOf(message.Model.Trimmed())
		at, ok := message.Timestamp.Date()
		if !ok {
			at = shared.ChangedMs(item.Stamp)
		}
		row.At = at
		rows = append(rows, row)
	}
	return rows, state, nil
}

// message is what counts of a session's message.
type message struct {
	ID        js.Value `json:"id"`
	Type      js.Value `json:"type"`
	Model     js.Value `json:"model"`
	Timestamp js.Value `json:"timestamp"`
	Tokens    js.Value `json:"tokens"`
}

// changes are what a session starts with, or a later record sets anew.
type changes struct {
	SessionID js.Value           `json:"sessionId"`
	Messages  js.ListOf[message] `json:"messages"`
}

// record is one line of a log, which is a message or changes the session, or a whole session as
// older versions wrote it.
type record struct {
	message
	changes
	Set      js.ObjectOf[changes] `json:"$set"`
	RewindTo js.Value             `json:"$rewindTo"`
}

// session is the messages of a log as its records leave them.
type session struct {
	id       *string
	messages []*message
	at       map[string]int
}

func read(path string) (*session, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	s := &session{at: map[string]int{}}
	if whole := readWhole(file); whole != nil {
		set := whole.Set.It
		if whole.Messages == nil && whole.ID.Trimmed() == nil &&
			set != nil && set.Messages != nil && set.SessionID.Trimmed() != nil {
			// A log of one record, which sets the session.
			s.apply(whole)
			return s, nil
		}
		s.id = whole.SessionID.Trimmed()
		for _, message := range whole.Messages {
			if message != nil {
				s.messages = append(s.messages, message)
			}
		}
		return s, nil
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	lines := bufio.NewScanner(file)
	lines.Buffer(nil, maxBytes+1)
	for lines.Scan() {
		var line js.ObjectOf[record]
		text := bytes.TrimFunc(lines.Bytes(), js.IsSpace)
		if json.Unmarshal(text, &line, js.Lenient) == nil && line.It != nil {
			s.apply(line.It)
		}
	}
	return s, lines.Err()
}

// readWhole reads a file that is one object; nil for any other.
func readWhole(file *os.File) *record {
	in := bufio.NewReader(file)
	if !skipSpace(in) {
		return nil
	}
	var whole js.ObjectOf[record]
	d := jsontext.NewDecoder(in, js.Lenient)
	if json.UnmarshalDecode(d, &whole) != nil ||
		skipSpace(bufio.NewReader(io.MultiReader(bytes.NewReader(d.UnreadBuffer()), in))) {
		return nil
	}
	return whole.It
}

// skipSpace goes to the first character that is no space; false when there is none.
func skipSpace(in *bufio.Reader) bool {
	for {
		c, _, err := in.ReadRune()
		if err != nil {
			return false
		}
		if !js.IsSpace(c) {
			return in.UnreadRune() == nil
		}
	}
}

func (s *session) apply(r *record) {
	if target := r.RewindTo.Trimmed(); target != nil {
		s.rewind(*target)
		return
	}
	if r.ID.Trimmed() != nil {
		s.put(&r.message)
		return
	}
	if set := r.Set.It; set != nil {
		if id := set.SessionID.Trimmed(); id != nil {
			s.id = id
		}
		if set.Messages != nil {
			s.clear()
			s.putAll(set.Messages)
		}
		return
	}
	if id := r.SessionID.Trimmed(); id != nil {
		s.id = id
		s.putAll(r.Messages)
	}
}

// put adds a message, or puts it in the place of an earlier one of its id.
func (s *session) put(m *message) {
	id := m.ID.Trimmed()
	if id == nil {
		return
	}
	if at, ok := s.at[*id]; ok {
		s.messages[at] = m
		return
	}
	s.at[*id] = len(s.messages)
	s.messages = append(s.messages, m)
}

func (s *session) putAll(messages []*message) {
	for _, message := range messages {
		if message != nil {
			s.put(message)
		}
	}
}

// rewind takes back a message and all after it, or everything when there is no such message.
func (s *session) rewind(id string) {
	from, ok := s.at[id]
	if !ok {
		s.clear()
		return
	}
	for _, message := range s.messages[from:] {
		delete(s.at, *message.ID.Trimmed())
	}
	s.messages = s.messages[:from]
}

func (s *session) clear() {
	s.messages = nil
	clear(s.at)
}

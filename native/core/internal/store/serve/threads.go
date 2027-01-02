package serve

import (
	"fmt"
	"os"

	"github.com/kettuai/kettu/native/core/internal/pipe"
	"github.com/kettuai/kettu/native/core/internal/store"
)

// asked holds the fields of every request on a conversation: ThreadRequest in
// src/agent-host/threads/protocol.ts.
type asked struct {
	store.Form
	Session  string        `json:"sessionId"`
	Sessions []string      `json:"sessionIds"`
	Before   *int64        `json:"before"`
	From     *int64        `json:"from"`
	Around   store.Around  `json:"options"`
	Entry    string        `json:"entryId"`
	Kind     string        `json:"kind"`
	Limit    int           `json:"limit"`
	CutAt    *string       `json:"cutAt"`
	Linkless bool          `json:"linkless"`
	After    string        `json:"after"`
	Hash     string        `json:"hash"`
	Text     string        `json:"text"`
	Account  *string       `json:"accountId"`
	Titles   []store.Title `json:"titles"`
	Origin   store.Origin  `json:"origin"`
	Change   store.Change  `json:"change"`
}

// part is some of the entries of a long answer, ahead of it.
type part struct {
	Service string             `json:"service"`
	Type    string             `json:"type"`
	ID      int64              `json:"id"`
	Entries []store.Positioned `json:"entries"`
}

func (s *Service) parts(id int64) func([]store.Positioned) {
	return func(entries []store.Positioned) { s.out.Send(part{s.options.Name, "part", id, entries}) }
}

func (s *Service) thread(request *pipe.Request) (any, error) {
	var ask asked
	if err := request.Read(&ask); err != nil {
		return nil, err
	}
	db, session := s.store, ask.Session
	switch request.Op {
	case "write":
		marks, err := db.Write(session, &ask.Change)
		return marks, err
	case "page":
		return db.Page(session, ask.Before, ask.From, ask.Form)
	case "pageWindow":
		return db.Window(session, value(ask.Before), ask.Around, ask.Form)
	case "tail":
		return db.Tail(session, value(ask.From), ask.Form)
	case "entry":
		return db.Entry(session, ask.Entry, ask.Form)
	case "head":
		return db.View(session)
	case "latestTurnReply":
		return db.LatestReply(session)
	case "titleEntries":
		return db.ForTitle(session)
	case "byKind":
		return db.OfKind(session, ask.Kind)
	case "history":
		return db.Turns(session, ask.Before, ask.Limit, ask.CutAt)
	case "load", "window":
		return db.Load(session, request.Op == "window", ask.Linkless, s.parts(request.ID))
	case "remove":
		return db.Remove(ask.Sessions)
	case "sentRefs":
		return db.SentAfter(ask.After)
	case "blob":
		return db.Stored(session, ask.Hash)
	case "mentions":
		return db.Mentions(session, ask.Text)
	case "outline":
		return db.Outline(session)
	case "usages":
		return db.Usages(ask.Sessions)
	case "outputs":
		return db.Outputs(session, ask.Account)
	case "setOutlineTitles":
		return db.SetTitles(session, ask.Titles)
	case "origins":
		return db.Origins(session)
	case "putOrigin":
		return nil, db.PutOrigin(session, ask.Origin)
	}
	fmt.Fprintf(os.Stderr, "the thread database takes no %q\n", request.Op)
	return nil, fmt.Errorf("unknown request %q", request.Op)
}

func value(n *int64) int64 {
	if n == nil {
		return 0
	}
	return *n
}

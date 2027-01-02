package bots

import (
	"fmt"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

// callParams are what the calls take, each some of them.
type callParams struct {
	Kind    string   `json:"kind"`
	Owner   string   `json:"owner"`
	Put     []putRow `json:"put"`
	Remove  []string `json:"remove"`
	PerBot  int      `json:"perBot"`
	Since   int64    `json:"since"`
	IDs     []string `json:"ids"`
	Session string   `json:"sessionId"`
	Bot     string   `json:"botId"`
	Thread  string   `json:"threadId"`
	Limit   int      `json:"limit"`
	Before  *cursor  `json:"before"`
	Each    int      `json:"perEntry"`
	Webhook string   `json:"webhookId"`
	ID      string   `json:"id"`
}

// putRow is a row to write: an entry of a list, a request or a call of a webhook.
type putRow struct {
	ID       string  `json:"id"`
	At       int64   `json:"at"`
	JSON     string  `json:"json"`
	Webhook  string  `json:"webhookId"`
	Bot      string  `json:"botId"`
	Host     *string `json:"hostId"`
	Session  *string `json:"sessionId"`
	Task     string  `json:"taskId"`
	Open     bool    `json:"open"`
	Archived bool    `json:"archived"`
	Created  int64   `json:"createdAt"`
	Updated  int64   `json:"updatedAt"`
	Parent   *string `json:"parentId"`
	Source   *string `json:"sourceSessionId"`
	Thread   *string `json:"threadId"`
	Outside  bool    `json:"outside"`
}

// cursor is the last row of a page; the next one goes on below it.
type cursor struct {
	At int64  `json:"at"`
	ID string `json:"id"`
}

// newest is above every row.
var newest = cursor{At: js.MaxSafe}

func (r *Records) answer(name string, p *callParams) (any, error) {
	switch name {
	case "lists":
		return r.lists(p.Kind)
	case "saveList":
		return nil, r.save(p, "DELETE FROM lists WHERE kind = ?2 AND owner = ?3 AND id = ?1", []any{p.Kind, p.Owner}, func(row *putRow) (int64, error) {
			return r.db.Exec(`INSERT INTO lists (kind, owner, id, at, json) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (kind, owner, id) DO UPDATE SET at = excluded.at, json = excluded.json`, p.Kind, p.Owner, row.ID, row.At, row.JSON)
		})
	case "removeList":
		return nil, r.exec("DELETE FROM lists WHERE kind = ? AND owner = ?", p.Kind, p.Owner)
	case "requestWindow":
		return r.window(p.PerBot, p.Since)
	case "saveRequests":
		return nil, r.save(p, "DELETE FROM requests WHERE id = ?", nil, func(row *putRow) (int64, error) {
			return r.db.Exec(`INSERT INTO requests (id, bot_id, host_id, session_id, task_id, open, archived, created_at, updated_at,
					parent_id, source_session, thread_id, outside, json)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (id) DO UPDATE SET bot_id = excluded.bot_id, host_id = excluded.host_id, session_id = excluded.session_id,
					task_id = excluded.task_id, open = excluded.open, archived = excluded.archived, created_at = excluded.created_at,
					updated_at = excluded.updated_at, parent_id = excluded.parent_id, source_session = excluded.source_session,
					thread_id = excluded.thread_id, outside = excluded.outside, json = excluded.json`,
				row.ID, row.Bot, row.Host, row.Session, row.Task, row.Open, row.Archived, row.Created, row.Updated,
				row.Parent, row.Source, row.Thread, row.Outside, row.JSON)
		})
	case "requests":
		return r.ofEach(p.IDs, "SELECT json FROM requests WHERE id = ?")
	case "requestsOfSession":
		return r.texts("SELECT json FROM requests WHERE session_id = ? ORDER BY created_at, id", p.Session)
	case "relatedRequests":
		return r.related(p.IDs)
	case "unarchivedRequests":
		return r.texts("SELECT json FROM requests WHERE bot_id = ? AND archived = 0", p.Bot)
	case "requestsOfThread":
		return r.texts("SELECT json FROM requests WHERE bot_id = ? AND thread_id = ? AND archived = 0", p.Bot, p.Thread)
	case "recentRequests":
		return r.texts("SELECT json FROM requests ORDER BY created_at DESC LIMIT ?", p.Limit)
	case "requestPage":
		return r.page(requestsOfBot, p.Bot, p.Before, p.Limit)
	case "requestSessions":
		return r.sessions(p.Bot)
	case "saveWebhookCalls":
		return nil, r.save(p, "", nil, func(row *putRow) (int64, error) {
			return r.db.Exec(`INSERT INTO webhook_calls (webhook_id, id, bot_id, at, json) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (webhook_id, id) DO UPDATE SET bot_id = excluded.bot_id, at = excluded.at, json = excluded.json`,
				row.Webhook, row.ID, row.Bot, row.At, row.JSON)
		})
	case "recentWebhookCalls":
		return r.recentCalls(p.Each)
	case "webhookCallPage":
		return r.page(callsOfWebhook, p.Webhook, p.Before, p.Limit)
	case "webhookCall":
		return r.db.Value("SELECT json FROM webhook_calls WHERE webhook_id = ? AND id = ?", p.Webhook, p.ID)
	case "removeWebhookCalls":
		return nil, r.exec("DELETE FROM webhook_calls WHERE webhook_id = ?", p.Webhook)
	case "removeBot":
		return nil, r.db.Transaction(func() error {
			for _, query := range []string{
				"DELETE FROM lists WHERE kind = 'chat' AND owner = ?",
				"DELETE FROM requests WHERE bot_id = ?",
				"DELETE FROM webhook_calls WHERE bot_id = ?",
			} {
				if err := r.exec(query, p.Bot); err != nil {
					return err
				}
			}
			return nil
		})
	}
	return nil, fmt.Errorf("unknown Bot call %q", name)
}

func (r *Records) exec(query string, values ...any) error {
	_, err := r.db.Exec(query, values...)
	return err
}

// save removes rows by their ids and writes others, all or none.
func (r *Records) save(p *callParams, remove string, of []any, put func(*putRow) (int64, error)) error {
	return r.db.Transaction(func() error {
		for _, id := range p.Remove {
			if err := r.exec(remove, append([]any{id}, of...)...); err != nil {
				return err
			}
		}
		for i := range p.Put {
			if _, err := put(&p.Put[i]); err != nil {
				return err
			}
		}
		return nil
	})
}

// texts reads the first column of every row.
func (r *Records) texts(query string, values ...any) (all []string, err error) {
	err = r.db.Each(query, func(v []any) error {
		text, _ := sqlite.Text(v[0])
		all = append(all, text)
		return nil
	}, values...)
	return all, err
}

func (r *Records) ofEach(ids []string, query string) (all []string, err error) {
	for _, id := range ids {
		some, err := r.texts(query, id)
		if err != nil {
			return nil, err
		}
		all = append(all, some...)
	}
	return all, nil
}

type list struct {
	Owner string    `json:"owner"`
	Rows  []listRow `json:"rows"`
}

type listRow struct {
	ID   string `json:"id"`
	At   int64  `json:"at"`
	JSON string `json:"json"`
}

// lists is every list of a kind, each in the order its entries were added.
func (r *Records) lists(kind string) (lists []list, err error) {
	err = r.db.Each("SELECT owner, id, at, json FROM lists WHERE kind = ? ORDER BY owner, seq", func(v []any) error {
		owner, _ := sqlite.Text(v[0])
		if len(lists) == 0 || lists[len(lists)-1].Owner != owner {
			lists = append(lists, list{Owner: owner})
		}
		row := listRow{At: sqlite.Int(v[2])}
		row.ID, _ = sqlite.Text(v[1])
		row.JSON, _ = sqlite.Text(v[3])
		last := &lists[len(lists)-1]
		last.Rows = append(last.Rows, row)
		return nil
	}, kind)
	return lists, err
}

// related is every attempt of the requests' tasks and what ran in the same sessions, each once.
func (r *Records) related(ids []string) (all []string, err error) {
	found, err := r.ofEach(ids, `
		SELECT json FROM requests WHERE task_id = (SELECT task_id FROM requests WHERE id = ?1)
		UNION SELECT json FROM requests WHERE session_id = (SELECT session_id FROM requests WHERE id = ?1)`)
	seen := map[string]bool{}
	for _, json := range found {
		if !seen[json] {
			seen[json] = true
			all = append(all, json)
		}
	}
	return all, err
}

const (
	requestsOfBot = `SELECT created_at, id, json, bot_id FROM requests
		WHERE bot_id = ? AND (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT ?`
	callsOfWebhook = `SELECT at, id, json, bot_id FROM webhook_calls
		WHERE webhook_id = ? AND (at, id) < (?, ?) ORDER BY at DESC, id DESC LIMIT ?`
)

// paged is a row of a page.
type paged struct {
	cursor
	json, bot string
}

// pageOf reads up to `limit` rows below a cursor, and whether more follow.
func (r *Records) pageOf(query, of string, below cursor, limit int) (rows []paged, more bool, err error) {
	err = r.db.Each(query, func(v []any) error {
		if len(rows) == limit {
			more = true
			return nil
		}
		row := paged{cursor: cursor{At: sqlite.Int(v[0])}}
		row.ID, _ = sqlite.Text(v[1])
		row.json, _ = sqlite.Text(v[2])
		row.bot, _ = sqlite.Text(v[3])
		rows = append(rows, row)
		return nil
	}, of, below.At, below.ID, limit+1)
	return rows, more, err
}

type page struct {
	Rows   []string `json:"rows"`
	Before *cursor  `json:"before"`
}

func (r *Records) page(query, of string, before *cursor, limit int) (*page, error) {
	if before == nil {
		before = &newest
	}
	rows, more, err := r.pageOf(query, of, *before, limit)
	out := &page{}
	for i := range rows {
		out.Rows = append(out.Rows, rows[i].json)
	}
	if more && len(rows) > 0 {
		out.Before = &rows[len(rows)-1].cursor
	}
	return out, err
}

// start is where a request came from.
type start struct {
	ID      string  `json:"id"`
	Bot     string  `json:"botId"`
	Host    *string `json:"hostId"`
	Session *string `json:"sessionId"`
	Parent  *string `json:"parentId"`
	Source  *string `json:"sourceSessionId"`
	Outside bool    `json:"outside"`
}

type window struct {
	Rows   []string          `json:"rows"`
	Tails  map[string]cursor `json:"tails"`
	Starts []start           `json:"starts"`
}

// window is the requests the app starts with: the newest `perBot` of each Bot, those since a time and
// every open one. Its tails are where each Bot with more goes on, and its starts where the others
// came from, the oldest first.
func (r *Records) window(perBot int, since int64) (*window, error) {
	out := &window{Tails: map[string]cursor{}}
	shown := map[string]bool{}
	show := func(id, json string) {
		if !shown[id] {
			shown[id] = true
			out.Rows = append(out.Rows, json)
		}
	}
	all, err := r.texts("SELECT DISTINCT bot_id FROM requests")
	if err != nil {
		return nil, err
	}
	for _, bot := range all {
		rows, more, err := r.pageOf(requestsOfBot, bot, newest, perBot)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			show(row.ID, row.json)
		}
		if more && len(rows) > 0 {
			out.Tails[bot] = rows[len(rows)-1].cursor
		}
	}
	if err := r.db.Each("SELECT id, json FROM requests WHERE open = 1 UNION ALL SELECT id, json FROM requests WHERE created_at >= ?", func(v []any) error {
		id, _ := sqlite.Text(v[0])
		json, _ := sqlite.Text(v[1])
		show(id, json)
		return nil
	}, since); err != nil {
		return nil, err
	}
	return out, r.db.Each("SELECT id, bot_id, host_id, session_id, parent_id, source_session, outside FROM requests ORDER BY created_at, id", func(v []any) error {
		id, _ := sqlite.Text(v[0])
		if shown[id] {
			return nil
		}
		bot, _ := sqlite.Text(v[1])
		out.Starts = append(out.Starts, start{
			ID: id, Bot: bot, Host: sqlite.TextOrNil(v[2]), Session: sqlite.TextOrNil(v[3]),
			Parent: sqlite.TextOrNil(v[4]), Source: sqlite.TextOrNil(v[5]), Outside: sqlite.Int(v[6]) == 1,
		})
		return nil
	})
}

// session is where a request ran.
type session struct {
	ID        string  `json:"id"`
	Host      *string `json:"hostId"`
	Session   *string `json:"sessionId"`
	Workspace bool    `json:"workspace"`
	Project   string  `json:"projectName"`
}

func (r *Records) sessions(bot string) (all []session, err error) {
	err = r.db.Each(`SELECT id, host_id, session_id, json_extract(json, '$.workspace'), json_extract(json, '$.projectName')
		FROM requests WHERE bot_id = ?`, func(v []any) error {
		row := session{Host: sqlite.TextOrNil(v[1]), Session: sqlite.TextOrNil(v[2]), Workspace: sqlite.Int(v[3]) == 1}
		row.ID, _ = sqlite.Text(v[0])
		row.Project, _ = sqlite.Text(v[4])
		all = append(all, row)
		return nil
	}, bot)
	return all, err
}

type call struct {
	Bot  string `json:"botId"`
	JSON string `json:"json"`
}

// recentCalls is the newest calls of every webhook.
func (r *Records) recentCalls(each int) (all []call, err error) {
	webhooks, err := r.texts("SELECT DISTINCT webhook_id FROM webhook_calls")
	if err != nil {
		return nil, err
	}
	for _, webhook := range webhooks {
		rows, _, err := r.pageOf(callsOfWebhook, webhook, newest, each)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			all = append(all, call{row.bot, row.json})
		}
	}
	return all, nil
}

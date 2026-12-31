package store

import (
	"cmp"
	"slices"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// Sources names the source that counts for each agent; an agent left out counts nothing.
type Sources map[string]string

// Tokens is what a group of requests used.
type Tokens struct {
	Input           int64 `json:"input"`
	Output          int64 `json:"output"`
	Reasoning       int64 `json:"reasoning"`
	CacheRead       int64 `json:"cacheRead"`
	CacheWrite      int64 `json:"cacheWrite"`
	Requests        int64 `json:"requests"`
	UnknownRequests int64 `json:"unknownRequests,omitzero"`
	Turns           int64 `json:"turns"`
	// Cost is in USD; nil when no model in it had a price.
	Cost           *float64 `json:"cost"`
	UnpricedTokens int64    `json:"unpricedTokens"`
	CacheSaved     float64  `json:"cacheSaved"`
}

func (t *Tokens) add(more *Tokens) {
	t.Input += more.Input
	t.Output += more.Output
	t.Reasoning += more.Reasoning
	t.CacheRead += more.CacheRead
	t.CacheWrite += more.CacheWrite
	t.Requests += more.Requests
	t.UnknownRequests += more.UnknownRequests
	t.Turns += more.Turns
	t.UnpricedTokens += more.UnpricedTokens
	t.CacheSaved += more.CacheSaved
	if more.Cost != nil {
		sum := *more.Cost
		if t.Cost != nil {
			sum += *t.Cost
		}
		t.Cost = &sum
	}
}

// A price matches a row's model by its name, or by the name without a stored trailing date.
const (
	priceJoin = `
		LEFT JOIN temp.prices AS p ON p.model = b.model
		LEFT JOIN temp.prices AS pd ON p.model IS NULL
			AND pd.model = CASE
				WHEN b.model GLOB '*-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'
				THEN substr(b.model, 1, length(b.model) - 9)
			END`
	inputPrice = "COALESCE(p.input, pd.input)"
	readPrice  = "COALESCE(p.cache_read, pd.cache_read)"
	writePrice = "COALESCE(p.cache_write, pd.cache_write)"
	hourPrice  = "COALESCE(p.cache_write_1h, pd.cache_write_1h, " + writePrice + ")"
	priced     = "COALESCE(p.model, pd.model) IS NOT NULL"

	sumColumns = `
		SUM(b.input), SUM(b.output), SUM(b.reasoning), SUM(b.cache_read), SUM(b.cache_write),
		SUM(b.rows), SUM(b.unknown_requests), SUM(b.turns), SUM(b.model_turns),
		SUM(CASE WHEN b.reported = 1 THEN b.cost
			WHEN ` + priced + ` AND b.rows > 0 THEN
				b.input * ` + inputPrice + `
				+ (b.output + b.reasoning) * COALESCE(p.output, pd.output)
				+ b.cache_read * ` + readPrice + `
				+ (b.cache_write - b.cache_write_1h) * ` + writePrice + `
				+ b.cache_write_1h * ` + hourPrice + `
			ELSE NULL END),
		SUM(CASE WHEN b.reported = 1 OR ` + priced + ` THEN 0
			ELSE b.input + b.output + b.reasoning + b.cache_read + b.cache_write END),
		SUM(CASE WHEN ` + priced + ` THEN b.cache_read * (` + inputPrice + " - " + readPrice + `) ELSE 0 END)`

	// The local hour a bucket began in: its quarter moved by the offset, and into a day also for
	// times before 1970.
	clockHour = "((((b.quarter + CAST(? AS INTEGER)) % 96) + 96) % 96) / 4"
)

// readTokens reads sumColumns. byModel counts the turns that used the row's model, which other
// models may share.
func readTokens(v []any, byModel bool) Tokens {
	tokens := Tokens{
		Input: sqlite.Int(v[0]), Output: sqlite.Int(v[1]), Reasoning: sqlite.Int(v[2]),
		CacheRead: sqlite.Int(v[3]), CacheWrite: sqlite.Int(v[4]), Requests: sqlite.Int(v[5]),
		UnknownRequests: max(0, sqlite.Int(v[6])), Turns: sqlite.Int(v[7]),
		UnpricedTokens: sqlite.Int(v[10]), CacheSaved: sqlite.Float(v[11]),
	}
	if byModel {
		tokens.Turns = sqlite.Int(v[8])
	}
	if v[9] != nil {
		tokens.Cost = new(sqlite.Float(v[9]))
	}
	return tokens
}

// Filter narrows a summary down.
type Filter struct {
	// Model matches rows stored under its aliases too; empty for rows without a model.
	Model *string `json:"model"`
	// Projects are folders as they were stored; empty stands for no project.
	Projects *[]string `json:"projects"`
}

// Zone is an offset from UTC in minutes, from a time on.
type Zone struct {
	From   int64 `json:"from"`
	Offset int64 `json:"offset"`
}

// Clock asks for the use by the local hour of the day.
type Clock struct {
	From  int64  `json:"from"`
	To    int64  `json:"to"`
	Zones []Zone `json:"zones"`
}

type (
	DayUsage struct {
		Day     int    `json:"day"`
		AgentID string `json:"agentId"`
		Tokens
	}
	HourUsage struct {
		Hour    int64  `json:"hour"`
		AgentID string `json:"agentId"`
		Tokens
	}
	ModelUsage struct {
		AgentID string `json:"agentId"`
		Model   string `json:"model"`
		Tokens
	}
	ProjectUsage struct {
		AgentID string  `json:"agentId"`
		Project *string `json:"project"`
		Tokens
	}
	AgentUsage struct {
		AgentID string `json:"agentId"`
		Tokens
	}
	// Summary is the use of a range by day, by hour, by model and by project.
	Summary struct {
		Days       []DayUsage     `json:"days"`
		Clock      []HourUsage    `json:"clock"`
		Models     []ModelUsage   `json:"models"`
		Projects   []ProjectUsage `json:"projects"`
		PricesAsOf string         `json:"pricesAsOf"`
	}
)

// groups adds up tokens by key, in the order the keys first come.
type groups[K comparable, V any] struct {
	list   []V
	at     map[K]int
	tokens func(*V) *Tokens
}

func newGroups[K comparable, V any](tokens func(*V) *Tokens) *groups[K, V] {
	return &groups[K, V]{list: []V{}, at: map[K]int{}, tokens: tokens}
}

func (g *groups[K, V]) add(key K, item V) {
	if i, ok := g.at[key]; ok {
		g.tokens(&g.list[i]).add(g.tokens(&item))
		return
	}
	g.at[key] = len(g.list)
	g.list = append(g.list, item)
}

// storedNames is every name the rows of a model may be stored under.
func (s *DB) storedNames(model string) []string {
	canonical := logs.CanonicalModel(model)
	names := map[string]bool{model: true, canonical: true}
	for name := range s.known {
		if logs.CanonicalModel(name) == canonical {
			names[name] = true
		}
	}
	list := make([]string, 0, len(names))
	for name := range names {
		list = append(list, name)
	}
	slices.Sort(list)
	return list
}

// Summary sums per period and agent over `starts`, local days or a day's hours (n periods take
// n + 1 ascending bounds, each on a quarter of an hour), per model and per project over [from, to),
// and with `clock`, per local hour of the day and agent over its range.
func (s *DB) Summary(starts []int64, from, to int64, sources Sources, clock *Clock, filter *Filter) (*Summary, error) {
	if filter == nil {
		filter = &Filter{}
	}
	days := newGroups[string](func(v *DayUsage) *Tokens { return &v.Tokens })
	hours := newGroups[string](func(v *HourUsage) *Tokens { return &v.Tokens })
	models := newGroups[string](func(v *ModelUsage) *Tokens { return &v.Tokens })
	projects := newGroups[string](func(v *ProjectUsage) *Tokens { return &v.Tokens })
	result := func() *Summary {
		return &Summary{days.list, hours.list, models.list, projects.list, logs.Prices().AsOf}
	}
	if filter.Projects != nil && len(*filter.Projects) == 0 {
		return result(), nil
	}
	byModel := filter.Model != nil
	where, values := "", []any{}
	if byModel {
		where += " AND b.model IN (SELECT value FROM json_each(?))"
		values = append(values, js.Stringify(s.storedNames(*filter.Model)))
	}
	if filter.Projects != nil {
		where += " AND b.project IN (SELECT value FROM json_each(?))"
		values = append(values, js.Stringify(*filter.Projects))
	}
	err := s.guard(func(db *sqlite.DB) error {
		// Every query groups by one column of its own, then by agent and source, which only the
		// source that counts for the agent passes.
		query := func(column, more string, first []any, a, b int64, row func(key any, agentID string, v []any)) error {
			groupBy := column
			if len(first) > 0 {
				groupBy = "1" // The column's expression takes a value, so it is named by its place.
			}
			return db.Each(`
				SELECT `+column+`, b.agent_id, b.source, `+sumColumns+more+`
				FROM buckets b `+priceJoin+`
				WHERE b.quarter >= ? AND b.quarter < ?`+where+`
				GROUP BY `+groupBy+`, b.agent_id, b.source`+more,
				func(v []any) error {
					agentID, _ := sqlite.Text(v[1])
					if source, _ := sqlite.Text(v[2]); sources[agentID] == source && source != "" {
						row(v[0], agentID, v[3:])
					}
					return nil
				}, slices.Concat(first, []any{a, b}, values)...)
		}
		if len(starts) > 1 {
			bounds := make([]int64, len(starts))
			for i, start := range starts {
				bounds[i] = quarterOf(start)
			}
			type dayRow struct {
				quarter int64
				usage   DayUsage
			}
			var found []dayRow
			err := query("b.quarter", ", b.model", nil, bounds[0], bounds[len(bounds)-1],
				func(key any, agentID string, v []any) {
					found = append(found, dayRow{sqlite.Int(key), DayUsage{AgentID: agentID, Tokens: readTokens(v, byModel)}})
				})
			if err != nil {
				return err
			}
			// Rows come grouped, not ordered; sorting keeps the walk over the days forward only.
			slices.SortStableFunc(found, func(a, b dayRow) int { return cmp.Compare(a.quarter, b.quarter) })
			day := 0
			for _, row := range found {
				for day < len(bounds)-2 && row.quarter >= bounds[day+1] {
					day++
				}
				row.usage.Day = day
				days.add(strconv.Itoa(day)+"\n"+row.usage.AgentID, row.usage)
			}
		}
		if err := query("b.model", "", nil, quarterOf(from), quarterOf(to),
			func(key any, agentID string, v []any) {
				name, _ := sqlite.Text(key)
				model := logs.CanonicalModel(name)
				models.add(agentID+"\n"+model, ModelUsage{agentID, model, readTokens(v, true)})
			}); err != nil {
			return err
		}
		if err := query("b.project", ", b.model", nil, quarterOf(from), quarterOf(to),
			func(key any, agentID string, v []any) {
				project := sqlite.TextOrNil(key)
				if orEmpty(project) == "" {
					project = nil
				}
				projects.add(agentID+"\n"+orEmpty(project), ProjectUsage{agentID, project, readTokens(v, byModel)})
			}); err != nil {
			return err
		}
		if clock == nil {
			return nil
		}
		for i, zone := range clock.Zones {
			a, b := max(quarterOf(clock.From), quarterOf(zone.From)), quarterOf(clock.To)
			if i+1 < len(clock.Zones) {
				b = min(b, quarterOf(clock.Zones[i+1].From))
			}
			if a >= b {
				continue
			}
			if err := query(clockHour, "", []any{zone.Offset / 15}, a, b,
				func(key any, agentID string, v []any) {
					hour := sqlite.Int(key)
					hours.add(strconv.FormatInt(hour, 10)+"\n"+agentID, HourUsage{hour, agentID, readTokens(v, byModel)})
				}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result(), nil
}

// Totals is each agent's sums over [from, to), for the sources that count.
func (s *DB) Totals(from, to int64, sources Sources) ([]AgentUsage, error) {
	agents := newGroups[string](func(v *AgentUsage) *Tokens { return &v.Tokens })
	err := s.guard(func(db *sqlite.DB) error {
		return db.Each(`
			SELECT b.agent_id, b.source, b.model, `+sumColumns+`
			FROM buckets b `+priceJoin+`
			WHERE b.quarter >= ? AND b.quarter < ?
			GROUP BY b.agent_id, b.source, b.model`, func(v []any) error {
			agentID, _ := sqlite.Text(v[0])
			if source, _ := sqlite.Text(v[1]); sources[agentID] == source && source != "" {
				agents.add(agentID, AgentUsage{agentID, readTokens(v[3:], false)})
			}
			return nil
		}, quarterOf(from), quarterOf(to))
	})
	return agents.list, err
}

// Projects lists the folders stored in the buckets; an empty one stands for no project.
func (s *DB) Projects() ([]string, error) {
	list := []string{}
	err := s.guard(func(db *sqlite.DB) error {
		found, err := texts(db, "SELECT DISTINCT project FROM buckets")
		list = append(list, found...)
		return err
	})
	return list, err
}

// BucketQuery names the quarter hours to read, by their number since the epoch, and of what.
type BucketQuery struct {
	From     int64     `json:"from"`
	To       int64     `json:"to"`
	AgentID  *string   `json:"agentId"`
	Source   *string   `json:"source"`
	Projects *[]string `json:"projects"`
	Limit    int64     `json:"limit"`
}

// Bucket is the use of one model by one agent in one folder within a quarter of an hour.
type Bucket struct {
	Quarter      int64    `json:"quarter"`
	Source       string   `json:"source"`
	AgentID      string   `json:"agentId"`
	Model        string   `json:"model"`
	Project      string   `json:"project"`
	Requests     int64    `json:"requests"`
	Turns        int64    `json:"turns"`
	Input        int64    `json:"input"`
	Output       int64    `json:"output"`
	Reasoning    int64    `json:"reasoning"`
	CacheRead    int64    `json:"cacheRead"`
	CacheWrite   int64    `json:"cacheWrite"`
	CacheWrite1h int64    `json:"cacheWrite1h"`
	Cost         *float64 `json:"cost"`
}

// BucketPage is a part of the quarter hours asked for.
type BucketPage struct {
	Rows []Bucket `json:"rows"`
	// Next is the quarter hour the next page starts at; nil after the last.
	Next *int64 `json:"next"`
}

// Buckets reads the stored quarter hours of a range, oldest first. A page never ends inside one, so
// what it holds of a quarter hour is all of it; it is longer than the limit only when a single one
// is.
func (s *DB) Buckets(query BucketQuery) (page BucketPage, err error) {
	page.Rows = []Bucket{}
	where, values := "", []any{}
	if query.AgentID != nil {
		where, values = where+" AND b.agent_id = ?", append(values, *query.AgentID)
	}
	if query.Source != nil {
		where, values = where+" AND b.source = ?", append(values, *query.Source)
	}
	if query.Projects != nil {
		where += " AND b.project IN (SELECT value FROM json_each(?))"
		values = append(values, js.Stringify(*query.Projects))
	}
	err = s.guard(func(db *sqlite.DB) error {
		read := func(from, to, limit int64) ([]Bucket, error) {
			found := []Bucket{}
			err := db.Each(`
				SELECT b.quarter, b.source, b.agent_id, b.model, b.project, SUM(b.cache_write_1h), `+sumColumns+`
				FROM buckets b `+priceJoin+`
				WHERE b.quarter >= ? AND b.quarter < ? AND b.rows > 0`+where+`
				GROUP BY b.quarter, b.source, b.agent_id, b.model, b.project
				ORDER BY b.quarter, b.source, b.agent_id, b.model, b.project
				LIMIT ?`, func(v []any) error {
				text := func(i int) string { t, _ := sqlite.Text(v[i]); return t }
				sums := readTokens(v[6:], false)
				found = append(found, Bucket{
					sqlite.Int(v[0]), text(1), text(2), text(3), text(4), sums.Requests, sums.Turns,
					sums.Input, sums.Output, sums.Reasoning, sums.CacheRead, sums.CacheWrite,
					sqlite.Int(v[5]), sums.Cost,
				})
				return nil
			}, slices.Concat([]any{from, to}, values, []any{limit})...)
			return found, err
		}
		found, err := read(query.From, query.To, query.Limit+1)
		if err != nil {
			return err
		}
		if int64(len(found)) <= query.Limit {
			page.Rows = found
			return nil
		}
		cut := found[len(found)-1].Quarter
		whole := slices.IndexFunc(found, func(b Bucket) bool { return b.Quarter >= cut })
		if whole > 0 {
			page.Rows, page.Next = found[:whole], &cut
			return nil
		}
		if page.Rows, err = read(cut, cut+1, -1); err == nil && cut+1 < query.To {
			page.Next = new(cut + 1)
		}
		return err
	})
	return page, err
}

// SourceStats is what one agent's rows from one source hold.
type SourceStats struct {
	AgentID string `json:"agentId"`
	Source  string `json:"source"`
	Rows    int64  `json:"rows"`
	First   int64  `json:"first"`
	Last    int64  `json:"last"`
}

// Stats is what is stored, for Settings and the page's first day.
func (s *DB) Stats() ([]SourceStats, error) {
	list := []SourceStats{}
	err := s.guard(func(db *sqlite.DB) error {
		return db.Each(`
			SELECT agent_id, source, SUM(rows + unknown_requests), MIN(quarter), MAX(quarter)
			FROM buckets GROUP BY agent_id, source`, func(v []any) error {
			agentID, _ := sqlite.Text(v[0])
			source, _ := sqlite.Text(v[1])
			list = append(list, SourceStats{
				agentID, source, sqlite.Int(v[2]), sqlite.Int(v[3]) * logs.QuarterMs,
				(sqlite.Int(v[4]) + 1) * logs.QuarterMs,
			})
			return nil
		})
	})
	return list, err
}

const recordColumns = `u.key, u.model, u.input, u.output, u.reasoning, u.cache_read, u.cache_write,
	u.cache_write_1h, u.cost`

func readRecord(v []any) logs.Row {
	key, _ := sqlite.Text(v[0])
	model, _ := sqlite.Text(v[1])
	row := logs.Row{
		Key: key, Model: model, Input: sqlite.Int(v[2]), Output: sqlite.Int(v[3]),
		Reasoning: sqlite.IntOrNil(v[4]), CacheRead: sqlite.Int(v[5]), CacheWrite: sqlite.Int(v[6]),
		CacheWrite1h: sqlite.Int(v[7]),
	}
	if v[8] != nil {
		row.Cost = new(sqlite.Float(v[8]))
	}
	return row
}

// recorded reads Kettu's own rows whose key starts with `prefix:`, by the range of the primary key.
// `+source` keeps SQLite from taking the index on the source instead.
func recorded(db *sqlite.DB, prefix string, row func(logs.Row)) error {
	return db.Each(`
		SELECT `+recordColumns+` FROM usage u WHERE u.key >= ? AND u.key < ? AND +u.source = 'kettu'`,
		func(v []any) error {
			row(readRecord(v))
			return nil
		}, prefix+":", prefix+";")
}

// SessionTurns is the use of each turn Kettu recorded for a session, by the turn's entry id. With
// `turnIDs` it reads only those turns.
func (s *DB) SessionTurns(sessionID string, turnIDs *[]string) (map[string]*TurnUsage, error) {
	result := map[string]*TurnUsage{}
	if sessionID == "" {
		return result, nil
	}
	turns := map[string][]logs.Row{}
	prefix := "ob:" + sessionID
	collect := func(row logs.Row) {
		// The stored model tells where the id ends, since both may hold a colon.
		rest, starts := strings.CutPrefix(row.Key, prefix+":")
		if id, ends := strings.CutSuffix(rest, ":"+row.Model); starts && ends && id != "" {
			turns[id] = append(turns[id], row)
		}
	}
	err := s.guard(func(db *sqlite.DB) error {
		if turnIDs == nil {
			return recorded(db, prefix, collect)
		}
		read := map[string]bool{"": true}
		for _, id := range *turnIDs {
			if read[id] {
				continue
			}
			read[id] = true
			if err := recorded(db, prefix+":"+id, func(row logs.Row) {
				// The range of `a` also holds the turn `a:b`.
				if row.Key == prefix+":"+id+":"+row.Model {
					collect(row)
				}
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	for id, rows := range turns {
		if usage := turnUsage(rows); usage != nil {
			result[id] = usage
		}
	}
	return result, nil
}

// SubagentTurn is the use Kettu recorded for a subagent's session, or nil.
func (s *DB) SubagentTurn(agentID, sessionID string) (*TurnUsage, error) {
	name := js.Lower(js.Trim(sessionID))
	if agentID == "" || name == "" {
		return nil, nil
	}
	var rows []logs.Row
	err := s.guard(func(db *sqlite.DB) error {
		return recorded(db, "ob-sub:"+agentID+":"+name, func(row logs.Row) { rows = append(rows, row) })
	})
	if err != nil {
		return nil, err
	}
	return turnUsage(rows), nil
}

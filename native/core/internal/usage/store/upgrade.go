package store

import (
	"fmt"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/agy"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/guess"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// upgrade brings an older file to SchemaVersion in one transaction.
func upgrade(db *sqlite.DB, from int64) error {
	steps := []struct {
		upTo int64
		run  func(db *sqlite.DB) error
	}{
		{1, script(upgrade1 + kettuBuckets3)},
		{2, script(upgrade2 + kettuBuckets3)},
		{3, func(db *sqlite.DB) error {
			has, err := hasColumn(db, "usage", "cost")
			if err != nil || has {
				return err
			}
			return db.Script(upgrade3)
		}},
		{4, resolvePlaceholders},
		{5, moveAddedAccounts},
		{7, dropGateway},
		{8, readTotalsAgain},
		{9, countModelTurns},
		{10, markUnknown},
	}
	return db.Transaction(func() error {
		for _, step := range steps {
			if from > step.upTo {
				continue
			}
			if err := step.run(db); err != nil {
				return fmt.Errorf("upgrading the database from version %d: %w", step.upTo, err)
			}
		}
		return db.Script(fmt.Sprintf("PRAGMA user_version = %d", SchemaVersion))
	})
}

func script(text string) func(db *sqlite.DB) error {
	return func(db *sqlite.DB) error { return db.Script(text) }
}

func hasColumn(db *sqlite.DB, table, column string) (bool, error) {
	found, err := db.Value("SELECT 1 FROM pragma_table_info(?) WHERE name = ?", table, column)
	return found != nil, err
}

func addColumn(db *sqlite.DB, table, column string) error {
	has, err := hasColumn(db, table, column)
	if err != nil || has {
		return err
	}
	return db.Script("ALTER TABLE " + table + " ADD COLUMN " + column + " INTEGER NOT NULL DEFAULT 0")
}

const readAgain = "DELETE FROM cursors WHERE agent_id = '%[1]s' OR agent_id LIKE '%[1]s~%%'"

// sumAgain works out the buckets of these agents' logs from their rows.
func sumAgain(db *sqlite.DB, agents map[string]bool, version int) error {
	const quarter = `CASE WHEN at >= 0 THEN CAST(at / 900000 AS INTEGER)
		ELSE CAST((at - 899999) / 900000 AS INTEGER) END`
	// From version 11 on, a row whose usage is unknown counts for none of the sums.
	columns, reported := "", "cost IS NULL"
	sum := func(value string) string { return "SUM(" + value + ")" }
	extra := ""
	if version >= 11 {
		columns, reported = ", model_turns, unknown_requests", "usage_unknown = 1 OR cost IS NULL"
		sum = func(value string) string {
			return "SUM(CASE WHEN usage_unknown = 1 THEN 0 ELSE " + value + " END)"
		}
		extra = ", " + sum("model_turn") + ", SUM(CASE WHEN usage_unknown = 1 THEN 1 ELSE 0 END)"
	}
	insert := `
		INSERT INTO buckets (quarter, source, agent_id, model, project, reported, rows, input, output,
			reasoning, cache_read, cache_write, cache_write_1h, turns, cost` + columns + `)
		SELECT ` + quarter + `, source, agent_id, model, COALESCE(project, ''),
			CASE WHEN ` + reported + ` THEN 0 ELSE 1 END,
			` + strings.Join([]string{
		sum("1"), sum("input"), sum("output"), sum("COALESCE(reasoning, 0)"), sum("cache_read"),
		sum("cache_write"), sum("cache_write_1h"), sum("turn"), sum("COALESCE(cost, 0)"),
	}, ", ") + extra + `
		FROM usage WHERE source = 'log' AND agent_id = ?
		GROUP BY ` + quarter + `, source, agent_id, model, COALESCE(project, ''),
			CASE WHEN ` + reported + ` THEN 0 ELSE 1 END`
	for agentID := range agents {
		if _, err := db.Exec("DELETE FROM buckets WHERE source = 'log' AND agent_id = ?", agentID); err != nil {
			return err
		}
		if _, err := db.Exec(insert, agentID); err != nil {
			return err
		}
	}
	return nil
}

// resolvePlaceholders brings version 4 to 5. Rows of Antigravity's logs could keep a placeholder
// for their model; those a list or a neighbor of the same session tells are named, and the logs
// that are still there are read once more.
func resolvePlaceholders(db *sqlite.DB) error {
	const isPlaceholder = "LOWER(model) LIKE 'model_placeholder_%'"
	type unnamed struct {
		key, agentID, sessionID, model string
		at                             int64
	}
	var found []unnamed
	if err := db.Each(`
		SELECT key, agent_id, session_id, model, at FROM usage WHERE source = 'log' AND `+isPlaceholder,
		func(v []any) error {
			text := func(i int) string { t, _ := sqlite.Text(v[i]); return t }
			row := unnamed{text(0), text(1), text(2), text(3), sqlite.Int(v[4])}
			if row.key != "" && row.agentID != "" && agy.IsPlaceholder(row.model) {
				found = append(found, row)
			}
			return nil
		}); err != nil {
		return err
	}
	agents := map[string]bool{}
	name := func(row unnamed, model string) error {
		agents[row.agentID] = true
		_, err := db.Exec("UPDATE usage SET model = ? WHERE key = ?", model, row.key)
		return err
	}
	var rest []unnamed
	for _, row := range found {
		if known := agy.Resolve(agy.Names{Model: row.model}); known != "" && !agy.IsPlaceholder(known) {
			if known = logs.NormalizeModel(known); known != "" && !agy.IsPlaceholder(known) {
				if err := name(row, known); err != nil {
					return err
				}
				continue
			}
		}
		if row.sessionID != "" {
			rest = append(rest, row)
		}
	}
	neighbor := func(row unnamed, order string) (string, error) {
		value, err := db.Value(`
			SELECT model FROM usage
			WHERE source = 'log' AND agent_id = ? AND session_id = ?
				AND model != '' AND LOWER(model) NOT LIKE 'model_placeholder_%'
				AND at `+order+` LIMIT 1`, row.agentID, row.sessionID, row.at)
		model, _ := sqlite.Text(value)
		return model, err
	}
	for _, row := range rest {
		model, err := neighbor(row, "<= ? ORDER BY at DESC, key DESC")
		if err == nil && model == "" {
			model, err = neighbor(row, "> ? ORDER BY at ASC, key ASC")
		}
		if err != nil {
			return err
		}
		if model != "" && !agy.IsPlaceholder(model) {
			if err := name(row, model); err != nil {
				return err
			}
		}
	}
	if err := sumAgain(db, agents, 5); err != nil {
		return err
	}
	return db.Script(fmt.Sprintf(readAgain, "antigravity"))
}

// moveAddedAccounts brings version 5 to 6. It stored the logs of added Antigravity accounts under
// the main one, which counted their use twice. Kettu's record tells whose a session is.
func moveAddedAccounts(db *sqlite.DB) error {
	type move struct{ sessionID, agentID string }
	var moves []move
	if err := db.Each(`
		SELECT LOWER(k.session_id), MIN(k.agent_id)
		FROM usage k
		WHERE k.source = 'kettu'
			AND k.agent_id LIKE 'antigravity~%'
			AND k.session_id IS NOT NULL
			AND k.session_id != ''
			AND EXISTS (
				SELECT 1 FROM usage l
				WHERE l.source = 'log' AND l.agent_id = 'antigravity' AND LOWER(l.session_id) = LOWER(k.session_id)
			)
		GROUP BY LOWER(k.session_id)
		HAVING COUNT(DISTINCT k.agent_id) = 1`, func(v []any) error {
		sessionID, _ := sqlite.Text(v[0])
		agentID, _ := sqlite.Text(v[1])
		if sessionID != "" && agentID != "" {
			moves = append(moves, move{sessionID, agentID})
		}
		return nil
	}); err != nil {
		return err
	}
	agents := map[string]bool{}
	for _, move := range moves {
		if _, err := db.Exec(`
			UPDATE usage SET agent_id = ?
			WHERE source = 'log' AND agent_id = 'antigravity' AND LOWER(session_id) = ?`,
			move.agentID, move.sessionID); err != nil {
			return err
		}
		agents["antigravity"], agents[move.agentID] = true, true
	}
	if err := sumAgain(db, agents, 6); err != nil {
		return err
	}
	return db.Script(fmt.Sprintf(readAgain, "antigravity"))
}

// dropGateway brings version 7 to 8.
func dropGateway(db *sqlite.DB) error {
	table, err := db.Value("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gateway_requests'")
	if err != nil {
		return err
	}
	kept := table != nil
	for _, column := range [][2]string{
		{"usage", "provider"}, {"usage", "response_id"}, {"usage", "matched_gateway"}, {"buckets", "provider"},
	} {
		has, err := hasColumn(db, column[0], column[1])
		if err != nil {
			return err
		}
		kept = kept || has
	}
	if !kept {
		return nil
	}
	return db.Script(upgrade7)
}

// readTotalsAgain brings version 8 to 9, which reads Claude Code's running totals: its logs are read
// again from their start. The rows stay, since a session's log may be gone by now.
func readTotalsAgain(db *sqlite.DB) error {
	return db.Script(gapSchema + ";" + fmt.Sprintf(readAgain, "claude-code") + `;
		INSERT OR IGNORE INTO unsettled (session_id, agent_id)
			SELECT session_id, MIN(agent_id) FROM usage
			WHERE source = 'kettu' AND session_id IS NOT NULL
				AND (agent_id = 'claude-code' OR agent_id LIKE 'claude-code~%')
			GROUP BY session_id`)
}

// countModelTurns brings version 9 to 10, which counts a turn for every model it used, not only the
// first one reported. The rows of a turn share the start of their key, so the turns already recorded
// are filled in; a row whose key does not tell its turn keeps what it had.
func countModelTurns(db *sqlite.DB) error {
	if err := addColumn(db, "usage", "model_turn"); err != nil {
		return err
	}
	if err := addColumn(db, "buckets", "model_turns"); err != nil {
		return err
	}
	if err := db.Script(`
		UPDATE usage SET model_turn = turn WHERE turn <> 0;
		UPDATE buckets SET model_turns = turns WHERE turns <> 0`); err != nil {
		return err
	}
	type recorded struct {
		key, turn, model, agentID, project string
		at, reported                       int64
	}
	var rows []recorded
	// What Kettu asked for itself has no turn, so its rows add up to none.
	if err := db.Each(`
		WITH recorded AS (
			SELECT *, substr(key, 1, length(key) - length(model)) AS turn_key FROM usage
			WHERE source = 'kettu' AND key GLOB 'ob:*'
				AND substr(key, length(key) - length(model)) = ':' || model
		)
		SELECT key, turn_key, model, agent_id, COALESCE(project, ''), at,
			CASE WHEN cost IS NULL THEN 0 ELSE 1 END
		FROM recorded
		WHERE turn_key IN (
			SELECT turn_key FROM recorded GROUP BY turn_key HAVING COUNT(*) > 1 AND SUM(turn) = 1
		)
		ORDER BY turn_key, turn DESC, key`, func(v []any) error {
		text := func(i int) string { t, _ := sqlite.Text(v[i]); return t }
		rows = append(rows, recorded{text(0), text(1), text(2), text(3), text(4), sqlite.Int(v[5]), sqlite.Int(v[6])})
		return nil
	}); err != nil {
		return err
	}
	models := map[string]bool{}
	for i, row := range rows {
		if i == 0 || row.turn != rows[i-1].turn {
			clear(models)
		}
		// Older rows may name one model in two ways. The first row is the one already counted.
		model := logs.CanonicalModel(row.model)
		if !models[model] && len(models) > 0 {
			if _, err := db.Exec("UPDATE usage SET model_turn = 1 WHERE key = ?", row.key); err != nil {
				return err
			}
			if _, err := db.Exec(`
				UPDATE buckets SET model_turns = model_turns + 1
				WHERE quarter = ? AND source = 'kettu' AND agent_id = ? AND model = ? AND project = ?
					AND reported = ?`,
				quarterOf(row.at), row.agentID, row.model, row.project, row.reported); err != nil {
				return err
			}
		}
		models[model] = true
	}
	return nil
}

// markUnknown brings version 10 to 11, which tells usage a gateway only guessed apart from every
// total. Claude Code's rows are looked at in place, so that history whose logs are gone is set right
// too, and the logs that are left are read again.
func markUnknown(db *sqlite.DB) error {
	if err := addColumn(db, "usage", "usage_unknown"); err != nil {
		return err
	}
	if err := addColumn(db, "buckets", "unknown_requests"); err != nil {
		return err
	}
	type group struct {
		agentID        string
		messages, gaps []guess.Request
	}
	var groups []*group
	at := map[[2]string]*group{}
	if err := db.Each(`
		SELECT key, agent_id, session_id, model, at, input, output, cache_read, cache_write, usage_unknown
		FROM usage
		WHERE `+claudeKeys+`
		ORDER BY agent_id, session_id, at, key`, func(v []any) error {
		text := func(i int) string { t, _ := sqlite.Text(v[i]); return t }
		id := [2]string{text(1), text(2)}
		if at[id] == nil {
			at[id] = &group{agentID: id[0]}
			groups = append(groups, at[id])
		}
		usage := guess.Request{
			Key: text(0), Model: text(3), At: sqlite.Int(v[4]), Input: sqlite.Int(v[5]),
			Output: sqlite.Int(v[6]), CacheRead: sqlite.Int(v[7]), CacheWrite: sqlite.Int(v[8]),
			Unknown: sqlite.Int(v[9]) == 1,
		}
		if strings.HasPrefix(usage.Key, gapPrefix) {
			at[id].gaps = append(at[id].gaps, usage)
		} else {
			at[id].messages = append(at[id].messages, usage)
		}
		return nil
	}); err != nil {
		return err
	}
	agents := map[string]bool{}
	mark := func(agentID, key string) error {
		agents[agentID] = true
		_, err := db.Exec("UPDATE usage SET usage_unknown = 1 WHERE key = ?", key)
		return err
	}
	for _, group := range groups {
		unknown := guess.Find(group.messages, true)
		for i := range group.messages {
			message := &group.messages[i]
			if !message.Unknown && unknown[message.Key] {
				if err := mark(group.agentID, message.Key); err != nil {
					return err
				}
				message.Unknown = true
			}
		}
		for _, gap := range group.gaps {
			tokens := parts{input: gap.Input, output: gap.Output, cacheRead: gap.CacheRead, cacheWrite: gap.CacheWrite}
			if gap.Unknown || !isUnknownGap(tokens, len(unknown) > 0, guess.Baseline(group.messages, gap.Model)) {
				continue
			}
			if err := mark(group.agentID, gap.Key); err != nil {
				return err
			}
		}
	}
	if err := sumAgain(db, agents, 11); err != nil {
		return err
	}
	return db.Script(fmt.Sprintf(readAgain, "claude-code") + `;
		INSERT OR IGNORE INTO unsettled (session_id, agent_id)
			SELECT session_id, MIN(agent_id) FROM usage
			WHERE session_id IS NOT NULL
				AND (agent_id = 'claude-code' OR agent_id LIKE 'claude-code~%')
			GROUP BY session_id`)
}

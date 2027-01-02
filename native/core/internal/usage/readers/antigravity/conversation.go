package antigravity

import (
	"cmp"
	"math"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/agy"
	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

// stateVersion 1 went past steps still waiting for their usage, so its databases are read again.
const stateVersion = 2

// conversationState is what reading a database carries from one scan to the next.
type conversationState struct {
	Version int64 `json:"v"`
	// LastStep is the last step before the first one still waiting for its usage.
	LastStep int64 `json:"lastStepIdx"`
	// StepCount counts the steps with metadata up to LastStep, and TotalSteps all of them.
	StepCount      int64   `json:"stepCount"`
	TotalSteps     int64   `json:"totalSteps"`
	LastGeneration int64   `json:"lastGenIdx"`
	Generations    int64   `json:"genCount"`
	LastModel      *string `json:"lastResolvedModel"`
	// Placeholders are the names found for placeholders, each with whether a response gave it.
	Placeholders map[string][2]any `json:"placeholders"`
	// Unresolved tells of steps without a model, or whose request was not written yet.
	Unresolved bool `json:"hasUnresolved"`
	// Inferred tells of steps that took the model of another one, which a name found later may correct.
	Inferred bool `json:"hasInferredSteps"`
	// Project is the folder the rows were stored with.
	Project *string `json:"project"`
}

func conversationStateOf(cursor *logs.Cursor) *conversationState {
	if cursor == nil || cursor.State == nil {
		return nil
	}
	state := js.ParseObject([]byte(*cursor.State))
	if version, _ := state["v"].Number(); version != stateVersion {
		return nil
	}
	known := &conversationState{
		Version: stateVersion, Placeholders: map[string][2]any{},
		Unresolved: state["hasUnresolved"].IsTrue(), Inferred: state["hasInferredSteps"].IsTrue(),
	}
	for name, into := range map[string]*int64{
		"lastStepIdx": &known.LastStep, "stepCount": &known.StepCount, "totalSteps": &known.TotalSteps,
		"lastGenIdx": &known.LastGeneration, "genCount": &known.Generations,
	} {
		n, ok := state[name].SafeInteger()
		if !ok {
			return nil
		}
		*into = n
	}
	if known.StepCount < 0 || known.Generations < 0 {
		return nil
	}
	if model, ok := state["lastResolvedModel"].String(); ok {
		known.LastModel = &model
	}
	if project, ok := state["project"].String(); ok {
		known.Project = &project
	}
	for placeholder, value := range state.Object("placeholders") {
		if pair := value.Array(); len(pair) == 2 && pair[1].IsBool() {
			if name, ok := pair[0].String(); ok {
				known.Placeholders[placeholder] = [2]any{name, pair[1].IsTrue()}
			}
		}
	}
	return known
}

// hadSteps tells whether a cursor of any version found steps, so that the session's usage comes from
// its database.
func hadSteps(cursor *logs.Cursor) bool {
	if cursor == nil || cursor.State == nil {
		return false
	}
	state := js.ParseObject([]byte(*cursor.State))
	steps := state["totalSteps"]
	if steps.IsNull() {
		steps = state["stepCount"]
	}
	n, _ := steps.Number()
	return n > 0
}

// placeholders are the names a conversation's own requests give for its models' placeholders.
type placeholders struct {
	names map[string]string
	// sure are those a response gave, which no other replaces.
	sure map[string]bool
}

// learn takes in what a request tells, and whether that is new.
func (p *placeholders) learn(g *agy.Generation) (changed bool) {
	asked := ""
	if g.Usage != nil {
		asked = g.Usage.Model
	}
	name := agy.Resolve(agy.Names{
		Response: g.Response, Model: cmp.Or(asked, g.Model), ExtraEnum: g.ModelEnum, Display: g.Display,
	})
	if !isResolved(name) {
		return false
	}
	sure := isResolved(g.Response)
	for _, placeholder := range []string{g.ModelEnum, g.Model, asked} {
		if !agy.IsPlaceholder(placeholder) {
			continue
		}
		key := strings.ToUpper(js.Trim(placeholder))
		known, ok := p.names[key]
		if ok && (!sure || p.sure[key]) {
			continue
		}
		changed = changed || known != name
		p.names[key] = name
		if sure {
			p.sure[key] = true
		}
	}
	return changed
}

// conversation is what one read of a session's database found.
type conversation struct {
	rows  []logs.Row
	state *conversationState
}

// readConversation reads the steps added since the last scan, or all of them when what was there
// before is not as it was left, so that both give the same rows.
func readConversation(item *pending, project *string) (*conversation, error) {
	if found, err := lookAt(item.File); err != nil || found == nil {
		return nil, cmp.Or(err, errNotReady)
	}
	db, err := sqlite.OpenReadOnly(item.File, shared.BusyWait)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	known := conversationStateOf(item.Cursor)
	if known != nil && !known.Unresolved && same(known.Project, project) {
		read, err := newPass(db, item, known).resume(project)
		if read != nil || err != nil {
			return read, err
		}
	}
	return newPass(db, item, nil).whole(project)
}

func same(a, b *string) bool { return a == b || (a != nil && b != nil && *a == *b) }

// pass is one read of a database.
type pass struct {
	db   *sqlite.DB
	item *pending
	// known is where the read goes on from; nil for one from the start.
	known        *conversationState
	placeholders placeholders
	// steps are those with usage, and progress how far all of them count as read.
	steps    []*agy.Step
	progress progress
	// generations are the requests read, by their index.
	generations map[int64]*agy.Generation
}

func newPass(db *sqlite.DB, item *pending, known *conversationState) *pass {
	p := &pass{
		db: db, item: item, known: known, generations: map[int64]*agy.Generation{},
		placeholders: placeholders{map[string]string{}, map[string]bool{}},
		progress:     progress{session: item.session, writtenAt: item.Stamp.MtimeNs / 1_000_000, at: mark{index: -1}},
	}
	if known != nil {
		p.progress.at = mark{index: known.LastStep, count: known.StepCount}
		for placeholder, value := range known.Placeholders {
			p.placeholders.names[placeholder] = value[0].(string)
			p.placeholders.sure[placeholder] = value[1].(bool)
		}
	}
	return p
}

// extent counts the rows of a table and finds the last index, -1 when there are none.
func (p *pass) extent(table string) (count, last int64, err error) {
	err = p.db.Each("SELECT COUNT(*), MAX(idx) FROM "+table, func(row []any) error {
		count, last = sqlite.Int(row[0]), -1
		if row[1] != nil {
			last = sqlite.Int(row[1])
		}
		return nil
	})
	return count, last, err
}

// resume reads what was added; nil when the database has to be read from its start.
func (p *pass) resume(project *string) (*conversation, error) {
	known := p.known
	steps, lastStep, err := p.extent("steps WHERE metadata IS NOT NULL")
	if err != nil {
		return nil, err
	}
	generations, lastGeneration, err := p.extent("gen_metadata")
	if err != nil {
		generations, lastGeneration = 0, -1 // An old database has no such table.
	}
	switch {
	case steps < known.StepCount, lastStep < known.LastStep,
		generations < known.Generations, lastGeneration < known.LastGeneration:
		return nil, nil
	case steps == known.StepCount && lastStep == known.LastStep &&
		generations == known.Generations && lastGeneration == known.LastGeneration:
		return &conversation{state: known}, nil
	}
	if generations > known.Generations {
		added, _, renamed, err := p.readGenerations(known.LastGeneration + 1)
		if err != nil {
			return nil, err
		}
		if added != generations-known.Generations || (renamed && known.Inferred) {
			return nil, nil
		}
	} else if lastGeneration != known.LastGeneration {
		return nil, nil
	}
	added := int64(0)
	if steps > known.StepCount {
		if added, err = p.readSteps(known.LastStep + 1); err != nil {
			return nil, err
		}
	}
	if added != steps-known.StepCount || (added == 0 && lastStep != known.LastStep) {
		return nil, nil
	}
	if generations > 0 {
		if err := p.readEarlier(lastGeneration); err != nil {
			return nil, err
		}
	}
	return p.finish(project, steps, generations, lastGeneration), nil
}

func (p *pass) whole(project *string) (*conversation, error) {
	// An old database has no such table, and the steps say enough without it.
	generations, lastGeneration, _, _ := p.readGenerations(math.MinInt64)
	steps, err := p.readSteps(math.MinInt64)
	if err != nil {
		return nil, err
	}
	return p.finish(project, steps, generations, lastGeneration), nil
}

// readGenerations reads the requests from an index on, and tells whether they gave new names.
func (p *pass) readGenerations(from int64) (count, last int64, renamed bool, err error) {
	last = -1
	err = p.db.Each("SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx", func(row []any) error {
		index := sqlite.Int(row[0])
		count++
		last = max(last, index)
		if g := decodeGeneration(row[1]); g != nil {
			p.generations[index] = g
			renamed = p.placeholders.learn(g) || renamed
		}
		return nil
	}, from)
	return count, last, renamed, err
}

func decodeGeneration(value any) *agy.Generation {
	data, _ := value.([]byte)
	return agy.DecodeGeneration(data)
}

// readSteps reads the steps with metadata from an index on.
func (p *pass) readSteps(from int64) (count int64, err error) {
	const query = "SELECT idx, step_type, metadata FROM steps WHERE idx >= ? AND metadata IS NOT NULL ORDER BY idx"
	err = p.db.Each(query, func(row []any) error {
		count++
		index := sqlite.Int(row[0])
		var step *agy.Step
		if row[2] != "" {
			metadata, _ := row[2].([]byte)
			step = agy.DecodeStep(metadata, index)
		}
		if p.progress.pass(index, sqlite.Int(row[1]), step) {
			p.steps = append(p.steps, step)
		}
		return nil
	}, from)
	return count, err
}

// readEarlier reads the requests of the new steps that were there before.
func (p *pass) readEarlier(last int64) error {
	looked := map[int64]bool{}
	for _, step := range p.steps {
		index := step.Generation
		if p.generations[index] != nil || looked[index] || index > last {
			continue
		}
		looked[index] = true
		err := p.db.Each("SELECT data FROM gen_metadata WHERE idx = ?", func(row []any) error {
			if g := decodeGeneration(row[0]); g != nil {
				p.generations[index] = g
			}
			return nil
		}, index)
		if err != nil {
			return err
		}
	}
	return nil
}

// finish makes the rows of the steps read and the state to go on from.
func (p *pass) finish(project *string, steps, generations, lastGeneration int64) *conversation {
	resume := p.progress.resume()
	next := &conversationState{
		Version: stateVersion, LastStep: resume.index, StepCount: resume.count, TotalSteps: steps,
		LastGeneration: lastGeneration, Generations: generations, Placeholders: map[string][2]any{}, Project: project,
	}
	for placeholder, name := range p.placeholders.names {
		next.Placeholders[placeholder] = [2]any{name, p.placeholders.sure[placeholder]}
	}
	rows := make([]logs.Row, len(p.steps))
	for i, step := range p.steps {
		names := agy.Names{Model: cmp.Or(step.Usage.Model, step.Model), Placeholders: p.placeholders.names}
		if g := p.generations[step.Generation]; g.IsOf(step) {
			names.Response, names.ExtraEnum, names.Display = g.Response, g.ModelEnum, g.Display
			names.Model = cmp.Or(names.Model, g.Model)
		}
		rows[i] = logs.Row{
			Key: rowKey(p.item.session, strconv.FormatInt(step.Index, 10)), Source: "log", AgentID: p.item.agentID,
			SessionID: &p.item.session, Project: project, Model: logs.NormalizeModel(agy.Resolve(names)),
			At: step.EndedAt(p.progress.writtenAt),
			// The output already includes what the model thought.
			Input: int64(step.Usage.Input), Output: int64(step.Usage.Output), CacheRead: int64(step.Usage.CacheRead),
		}
		next.Unresolved = next.Unresolved || (step.HasGeneration && step.Generation > lastGeneration)
	}
	var before *string
	if p.known != nil {
		before, next.Inferred = p.known.LastModel, p.known.Inferred
	}
	last, unresolved, inferred := fillModels(rows, before, resume.used)
	if last == nil {
		last = before
	}
	next.LastModel = last
	next.Unresolved = next.Unresolved || unresolved
	next.Inferred = next.Inferred || inferred
	return &conversation{rows, next}
}

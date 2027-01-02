package threads

import (
	"encoding/json/v2"
	"strings"
	"unicode/utf8"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// Message is an entry of a thread that a search may find.
type Message struct {
	Pos int64
	ID  string
	// User tells the user's messages from what the agent wrote and did.
	User bool
	// Written is set for what the user and the agent wrote, without the cards.
	Written bool
	// Everywhere is set for what a search of all sessions looks through; the rest, tool calls and
	// thoughts, is found in its own session only.
	Everywhere bool
	Text       string
}

const (
	// mostOfTool is how many UTF-16 units are kept of a tool call, which may hold a whole file.
	mostOfTool = 4096
	// mostOfWorkflow is how many are of a workflow's card.
	mostOfWorkflow = 65536
	// deepest is how far into the JSON of a call its strings are looked for.
	deepest = 6
)

type (
	entry struct {
		Kind       js.Value                `json:"kind"`
		ID         js.Value                `json:"id"`
		Markdown   js.Value                `json:"markdown"`
		Content    js.ListOf[part]         `json:"content"`
		Approval   js.Value                `json:"approval"`
		Kettu      js.Value                `json:"kettu"`
		Title      js.Value                `json:"title"`
		Fallback   js.Value                `json:"fallbackMarkdown"`
		Submission js.ObjectOf[submission] `json:"submission"`
		Answer     js.ObjectOf[answer]     `json:"answer"`

		Status      js.Value                 `json:"status"`
		Label       js.Value                 `json:"label"`
		Description js.Value                 `json:"description"`
		Input       js.Value                 `json:"rawInput"`
		Structured  js.Value                 `json:"structured"`
		Locations   js.ListOf[location]      `json:"locations"`
		PlanVersion js.Value                 `json:"planVersion"`
		Question    js.Value                 `json:"question"`
		Elicitation js.Value                 `json:"elicitation"`
		Permission  js.ObjectOf[permission]  `json:"permission"`
		Result      js.ObjectOf[permissible] `json:"permissionResult"`
	}
	part struct {
		Type     js.Value         `json:"type"`
		Text     js.Value         `json:"text"`
		Markdown js.Value         `json:"markdown"`
		Ref      js.ObjectOf[ref] `json:"ref"`
		Path     js.Value         `json:"path"`
		Old      js.Value         `json:"oldText"`
		New      js.Value         `json:"newText"`
		OldStart js.Value         `json:"oldStart"`
		NewStart js.Value         `json:"newStart"`
		Hunks    js.ListOf[hunk]  `json:"hunks"`
	}
	hunk struct {
		Old js.Value `json:"oldText"`
		New js.Value `json:"newText"`
	}
	ref struct {
		Kind       js.Value           `json:"kind"`
		Name       js.Value           `json:"name"`
		URI        js.Value           `json:"uri"`
		Label      js.Value           `json:"label"`
		Attachment js.ObjectOf[named] `json:"attachment"`
	}
	named struct {
		Name js.Value `json:"name"`
	}
	submission struct {
		Summary js.Value `json:"summary"`
	}
	answer struct {
		Note js.Value `json:"note"`
	}
	location struct {
		Path js.Value `json:"path"`
	}

	permission struct {
		Plan        js.Value            `json:"plan"`
		Questions   js.Value            `json:"questions"`
		Elicitation js.Value            `json:"elicitation"`
		Options     js.Value            `json:"options"`
		Reason      js.Value            `json:"reason"`
		Review      js.ObjectOf[review] `json:"autoReview"`
	}
	review struct {
		Trigger js.ObjectOf[trigger] `json:"trigger"`
	}
	trigger struct {
		Detail js.Value `json:"detail"`
	}

	permissible struct {
		Questions js.Value `json:"questions"`
		Fields    js.Value `json:"fields"`
		Name      js.Value `json:"name"`
		Note      js.Value `json:"note"`
	}
)

// read takes from a stored entry what src/agent-host/search/messages.ts takes; ok is false when it
// holds no text to find.
func read(pos int64, stored []byte) (m Message, ok bool) {
	var e entry
	if json.Unmarshal(stored, &e, js.Lenient) != nil {
		return m, false
	}
	m.Pos = pos
	if m.ID, ok = e.ID.String(); !ok || m.ID == "" {
		return m, false
	}
	m.Everywhere = true
	switch kind, _ := e.Kind.String(); kind {
	case "user":
		m.User, m.Written = true, true
		if !truthy(e.Approval) && !truthy(e.Kettu) {
			m.Text = userText(e.Content)
		}
	case "agent":
		m.Written = true
		m.Text = trimmed(e.Markdown)
	case "thought":
		m.Everywhere = false
		m.Text = trimmed(e.Markdown)
	case "genui":
		var summary js.Value
		if e.Submission.It != nil {
			summary = e.Submission.It.Summary
		}
		m.Text = lines(e.Title, e.Fallback, summary)
	case "decision":
		var note js.Value
		if e.Answer.It != nil {
			note = e.Answer.It.Note
		}
		m.Text = lines(e.Title, e.Fallback, note)
	case "tool":
		m.Text, m.Everywhere = e.toolText()
	}
	return m, m.Text != ""
}

func text(v js.Value) string { s, _ := v.String(); return s }

func trimmed(v js.Value) string { return js.Trim(text(v)) }

func lines(values ...js.Value) string {
	var all []string
	for _, v := range values {
		if s := trimmed(v); s != "" {
			all = append(all, s)
		}
	}
	return strings.Join(all, "\n")
}

func truthy(v js.Value) bool {
	if n, ok := v.Number(); ok {
		return n != 0
	}
	if s, ok := v.String(); ok {
		return s != ""
	}
	return v.IsTrue() || v.IsObject() || v.IsArray()
}

// userText joins the text of a message without what earlier versions put ahead of it for a Bot.
func userText(content []*part) string {
	var all []string
	for _, p := range content {
		if p == nil || text(p.Type) != "text" {
			continue
		}
		written := text(p.Text)
		without := WithoutBotContext(written)
		if without != "" || written == "" {
			all = append(all, without)
		}
	}
	return js.Trim(strings.Join(all, "\n"))
}

// WithoutBotContext takes off what earlier versions of the app put ahead of a message for a Bot.
func WithoutBotContext(written string) string {
	const begin, end = "<kettu-bot-context>", "</kettu-bot-context>"
	rest := written
	for {
		inside, ok := strings.CutPrefix(strings.TrimLeftFunc(rest, js.IsSpace), begin)
		if !ok {
			break
		}
		_, after, ok := strings.Cut(inside, end)
		if !ok {
			break
		}
		rest = afterBlankLines(after)
	}
	if rest != written && js.Trim(rest) == "" {
		return ""
	}
	return rest
}

// afterBlankLines takes off the rest of the line and the empty ones that follow, or, when more is
// written on the line, the space before that.
func afterBlankLines(s string) string {
	rest := s
	for {
		line := strings.TrimLeft(rest, " \t")
		next, ok := strings.CutPrefix(strings.TrimPrefix(line, "\r"), "\n")
		if !ok {
			break
		}
		rest = next
	}
	if len(rest) == len(s) {
		return strings.TrimLeft(s, " \t")
	}
	return rest
}

// collector joins the texts of a tool call, each once, up to a limit.
type collector struct {
	out   strings.Builder
	parts int
	seen  map[string]bool
	// total is the length so far in UTF-16 units; limit is where it ends, 0 for nowhere.
	total, limit int
}

func collect(limit int) *collector { return &collector{limit: limit, seen: map[string]bool{}} }

func (c *collector) full() bool { return c.limit > 0 && c.total >= c.limit }

// left is how much fits in after a line break.
func (c *collector) left() int {
	if c.parts > 0 {
		return c.limit - c.total - 1
	}
	return c.limit - c.total
}

func (c *collector) add(values ...js.Value) {
	for _, v := range values {
		c.push(text(v))
	}
}

func (c *collector) push(s string) {
	if s = js.Trim(s); s == "" || c.seen[s] {
		return
	}
	units := -1
	if c.limit > 0 {
		left := c.left()
		if left <= 0 {
			return
		}
		s, units = cut(s, left)
	}
	if units < 0 {
		units = unitsOf(s)
	}
	c.seen[s] = true
	if c.parts > 0 {
		c.out.WriteByte('\n')
		c.total++
	}
	c.out.WriteString(s)
	c.total += units
	c.parts++
}

// cut keeps the first `most` UTF-16 units of a text and counts them. Half of a character that
// takes two is stored as U+FFFD.
func cut(s string, most int) (string, int) {
	if len(s) <= most && isASCII(s) {
		return s, len(s)
	}
	units := 0
	for at, r := range s {
		if units == most {
			return s[:at], units
		}
		if r > 0xffff {
			if units++; units == most {
				return s[:at] + "\ufffd", units
			}
		}
		units++
	}
	return s, units
}

func unitsOf(s string) int {
	n := 0
	for i := range len(s) {
		if c := s[i]; c < 0x80 || c >= 0xc0 {
			n++
			if c >= 0xf0 {
				n++
			}
		}
	}
	return n
}

func isASCII(s string) bool {
	for i := range len(s) {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

// structured adds the strings anywhere in a value.
func (c *collector) structured(v js.Value, depth int) {
	if depth > deepest || c.full() {
		return
	}
	switch {
	case v.IsString():
		c.push(text(v))
	case v.IsArray():
		for _, item := range v.Array() {
			c.structured(item, depth+1)
		}
	case v.IsObject():
		for _, member := range v.Members() {
			c.structured(member.Value, depth+1)
		}
	}
}

// input adds what a call was given: the strings of its JSON, or a command as it is.
func (c *collector) input(v js.Value) {
	given := trimmed(v)
	if given == "" {
		return
	}
	if given[0] == '{' || given[0] == '[' {
		if value, err := js.Parse([]byte(given)); err == nil {
			before := c.parts
			c.structured(value, 0)
			if c.parts > before {
				return
			}
		}
	}
	c.push(given)
}

func (c *collector) content(parts []*part, withEdits bool) {
	for _, p := range parts {
		if c.full() {
			return
		}
		if p == nil {
			continue
		}
		switch text(p.Type) {
		case "markdown":
			c.add(p.Markdown)
		case "diff":
			if withEdits || p.Old.IsNull() {
				c.diff(p)
			}
		case "ref":
			if p.Ref.It != nil {
				c.push(p.Ref.It.text())
			}
		}
	}
}

func (r *ref) text() string {
	switch text(r.Kind) {
	case "link":
		name, uri := text(r.Name), text(r.URI)
		if name != "" && name != uri {
			return name + "\n" + uri
		}
		return uri
	case "attachment":
		if r.Attachment.It != nil {
			return text(r.Attachment.It.Name)
		}
	case "terminal", "page", "device", "plugin", "audio", "video":
		return text(r.Name)
	case "unsupported":
		return text(r.Label)
	}
	return ""
}

// toolText is the text of a tool call, and whether it is shown as a card of its own, which a search
// of all sessions finds.
func (e *entry) toolText() (found string, card bool) {
	asked := e.Permission.It
	if asked == nil {
		asked = &permission{}
	}
	result := e.Result.It
	if result == nil {
		result = &permissible{}
	}
	c := collect(0)
	title, input := text(e.Title), text(e.Input)
	switch {
	case e.PlanVersion.Exists() || asked.Plan.Exists():
		c.add(asked.Plan.Object()["markdown"])
		for _, p := range e.Content {
			if p != nil && text(p.Type) == "markdown" {
				c.add(p.Markdown)
			}
		}
		c.add(result.Note)
		if c.parts == 0 {
			c.push(title)
		}
	case e.Question.Exists() || asked.Questions.Exists() || result.Questions.Exists():
		c.add(e.Question)
		switch {
		case !asked.Questions.IsNull():
			for _, question := range asked.Questions.Array() {
				q := question.Object()
				c.add(q["header"], q["question"])
				for _, option := range q["options"].Array() {
					o := option.Object()
					c.add(o["label"], o["description"])
				}
			}
		case e.Question.Exists():
			for _, option := range asked.Options.Array() {
				o := option.Object()
				c.add(o["name"], o["description"])
			}
		}
		for _, answered := range result.Questions.Array() {
			a := answered.Object()
			c.add(a["question"], a["answer"])
		}
		c.add(result.Name, result.Note)
	case e.Elicitation.Exists() || asked.Elicitation.Exists():
		if form := asked.Elicitation.Object(); form != nil {
			c.add(form["server"], form["message"])
			if text(form["kind"]) == "url" {
				c.add(form["url"])
			} else {
				for _, field := range form["fields"].Array() {
					f := field.Object()
					c.add(f["title"], f["description"])
					if kind := text(f["type"]); kind == "choice" || kind == "choices" {
						for _, choice := range f["choices"].Array() {
							c.add(choice.Object()["label"])
						}
					}
				}
			}
		}
		kept := e.Elicitation.Object()
		c.add(kept["server"], kept["url"])
		for _, field := range result.Fields.Array() {
			f := field.Object()
			c.add(f["title"], f["value"])
		}
	case IsWorkflowCall(title, input):
		c = collect(mostOfWorkflow)
		c.structured(e.Structured, 0)
		c.content(e.Content, true)
		c.input(e.Input)
		if c.parts == 0 {
			c.push(title)
		}
	default:
		return e.ordinaryText(asked, result), false
	}
	return c.out.String(), true
}

func (e *entry) ordinaryText(asked *permission, result *permissible) string {
	if text(e.Status) == "completed" && writesArtifact(text(e.Title)) {
		return ""
	}
	c := collect(mostOfTool)
	c.add(e.Title, e.Label, e.Description, asked.Reason)
	if review := asked.Review.It; review != nil && review.Trigger.It != nil {
		c.add(review.Trigger.It.Detail)
	}
	for _, at := range e.Locations {
		if at != nil {
			c.add(at.Path)
		}
	}
	for _, p := range e.Content {
		if p != nil && text(p.Type) == "diff" {
			c.add(p.Path)
		}
	}
	// What an edit changed comes before the input, which may hold the whole file.
	for _, p := range e.Content {
		if c.full() {
			break
		}
		if p != nil && text(p.Type) == "diff" && !p.Old.IsNull() {
			c.diff(p)
		}
	}
	c.input(e.Input)
	c.content(e.Content, false)
	c.add(result.Note)
	return c.out.String()
}

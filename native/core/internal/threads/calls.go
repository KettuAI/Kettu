package threads

import (
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// ours is the name agents know Kettu's own MCP service by.
const ours = "kettu"

// call is the MCP tool a tool call runs, read from its title as each agent writes it.
type call struct {
	server, tool string
	// direct is unset when a script of the agent called the tool.
	direct bool
}

// callOf reads what src/shared/mcp-call.ts reads from a title; ok is false when it names no tool.
func callOf(title string) (c call, ok bool) {
	name := js.Trim(title)
	if rest, found := strings.CutPrefix(name, "mcp__"); found && !strings.ContainsFunc(rest, js.IsSpace) {
		for i := 1; i+2 < len(rest); i++ {
			if rest[i:i+2] == "__" {
				return call{rest[:i], rest[i+2:], true}, true
			}
		}
	}
	rest, found := strings.CutPrefix(name, ours)
	if !found || rest == "" {
		return call{}, false
	}
	after := strings.TrimLeftFunc(rest, js.IsSpace)
	for _, colon := range []string{":", "："} {
		if tool, found := strings.CutPrefix(after, colon); found {
			if tool = strings.TrimLeftFunc(tool, js.IsSpace); isToolName(tool) {
				return call{ours, tool, true}, true
			}
		}
	}
	if (rest[0] == '_' || rest[0] == '.' || rest[0] == '/') && isToolName(rest[1:]) {
		return call{ours, rest[1:], rest[0] != '.'}, true
	}
	return call{}, false
}

func isToolName(name string) bool {
	for i := range len(name) {
		c := name[i]
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '_' {
			return false
		}
	}
	return name != ""
}

func isWorkflowTool(name string) bool {
	switch name {
	case "suggest_workflow", "create_workflow", "report_step", "pick_step_agents":
		return true
	}
	return false
}

// writesArtifact tells whether a call changes an artifact, whose own card then shows it.
func writesArtifact(title string) bool {
	tool := js.Trim(title)
	if c, ok := callOf(title); ok {
		if c.server != ours || !c.direct {
			return false
		}
		tool = c.tool
	}
	switch tool {
	case "create_artifact", "create_artifact_from_type", "update_artifact", "delete_artifact", "restore_artifact_version":
		return true
	}
	return false
}

// IsWorkflowCall tells whether a call is drawn as a workflow's card.
func IsWorkflowCall(title, input string) bool {
	name := js.Trim(title)
	if titleIsWorkflow(name) {
		return true
	}
	const gateway = "call_kettu_tool"
	if c, ok := callOf(name); ok {
		if c.server != ours || c.tool != gateway {
			return false
		}
	} else if name != "mcp_kettu_"+gateway && name != gateway {
		return false
	}
	asked := objectIn(input)
	if asked == nil {
		return false
	}
	if server := asked["server"]; !server.IsNull() {
		text, ok := server.String()
		if text = js.Trim(text); !ok || text != "" && text != ours {
			return false
		}
	}
	tool, ok := asked["tool"].String()
	if !ok {
		return false
	}
	// Without arguments it only asks what the tool does.
	with := asked["arguments"]
	if text, isText := with.String(); isText {
		if objectIn(text) == nil {
			return false
		}
	} else if !with.IsObject() {
		return false
	}
	return isWorkflowTool(js.Trim(tool))
}

func objectIn(text string) js.Object {
	if text = js.Trim(text); !strings.HasPrefix(text, "{") {
		return nil
	}
	value, err := js.Parse([]byte(text))
	if err != nil {
		return nil
	}
	return value.Object()
}

func titleIsWorkflow(name string) bool {
	if c, ok := callOf(name); ok {
		return c.server == ours && isWorkflowTool(c.tool)
	}
	all, last := true, false
	for part := range strings.SplitSeq(name, ",") {
		c, ok := callOf(part)
		if !ok {
			all = false
			break
		}
		last = last || c.server == ours && isWorkflowTool(c.tool)
	}
	if all {
		return last
	}
	if tool, ok := strings.CutPrefix(name, "mcp_kettu_"); ok {
		return isWorkflowTool(tool)
	}
	return shellRunsWorkflow(name) || isWorkflowTool(name)
}

// shellRunsWorkflow reads a title such as `$ mcp__kettu_suggest_workflow …`, as an agent writes it
// that calls its tools through a shell.
func shellRunsWorkflow(name string) bool {
	rest, ok := strings.CutPrefix(name, "$")
	if !ok || rest == strings.TrimLeftFunc(rest, js.IsSpace) {
		return false
	}
	for _, words := range commands(strings.TrimLeftFunc(rest, js.IsSpace)) {
		for len(words) > 0 && isAssignment(words[0]) {
			words = words[1:]
		}
		if len(words) == 0 || !isWorkflowTool(shellTool(words[0])) {
			continue
		}
		help := false
		for _, word := range words[1:] {
			help = help || word == "--help" || word == "-h"
		}
		if !help {
			return true
		}
	}
	return false
}

func shellTool(word string) string {
	rest, ok := strings.CutPrefix(word, "mcp_")
	if !ok {
		return ""
	}
	rest = strings.TrimPrefix(rest, "_")
	if rest, ok = strings.CutPrefix(rest, "kettu_"); !ok {
		return ""
	}
	return strings.TrimPrefix(rest, "_")
}

func isAssignment(word string) bool {
	name, _, ok := strings.Cut(word, "=")
	if !ok || name == "" || name[0] >= '0' && name[0] <= '9' {
		return false
	}
	for i := range len(name) {
		c := name[i] | 0x20
		if (c < 'a' || c > 'z') && (name[i] < '0' || name[i] > '9') && name[i] != '_' {
			return false
		}
	}
	return true
}

// commands splits a shell line into its commands and those into words, minding quotes.
func commands(line string) [][]string {
	var all [][]string
	var words []string
	var word strings.Builder
	has := false
	endWord := func() {
		if has {
			words = append(words, word.String())
			word.Reset()
			has = false
		}
	}
	end := func() {
		endWord()
		if len(words) > 0 {
			all = append(all, words)
			words = nil
		}
	}
	text := []rune(line)
	var quote rune
	for i := 0; i < len(text); i++ {
		c := text[i]
		more := i+1 < len(text)
		switch {
		case quote != 0 && c == quote:
			quote = 0
		case c == '\\' && more && quote != '\'':
			i++
			word.WriteRune(text[i])
			has = true
		case quote != 0:
			word.WriteRune(c)
		case c == '\'' || c == '"':
			quote = c
			has = true
		case c == ';' || c == '\n' || c == '\r':
			end()
		case (c == '&' || c == '|') && more && text[i+1] == c:
			end()
			i++
		case js.IsSpace(c):
			endWord()
		default:
			word.WriteRune(c)
			has = true
		}
	}
	end()
	return all
}

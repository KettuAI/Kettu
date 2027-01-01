package antigravity

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// extraHomes is the variable in which the app names the home folders of the added accounts, as JSON.
const extraHomes = "KETTU_ANTIGRAVITY_EXTRA_HOMES"

// products are the folders of the command line, the desktop app, the editor and the JetBrains plugin.
var products = []string{"antigravity-cli", "antigravity", "antigravity-ide", "antigravity-idea"}

// root is a folder in which one product keeps the conversations of an account.
type root struct{ agentID, path string }

// roots are all folders to look for conversations in, each real one once.
func (r *reader) roots(scan *logs.Scan) []root {
	gemini := scan.Env.Get("ANTIGRAVITY_GEMINI_DIR")
	if gemini == "" {
		gemini = filepath.Join(scan.Home, ".gemini")
	}
	var all []root
	for _, base := range append([]root{{r.agentID, gemini}}, r.added(scan.Env)...) {
		for _, product := range products {
			all = append(all, root{base.agentID, filepath.Join(base.path, product)})
		}
	}
	for _, path := range append(t3Roots(scan), extraRoots(scan)...) {
		all = append(all, root{r.agentID, path})
	}
	seen := map[string]bool{}
	var roots []root
	for _, root := range all {
		if key := logs.RealKey(root.path); !seen[key] {
			seen[key] = true
			roots = append(roots, root)
		}
	}
	return roots
}

// added are the folders of the added accounts. An older version of the app gave only their paths.
func (r *reader) added(env logs.Env) (added []root) {
	list, _ := env.Lookup(extraHomes)
	value, err := js.Parse([]byte(list))
	if err != nil {
		return nil
	}
	for _, item := range value.Array() {
		home, agentID := item.Trimmed(), r.agentID
		if account := item.Object(); account != nil {
			home = account["home"].Trimmed()
			if id := account["agentId"].Trimmed(); id != nil {
				agentID = *id
			}
		}
		if home != nil {
			added = append(added, root{agentID, filepath.Join(*home, ".gemini")})
		}
	}
	return added
}

// t3Roots are the folders T3 Code gives the Antigravity it runs.
func t3Roots(scan *logs.Scan) (roots []string) {
	home := filepath.Join(scan.Home, ".t3")
	if moved := scan.Env.Get("T3CODE_HOME"); moved != "" {
		home = logs.Resolve(scan.Home, moved)
	}
	providers := filepath.Join(home, "userdata", "providers", "antigravity")
	entries, _ := os.ReadDir(providers) // Few have it, and one that cannot be listed is left out.
	for _, entry := range entries {
		root := filepath.Join(providers, entry.Name(), "antigravity-acp")
		if logs.MayBeFolder(entry) && logs.Exists(root) {
			roots = append(roots, root)
		}
	}
	return roots
}

func holdsConversations(folder string) bool {
	return logs.Exists(filepath.Join(folder, "conversations")) || logs.Exists(filepath.Join(folder, "brain"))
}

// extraRoots are those of the paths the user added: a root, one of the two folders in it, or a folder
// of roots such as ~/.gemini.
func extraRoots(scan *logs.Scan) (roots []string) {
	for _, extra := range scan.ExtraPaths {
		if extra = js.Trim(extra); extra == "" {
			continue
		}
		path := logs.Resolve(scan.Home, extra)
		if name := js.Lower(filepath.Base(path)); name == "conversations" || name == "brain" {
			roots = append(roots, filepath.Dir(path))
			continue
		}
		var children []string
		if !holdsConversations(path) {
			entries, _ := os.ReadDir(path) // Else the path itself is taken for a root.
			for _, entry := range entries {
				child := filepath.Join(path, entry.Name())
				if logs.MayBeFolder(entry) &&
					(strings.HasPrefix(js.Lower(entry.Name()), "antigravity") || holdsConversations(child)) {
					children = append(children, child)
				}
			}
		}
		if len(children) == 0 {
			children = []string{path}
		}
		roots = append(roots, children...)
	}
	return roots
}

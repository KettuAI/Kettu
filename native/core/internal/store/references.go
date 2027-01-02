package store

import "slices"

// mostReferences is how many sessions' links are remembered.
const mostReferences = 128

// references remembers the links found in the replies of a session, as long as it does not change.
type references struct {
	of    map[string]linked
	order []string // The one used last is the last.
}

type linked struct {
	updated int64
	links   []string
}

func (r *references) clear() { *r = references{} }

func (r *references) forget(session string) {
	if _, ok := r.of[session]; ok {
		delete(r.of, session)
		r.order = slices.DeleteFunc(r.order, func(s string) bool { return s == session })
	}
}

// get is nil when they have to be looked for.
func (r *references) get(session string, updated int64) []string {
	found := r.of[session]
	if found.updated != updated {
		return nil
	}
	return found.links
}

func (r *references) put(session string, updated int64, links []string) {
	r.forget(session)
	if r.of == nil {
		r.of = map[string]linked{}
	}
	if len(r.order) >= mostReferences {
		r.forget(r.order[0])
	}
	r.of[session] = linked{updated, links}
	r.order = append(r.order, session)
}

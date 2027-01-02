package store

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

// Runtime answers a call on what the artifacts' pages store, by its name in
// src/agent-host/artifacts/runtime/calls.ts.
func (s *Store) Runtime(name string, params js.Value) (answer any, err error) {
	switch name {
	case "declaration":
		answer, err = given(params, s.artifactDeclared)
	case "dataGet":
		answer, err = given(params, s.getDocument)
	case "dataPut":
		answer, err = given(params, s.putDocument)
	case "dataDelete":
		answer, err = given(params, s.deleteDocument)
	case "dataList":
		answer, err = given(params, s.listDocuments)
	case "dataQuery":
		answer, err = given(params, s.queryDocuments)
	case "dataCollections":
		answer, err = given(params, s.collections)
	case "consentOf":
		answer, err = given(params, s.consentOf)
	case "consentGrant":
		answer, err = given(params, s.grantConsent)
	case "consentRevoke":
		answer, err = given(params, s.revokeConsent)
	case "consents":
		answer, err = given(params, s.consents)
	default:
		err = fmt.Errorf("unknown runtime call %q", name)
	}
	// A page reads these errors and not the user, for whom only the database's own are worded.
	var refused *Failure
	if errors.As(err, &refused) && refused.Text != nil && strings.HasPrefix(refused.Text.Key, "artifacts.") {
		plain := *refused
		plain.Text = nil
		err = &plain
	}
	return answer, err
}

// declaration is what a version's page may use and the runtime it was written for.
type declaration struct {
	Capabilities js.Value `json:"capabilities"`
	Runtime      int64    `json:"runtime"`
}

// nothingDeclared is a version written before pages declared anything.
var nothingDeclared = declaration{js.Value("[]"), 1}

func (d declaration) equal(other declaration) bool {
	return d.Runtime == other.Runtime && string(d.Capabilities) == string(other.Capabilities)
}

func (s *Store) declared(id string, n int64) (declaration, error) {
	found := nothingDeclared
	err := s.db.Each("SELECT capabilities, runtime FROM artifact_runtime WHERE artifact_id = ? AND n = ?", func(v []any) (err error) {
		found.Runtime = sqlite.Int(v[1])
		found.Capabilities, err = js.Parse([]byte(textOf(v[0])))
		return err
	}, id, n)
	return found, err
}

func (s *Store) declare(id string, n int64, d declaration) error {
	_, err := s.db.Exec("INSERT INTO artifact_runtime (artifact_id, n, capabilities, runtime) VALUES (?, ?, ?, ?)", id, n, string(d.Capabilities), d.Runtime)
	return err
}

type declaredArtifact struct {
	ID      string `json:"id"`
	Project string `json:"project"`
	Title   string `json:"title"`
	Head    int64  `json:"head"`
	Deleted bool   `json:"deleted"`
	declaration
}

// artifactDeclared is the artifact with what one of its versions declares, the latest when none is
// named.
func (s *Store) artifactDeclared(p struct {
	reach
	Version *int64 `json:"version"`
}) (found declaredArtifact, err error) {
	err = s.attempt(func() error {
		a, err := s.findFor(p.reach)
		if err != nil {
			return err
		}
		n := a.Head
		if p.Version != nil {
			n = *p.Version
		}
		if _, err := s.version(a.ID, n); err != nil {
			return err
		}
		found = declaredArtifact{ID: a.ID, Project: a.Project, Title: a.Title, Head: a.Head, Deleted: a.DeletedAt != nil}
		found.declaration, err = s.declared(a.ID, n)
		return err
	})
	return found, err
}

// document is one of an artifact's data. Its version comes from a count of the artifact's writes, so
// that one made again after it was deleted never takes a version an earlier one had.
type document struct {
	Collection string   `json:"collection"`
	ID         string   `json:"id"`
	Value      js.Value `json:"value"`
	Version    int64    `json:"version"`
	UpdatedAt  int64    `json:"updatedAt"`
	size       int64
}

// inDocument is what a call on one document names.
type inDocument struct {
	inCollection
	Document string `json:"docId"`
}

type inCollection struct {
	reach
	Collection string `json:"collection"`
}

const documentColumns = "SELECT collection, doc_id, json, size, version, updated_at FROM artifact_data WHERE artifact_id = ? AND collection = ?"

func (s *Store) documents(query string, values ...any) (all []document, err error) {
	err = s.db.Each(query, func(v []any) error {
		value, err := js.Parse([]byte(textOf(v[2])))
		all = append(all, document{textOf(v[0]), textOf(v[1]), value, sqlite.Int(v[4]), sqlite.Int(v[5]), sqlite.Int(v[3])})
		return err
	}, values...)
	return all, err
}

func (s *Store) document(p inDocument) (*document, error) {
	found, err := s.documents(documentColumns+" AND doc_id = ?", p.ID, p.Collection, p.Document)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return &found[0], nil
}

// dataTotals is how much data an artifact has, and how many writes it took.
func (s *Store) dataTotals(id string) (bytes, writes int64, err error) {
	err = s.db.Each("SELECT bytes, seq FROM artifact_data_totals WHERE artifact_id = ?", func(v []any) error {
		bytes, writes = sqlite.Int(v[0]), sqlite.Int(v[1])
		return nil
	}, id)
	return bytes, writes, err
}

func (s *Store) putDataTotals(id string, bytes, writes int64) error {
	_, err := s.db.Exec(`INSERT INTO artifact_data_totals (artifact_id, bytes, seq) VALUES (?, ?, ?)
		ON CONFLICT (artifact_id) DO UPDATE SET bytes = excluded.bytes, seq = excluded.seq`, id, bytes, writes)
	return err
}

func (s *Store) getDocument(p inDocument) (found *document, err error) {
	err = s.attempt(func() (err error) {
		if _, err = s.findLive(p.reach); err != nil {
			return err
		}
		found, err = s.document(p)
		return err
	})
	return found, err
}

// atBase refuses a write unless the document is at the version its writer read, 0 for one that must
// not be there.
func atBase(d *document, base *int64) error {
	if base == nil || d == nil && *base == 0 || d != nil && d.Version == *base {
		return nil
	}
	if d == nil {
		refused := fail("conflict", "", nil, "The document does not exist, so it is not at version %d", *base)
		refused.State = artifactState{}
		return refused
	}
	refused := fail("conflict", "", nil, "%s/%s is at version %d, not %d", d.Collection, d.ID, d.Version, *base)
	refused.State = artifactState{Version: d.Version}
	return refused
}

func (s *Store) putDocument(p struct {
	inDocument
	Mode     string `json:"mode"`
	JSON     string `json:"json"`
	Base     *int64 `json:"baseVersion"`
	DocLimit int64  `json:"docLimit"`
	Limit    int64  `json:"limit"`
	At       int64  `json:"at"`
}) (written *document, err error) {
	err = s.together(func() error {
		if _, err := s.findLive(p.reach); err != nil {
			return err
		}
		before, err := s.document(p.inDocument)
		if err != nil {
			return err
		}
		if err := atBase(before, p.Base); err != nil {
			return err
		}
		if p.Mode == "merge" && before == nil {
			return fail("not_found", "", nil, "There is no %s/%s to update", p.Collection, p.Document)
		}
		value, err := js.Parse([]byte(p.JSON))
		if err != nil {
			return err
		}
		if p.Mode == "merge" {
			if !before.Value.IsObject() || !value.IsObject() {
				return fail("invalid", "", nil, "update merges an object into a document that holds one")
			}
			value = merged(before.Value, value)
			p.JSON = string(value)
		}
		size := int64(len(p.JSON))
		if size > p.DocLimit {
			return fail("too_large", "", nil, "The document would be %d bytes", size)
		}
		bytes, writes, err := s.dataTotals(p.ID)
		if err != nil {
			return err
		}
		if bytes += size; before != nil {
			bytes -= before.size
		}
		if bytes > p.Limit {
			return fail("too_large", "", nil, "The artifact's data would be %d bytes", bytes)
		}
		written = &document{p.Collection, p.Document, value, writes + 1, p.At, size}
		if _, err := s.db.Exec(`INSERT INTO artifact_data (artifact_id, collection, doc_id, json, size, version, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (artifact_id, collection, doc_id) DO UPDATE SET
				json = excluded.json, size = excluded.size, version = excluded.version, updated_at = excluded.updated_at`,
			p.ID, p.Collection, p.Document, p.JSON, size, written.Version, p.At); err != nil {
			return err
		}
		return s.putDataTotals(p.ID, bytes, written.Version)
	})
	return written, err
}

// merged sets the members of `patch` in `object`.
func merged(object, patch js.Value) js.Value {
	// Read again, they are in order and each name is there once, with what came last.
	return written(written(slices.Concat(object.Members(), patch.Members())).Members())
}

type deletedDocument struct {
	Deleted bool `json:"deleted"`
}

func (s *Store) deleteDocument(p struct {
	inDocument
	Base *int64 `json:"baseVersion"`
}) (gone deletedDocument, err error) {
	err = s.together(func() error {
		if _, err := s.findLive(p.reach); err != nil {
			return err
		}
		before, err := s.document(p.inDocument)
		if err != nil {
			return err
		}
		if err := atBase(before, p.Base); err != nil || before == nil {
			return err
		}
		gone.Deleted = true
		if _, err := s.db.Exec("DELETE FROM artifact_data WHERE artifact_id = ? AND collection = ? AND doc_id = ?", p.ID, p.Collection, p.Document); err != nil {
			return err
		}
		bytes, writes, err := s.dataTotals(p.ID)
		if err != nil {
			return err
		}
		return s.putDataTotals(p.ID, max(0, bytes-before.size), writes)
	})
	return gone, err
}

type documentList struct {
	Documents []document `json:"docs"`
	// Next is where the rest goes on, nil when that was all.
	Next *string `json:"next"`
}

// listDocuments gives a collection's documents by their ids, those after one when it is named.
func (s *Store) listDocuments(p struct {
	inCollection
	After string `json:"after"`
	Limit int    `json:"limit"`
}) (list documentList, err error) {
	err = s.attempt(func() (err error) {
		if _, err = s.findLive(p.reach); err != nil {
			return err
		}
		found, err := s.documents(documentColumns+" AND doc_id > ? ORDER BY doc_id LIMIT ?", p.ID, p.Collection, p.After, p.Limit+1)
		if p.Limit > 0 && len(found) > p.Limit {
			found = found[:p.Limit]
			list.Next = &found[p.Limit-1].ID
		}
		list.Documents = found
		return err
	})
	return list, err
}

// compares are the operators a filter may have, as SQL writes them.
var compares = map[string]string{"==": "=", "!=": "!=", "<": "<", "<=": "<=", ">": ">", ">=": ">="}

const inJSON = "json_extract(json, ?)"

// jsonPath is a field's dotted path as SQLite takes it; the app checked that its names are plain.
func jsonPath(field string) string {
	return `$."` + strings.ReplaceAll(field, ".", `"."`) + `"`
}

func (s *Store) queryDocuments(p struct {
	inCollection
	Where []struct {
		Field string `json:"field"`
		Op    string `json:"op"`
		Value any    `json:"value"`
	} `json:"where"`
	OrderBy *struct {
		Field     string `json:"field"`
		Direction string `json:"direction"`
	} `json:"orderBy"`
	Limit int `json:"limit"`
}) (found []document, err error) {
	err = s.attempt(func() (err error) {
		if _, err = s.findLive(p.reach); err != nil {
			return err
		}
		query, values := documentColumns, []any{p.ID, p.Collection}
		for _, filter := range p.Where {
			op, known := compares[filter.Op]
			if !known {
				return fail("invalid", "", nil, "There is no filter %s", filter.Op)
			}
			values = append(values, jsonPath(filter.Field))
			switch value := filter.Value.(type) {
			case nil:
				switch filter.Op {
				case "==":
					query += " AND " + inJSON + " IS NULL"
				case "!=":
					query += " AND " + inJSON + " IS NOT NULL"
				default:
					return fail("invalid", "", nil, "A range filter needs a value that is not null")
				}
			case bool, string, float64:
				query += " AND " + inJSON + " " + op + " ?"
				values = append(values, value)
			default:
				return fail("invalid", "", nil, "A filter compares with text, a number, a boolean or null")
			}
		}
		query += " ORDER BY "
		if p.OrderBy != nil {
			query += inJSON
			if p.OrderBy.Direction == "desc" {
				query += " DESC"
			}
			query += ", "
			values = append(values, jsonPath(p.OrderBy.Field))
		}
		query += "doc_id LIMIT ?"
		defer s.db.Forget(query) // Pages ask in too many ways to keep each ready.
		found, err = s.documents(query, append(values, p.Limit)...)
		return err
	})
	return found, err
}

type collected struct {
	Collections []collection `json:"collections"`
	Bytes       int64        `json:"bytes"`
}

type collection struct {
	Name  string `json:"name"`
	Count int64  `json:"count"`
}

func (s *Store) collections(r reach) (all collected, err error) {
	err = s.attempt(func() (err error) {
		if _, err = s.findLive(r); err != nil {
			return err
		}
		if all.Bytes, _, err = s.dataTotals(r.ID); err != nil {
			return err
		}
		return s.db.Each("SELECT collection, COUNT(*) FROM artifact_data WHERE artifact_id = ? GROUP BY collection ORDER BY collection", func(v []any) error {
			all.Collections = append(all.Collections, collection{textOf(v[0]), sqlite.Int(v[1])})
			return nil
		}, r.ID)
	})
	return all, err
}

// consentOf is what the user allowed the artifact; nothing for one of another account.
func (s *Store) consentOf(r reach) (all []string, err error) {
	err = s.attempt(func() (err error) {
		a, err := s.reached(r.anywhere())
		if err != nil || a == nil {
			return err
		}
		all, err = s.texts("SELECT capability FROM artifact_consents WHERE artifact_id = ? ORDER BY capability", a.ID)
		return err
	})
	return all, err
}

func (s *Store) grantConsent(p struct {
	reach
	Capability string `json:"capability"`
	At         int64  `json:"at"`
}) (any, error) {
	return nil, s.attempt(func() error {
		if _, err := s.findLive(p.anywhere()); err != nil {
			return err
		}
		_, err := s.db.Exec("INSERT OR IGNORE INTO artifact_consents (artifact_id, capability, granted_at) VALUES (?, ?, ?)", p.ID, p.Capability, p.At)
		return err
	})
}

// revokeConsent takes back all the user allowed the artifact.
func (s *Store) revokeConsent(r reach) (back didChange, err error) {
	err = s.attempt(func() error {
		there, err := s.exists("SELECT 1 FROM artifacts WHERE id = ?", r.ID)
		if err != nil || !there {
			return err
		}
		if _, err := s.find(r.anywhere()); err != nil {
			return err
		}
		n, err := s.db.Exec("DELETE FROM artifact_consents WHERE artifact_id = ?", r.ID)
		back.Changed = n > 0
		return err
	})
	return back, err
}

type consent struct {
	ID           string   `json:"id"`
	Title        string   `json:"title"`
	Project      string   `json:"project"`
	Capabilities []string `json:"capabilities"`
}

// consents are the artifacts the user allowed something, by their titles.
func (s *Store) consents(p struct {
	Account *string `json:"accountId"`
}) (all []consent, err error) {
	err = s.attempt(func() error {
		return s.db.Each(`SELECT a.id, a.title, a.project, group_concat(c.capability)
			FROM artifact_consents c JOIN artifacts a ON a.id = c.artifact_id
			WHERE a.deleted_at IS NULL AND (a.owner_account_id IS NULL OR a.owner_account_id = ?)
			GROUP BY a.id ORDER BY a.title COLLATE NOCASE, a.id`, func(v []any) error {
			capabilities := strings.Split(textOf(v[3]), ",")
			slices.SortFunc(capabilities, js.Compare)
			all = append(all, consent{textOf(v[0]), textOf(v[1]), textOf(v[2]), capabilities})
			return nil
		}, p.Account)
	})
	return all, err
}

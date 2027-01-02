package store

import (
	"encoding/json/v2"
	"fmt"
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

// The files one of which a version without a type is opened by.
const (
	entryPage  = "index.html"
	canvasPage = "canvas.json"
)

// Artifact answers a call on the artifacts, by its name in src/agent-host/artifacts/model.ts.
func (s *Store) Artifact(name string, params js.Value) (any, error) {
	switch name {
	case "list":
		return given(params, s.listArtifacts)
	case "get":
		return given(params, s.getArtifact)
	case "versions":
		return given(params, s.artifactVersions)
	case "create":
		return given(params, s.createArtifact)
	case "write":
		return given(params, s.writeArtifact)
	case "restore":
		return given(params, s.restoreArtifact)
	case "rename":
		return given(params, s.renameArtifact)
	case "delete":
		return given(params, s.deleteArtifact)
	case "undelete":
		return given(params, s.undeleteArtifact)
	case "erase":
		return given(params, s.eraseArtifact)
	case "purge":
		return given(params, s.purgeArtifacts)
	case "see":
		return given(params, s.seeArtifact)
	case "claimOwners":
		return given(params, s.claimArtifacts)
	case "hiddenIds":
		return given(params, s.hiddenArtifacts)
	case "briefs":
		return given(params, s.artifactBriefs)
	case "threads":
		return given(params, s.commentThreads)
	case "addThread":
		return given(params, s.addThread)
	case "reply":
		return given(params, s.replyThread)
	case "resolve":
		return given(params, s.resolveThread)
	case "deleteThread":
		return given(params, s.deleteThread)
	case "deleteComment":
		return given(params, s.deleteComment)
	case "editComment":
		return given(params, s.editComment)
	case "markSent":
		return given(params, s.markThreadsSent)
	case "reanchor":
		return given(params, s.reanchorThreads)
	case "markThreadChanged":
		return given(params, s.markThreadChanged)
	case "commentBatches":
		return given(params, s.commentBatches)
	case "activeCommentBatches":
		return given(params, s.activeBatches)
	case "startCommentBatch":
		return given(params, s.startBatch)
	case "settleCommentBatch":
		return given(params, s.settleBatch)
	case "promoteCommentBatch":
		return given(params, s.promoteBatch)
	case "dismissCommentBatch":
		return given(params, s.dismissBatch)
	}
	return nil, fmt.Errorf("unknown artifact call %q", name)
}

// given reads a call's parameters and answers it.
func given[P, R any](params js.Value, answer func(P) (R, error)) (any, error) {
	var read P
	if params.Exists() {
		if err := json.Unmarshal(params, &read, js.Lenient); err != nil {
			return nil, err
		}
	}
	return answer(read)
}

// together runs work in one transaction on the open database.
func (s *Store) together(run func() error) error {
	return s.attempt(func() error { return s.db.Transaction(run) })
}

// textOf reads a text column that holds no NULL.
func textOf(value any) string {
	text, _ := sqlite.Text(value)
	return text
}

// reach is the artifact a call is about and who asks: one of another project, unless that is nil, or
// of another account does not exist for them. One without an owner is everybody's on this computer.
type reach struct {
	ID      string  `json:"id"`
	Project *string `json:"project"`
	Account *string `json:"accountId"`
}

// anywhere is the reach of a call that is the user's own.
func (r reach) anywhere() reach { r.Project = nil; return r }

type artifact struct {
	ID        string  `json:"id"`
	Project   string  `json:"project"`
	Title     string  `json:"title"`
	Head      int64   `json:"head"`
	Session   string  `json:"sessionId"`
	CreatedAt int64   `json:"createdAt"`
	UpdatedAt int64   `json:"updatedAt"`
	DeletedAt *int64  `json:"deletedAt"`
	Seen      *int64  `json:"seen"`
	Owner     *string `json:"ownerAccountId"`
}

// artifactState is ArtifactState in src/shared/artifacts.ts: what a refused call found instead.
type artifactState struct {
	Version int64    `json:"version"`
	Deleted bool     `json:"deleted"`
	Changed []string `json:"changed,omitzero"`
}

func (a *artifact) state() artifactState {
	return artifactState{Version: a.Head, Deleted: a.DeletedAt != nil}
}

// reached is the artifact when it is within reach, or nil.
func (s *Store) reached(r reach) (found *artifact, err error) {
	err = s.db.Each(`SELECT project, title, head, session_id, created_at, updated_at, deleted_at, seen, owner_account_id
		FROM artifacts WHERE id = ?`, func(v []any) error {
		found = &artifact{
			ID: r.ID, Project: textOf(v[0]), Title: textOf(v[1]), Head: sqlite.Int(v[2]), Session: textOf(v[3]),
			CreatedAt: sqlite.Int(v[4]), UpdatedAt: sqlite.Int(v[5]), DeletedAt: sqlite.IntOrNil(v[6]),
			Seen: sqlite.IntOrNil(v[7]), Owner: sqlite.TextOrNil(v[8]),
		}
		return nil
	}, r.ID)
	if err != nil || found == nil ||
		r.Project != nil && *r.Project != found.Project ||
		found.Owner != nil && (r.Account == nil || *r.Account != *found.Owner) {
		return nil, err
	}
	return found, nil
}

// find is the artifact wherever it is, also in Recently deleted.
func (s *Store) find(r reach) (*artifact, error) {
	a, err := s.reached(r)
	if err == nil && a == nil {
		err = fail("not_found", "artifacts.noArtifact", map[string]any{"id": r.ID}, "No artifact %s", r.ID)
	}
	return a, err
}

// findLive is the artifact, which must not be in Recently deleted.
func (s *Store) findLive(r reach) (*artifact, error) {
	a, err := s.find(r)
	if err == nil && a.DeletedAt != nil {
		refused := fail("deleted", "artifacts.deleted", map[string]any{"id": a.ID}, "%s is in Recently deleted", a.ID)
		refused.State = a.state()
		return nil, refused
	}
	return a, err
}

// findFor is the artifact for a session, which reaches nothing in Recently deleted, or for the
// user, who does.
func (s *Store) findFor(r reach) (*artifact, error) {
	if r.Project != nil {
		return s.findLive(r)
	}
	return s.find(r)
}

// versionRow is one version of an artifact.
type versionRow struct {
	Version   int64   `json:"version"`
	Size      int64   `json:"size"` // Of all its files.
	Pages     int64   `json:"pages"`
	Author    *string `json:"author"`
	Note      *string `json:"note"`
	CreatedAt int64   `json:"createdAt"`
	Batch     *string `json:"batchId,omitzero"`
}

func readVersion(v []any) versionRow {
	return versionRow{
		Version: sqlite.Int(v[0]), Size: sqlite.Int(v[1]), Pages: sqlite.Int(v[2]), Author: sqlite.TextOrNil(v[3]),
		Note: sqlite.TextOrNil(v[4]), CreatedAt: sqlite.Int(v[5]), Batch: sqlite.TextOrNil(v[6]),
	}
}

const versionColumns = "SELECT n, size, pages, author, note, created_at, batch_id FROM artifact_versions WHERE artifact_id = ?"

func (s *Store) version(id string, n int64) (*versionRow, error) {
	var found *versionRow
	err := s.db.Each(versionColumns+" AND n = ?", func(v []any) error {
		row := readVersion(v)
		found = &row
		return nil
	}, id, n)
	if err == nil && found == nil {
		err = fail("not_found", "artifacts.noVersion", map[string]any{"id": id, "version": n}, "%s has no version %d", id, n)
	}
	return found, err
}

// fileRow is one file of a version and the hash its bytes are kept under.
type fileRow struct {
	Path string `json:"path"`
	Hash string `json:"hash"`
	Size int64  `json:"size"`
}

func (s *Store) files(id string, n int64) (files []fileRow, err error) {
	err = s.db.Each("SELECT path, hash, size FROM artifact_files WHERE artifact_id = ? AND n = ? ORDER BY path", func(v []any) error {
		files = append(files, fileRow{textOf(v[0]), textOf(v[1]), sqlite.Int(v[2])})
		return nil
	}, id, n)
	return files, err
}

// kindOf is the type an artifact's version was made from, nil for a plain one's.
type kindOf struct {
	Name   string `json:"name"`
	Format int64  `json:"format"`
}

func (k *kindOf) String() string {
	if k == nil {
		return "plain"
	}
	return "a " + k.Name
}

// kind refuses a type that only a newer app knows: taken for a plain page, the artifact would lose it
// with the next version.
func (s *Store) kind(id string, n int64) (kind *kindOf, err error) {
	err = s.db.Each("SELECT type, format FROM artifact_types WHERE artifact_id = ? AND n = ?", func(v []any) error {
		kind = &kindOf{textOf(v[0]), sqlite.Int(v[1])}
		return nil
	}, id, n)
	if err == nil && kind != nil && !slices.Contains(s.options.Types, kind.Name) {
		err = fail("invalid", "artifacts.newerType", map[string]any{"id": id}, "%s is a %s, which this version of Kettu does not know", id, kind.Name)
	}
	return kind, err
}

// listed is an artifact with its latest version. It shows under the session that made that version,
// or under its creator when the user made it.
type listed struct {
	ID        string  `json:"id"`
	Title     string  `json:"title"`
	Project   string  `json:"project"`
	Session   string  `json:"sessionId"`
	Version   int64   `json:"version"`
	Pages     int64   `json:"pages"`
	Canvas    bool    `json:"canvas"`
	Files     int64   `json:"files"`
	Size      int64   `json:"size"`
	CreatedAt int64   `json:"createdAt"`
	UpdatedAt int64   `json:"updatedAt"`
	DeletedAt *int64  `json:"deletedAt"`
	Seen      *int64  `json:"seen"`
	Type      *string `json:"type"`
}

const listing = `SELECT a.id, a.title, a.project, COALESCE(v.author, a.session_id), a.head, v.pages, v.size,
		a.created_at, a.updated_at, a.deleted_at, a.seen,
		(SELECT COUNT(*) FROM artifact_files f WHERE f.artifact_id = a.id AND f.n = a.head),
		EXISTS (SELECT 1 FROM artifact_files f WHERE f.artifact_id = a.id AND f.n = a.head AND f.path = '` + canvasPage + `'),
		(SELECT type FROM artifact_types t WHERE t.artifact_id = a.id AND t.n = a.head)
	FROM artifacts a JOIN artifact_versions v ON v.artifact_id = a.id AND v.n = a.head
	WHERE (a.owner_account_id IS NULL OR a.owner_account_id = ?) AND `

// listArtifacts lists the newest first, and Recently deleted by when each went.
func (s *Store) listArtifacts(p struct {
	Project *string `json:"project"`
	Account *string `json:"accountId"`
	Deleted bool    `json:"deleted"`
}) (all []listed, err error) {
	query, values := listing+"a.deleted_at IS NULL ORDER BY a.updated_at DESC, a.id DESC", []any{p.Account}
	switch {
	case p.Project != nil:
		query = listing + "a.deleted_at IS NULL AND a.project = ? ORDER BY a.updated_at DESC, a.id DESC"
		values = append(values, *p.Project)
	case p.Deleted:
		query = listing + "a.deleted_at IS NOT NULL ORDER BY a.deleted_at DESC, a.id DESC"
	}
	err = s.attempt(func() error {
		return s.db.Each(query, func(v []any) error {
			a := listed{
				ID: textOf(v[0]), Title: textOf(v[1]), Project: textOf(v[2]), Session: textOf(v[3]), Version: sqlite.Int(v[4]),
				Pages: sqlite.Int(v[5]), Size: sqlite.Int(v[6]), CreatedAt: sqlite.Int(v[7]), UpdatedAt: sqlite.Int(v[8]),
				DeletedAt: sqlite.IntOrNil(v[9]), Seen: sqlite.IntOrNil(v[10]), Files: sqlite.Int(v[11]),
				Canvas: sqlite.Int(v[12]) == 1, Type: sqlite.TextOrNil(v[13]),
			}
			// The app has no viewer for one a newer app made; the rest are listed.
			if a.Type == nil || slices.Contains(s.options.Types, *a.Type) {
				all = append(all, a)
			}
			return nil
		}, values...)
	})
	return all, err
}

type gotArtifact struct {
	Artifact *artifact   `json:"artifact"`
	Version  *versionRow `json:"version"`
	Files    []fileRow   `json:"files"`
	Type     *kindOf     `json:"type"`
}

func (s *Store) getArtifact(p struct {
	reach
	Version *int64 `json:"version"`
}) (got gotArtifact, err error) {
	err = s.attempt(func() (err error) {
		if got.Artifact, err = s.findFor(p.reach); err != nil {
			return err
		}
		n := got.Artifact.Head
		if p.Version != nil {
			n = *p.Version
		}
		if got.Version, err = s.version(p.ID, n); err != nil {
			return err
		}
		if got.Files, err = s.files(p.ID, n); err != nil {
			return err
		}
		got.Type, err = s.kind(p.ID, n)
		return err
	})
	return got, err
}

func (s *Store) artifactVersions(r reach) (all []versionRow, err error) {
	err = s.attempt(func() error {
		if _, err := s.findFor(r); err != nil {
			return err
		}
		return s.db.Each(versionColumns+" ORDER BY n DESC", func(v []any) error {
			all = append(all, readVersion(v))
			return nil
		}, r.ID)
	})
	return all, err
}

// wroteVersion is the version a call wrote.
type wroteVersion struct {
	Version int64 `json:"version"`
}

// newVersion is what a version is written with besides its files.
type newVersion struct {
	Pages  int64   `json:"pages"`
	Author *string `json:"author"` // The session that wrote it, nil for the user.
	Note   *string `json:"note"`
	At     int64   `json:"at"`
	Type   *kindOf `json:"type"`
	Batch  *string `json:"batchId"`
}

func (s *Store) putVersion(id string, n int64, files []fileRow, v newVersion) error {
	opens := func(file fileRow) bool { return file.Path == entryPage || file.Path == canvasPage }
	// A type's viewer opens its versions, and the app checked what they hold.
	if v.Type == nil && !slices.ContainsFunc(files, opens) {
		return fmt.Errorf("Version %d of %s has no %s or %s", n, id, entryPage, canvasPage)
	}
	var size int64
	for _, file := range files {
		size += file.Size
	}
	if err := s.putVersionRow(id, versionRow{n, size, v.Pages, v.Author, v.Note, v.At, v.Batch}); err != nil {
		return err
	}
	for _, file := range files {
		if _, err := s.db.Exec("INSERT INTO artifact_files (artifact_id, n, path, hash, size) VALUES (?, ?, ?, ?, ?)", id, n, file.Path, file.Hash, file.Size); err != nil {
			return err
		}
	}
	if v.Type == nil {
		return nil
	}
	_, err := s.db.Exec("INSERT INTO artifact_types (artifact_id, n, type, format) VALUES (?, ?, ?, ?)", id, n, v.Type.Name, v.Type.Format)
	return err
}

func (s *Store) putVersionRow(id string, v versionRow) error {
	_, err := s.db.Exec(`INSERT INTO artifact_versions (artifact_id, n, size, pages, author, note, created_at, batch_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, id, v.Version, v.Size, v.Pages, v.Author, v.Note, v.CreatedAt, v.Batch)
	return err
}

// createArtifact makes an artifact with its first version, written by the session that creates it, or
// by the user when that is empty.
func (s *Store) createArtifact(p struct {
	ID          string       `json:"id"`
	Project     string       `json:"project"`
	Session     string       `json:"sessionId"`
	Title       string       `json:"title"`
	Owner       *string      `json:"ownerAccountId"`
	Declaration *declaration `json:"declaration"`
	Files       []struct {
		Path string `json:"path"`
		Data []byte `json:"data"`
	} `json:"files"`
	newVersion
}) (wroteVersion, error) {
	return wroteVersion{1}, s.together(func() error {
		var files []fileRow
		for _, file := range p.Files {
			row, err := s.putFile(file.Path, file.Data)
			if err != nil {
				return err
			}
			files = append(files, row)
		}
		// What the user brought in they have seen; what an agent made waits for them to open it.
		var seen any = 1
		if p.Author = nil; p.Session != "" {
			p.Author, seen = &p.Session, nil
		}
		if _, err := s.db.Exec(`INSERT INTO artifacts (id, project, title, head, session_id, created_at, updated_at, seen, owner_account_id)
			VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)`, p.ID, p.Project, p.Title, p.Session, p.At, p.At, seen, p.Owner); err != nil {
			return err
		}
		if err := s.putVersion(p.ID, 1, files, p.newVersion); err != nil {
			return err
		}
		if p.Declaration == nil {
			p.Declaration = &nothingDeclared
		}
		return s.declare(p.ID, 1, *p.Declaration)
	})
}

// writeArtifact adds a version: the latest one's files with the changes made to them.
func (s *Store) writeArtifact(p struct {
	reach
	Base    float64 `json:"baseVersion"`
	Changes []struct {
		Path string `json:"path"`
		Data []byte `json:"data"` // nil takes the file away.
	} `json:"changes"`
	// Unchecked are files written from the latest version's state, which no base refuses.
	Unchecked   []string     `json:"unchecked"`
	Declaration *declaration `json:"declaration"`
	newVersion
}) (wrote wroteVersion, err error) {
	err = s.together(func() error {
		a, err := s.findLive(p.reach)
		if err != nil {
			return err
		}
		var checked []string
		opens := false
		for _, change := range p.Changes {
			opens = opens || change.Path == entryPage || change.Path == canvasPage
			if !slices.Contains(p.Unchecked, change.Path) {
				checked = append(checked, change.Path)
			}
		}
		if err := s.fromBase(a, p.Base, checked, p.Declaration != nil); err != nil {
			return err
		}
		files, err := s.files(a.ID, a.Head)
		if err != nil {
			return err
		}
		for _, change := range p.Changes {
			at := slices.IndexFunc(files, func(file fileRow) bool { return file.Path == change.Path })
			if change.Data == nil {
				if at < 0 {
					return fmt.Errorf("%s has no file %s", a.ID, change.Path)
				}
				files = slices.Delete(files, at, at+1)
				continue
			}
			file, err := s.putFile(change.Path, change.Data)
			if err != nil {
				return err
			}
			if at < 0 {
				files = append(files, file)
			} else {
				files[at] = file
			}
		}
		// A type is the artifact's for good.
		was, err := s.kind(a.ID, a.Head)
		if err != nil {
			return err
		}
		if was.String() != p.Type.String() {
			return fmt.Errorf("%s is %s, not %s", a.ID, was, p.Type)
		}
		// A writer that started from an older version cannot know how many pages the latest has.
		if !opens {
			head, err := s.version(a.ID, a.Head)
			if err != nil {
				return err
			}
			p.Pages = head.Pages
		}
		wrote.Version = a.Head + 1
		if err := s.putVersion(a.ID, wrote.Version, files, p.newVersion); err != nil {
			return err
		}
		if p.Declaration == nil {
			declared, err := s.declared(a.ID, a.Head)
			if err != nil {
				return err
			}
			p.Declaration = &declared
		}
		if err := s.declare(a.ID, wrote.Version, *p.Declaration); err != nil {
			return err
		}
		return s.setHead(a.ID, wrote.Version, p.At, p.Author)
	})
	return wrote, err
}

func (s *Store) setHead(id string, n, at int64, author *string) error {
	if _, err := s.db.Exec("UPDATE artifacts SET head = ?, updated_at = ? WHERE id = ?", n, at, id); err != nil || author != nil {
		return err
	}
	return s.setSeen(id, n) // The user writes only what they look at.
}

func (s *Store) setSeen(id string, n int64) error {
	_, err := s.db.Exec("UPDATE artifacts SET seen = ? WHERE id = ?", n, id)
	return err
}

// fromBase refuses a version that writes a file someone else changed since `base`, the version its
// writer read. One that touches only files no one else changed lands on the latest version, so that
// sessions changing different pages do not stop each other. What the page declares counts as a file.
func (s *Store) fromBase(a *artifact, base float64, paths []string, declares bool) error {
	if base == float64(a.Head) {
		return nil
	}
	refuse := func(changed []string) error {
		names, from := strings.Join(changed, ", "), js.FormatNumber(base)
		refused := fail("conflict", "artifacts.changedSince",
			map[string]any{"id": a.ID, "head": a.Head, "changed": names, "base": base},
			"%s is at version %d, and %s changed since version %s", a.ID, a.Head, names, from)
		state := a.state()
		state.Changed = changed
		refused.State = state
		return refused
	}
	n := int64(base)
	if float64(n) != base || n < 1 || n > a.Head {
		return refuse([]string{})
	}
	was, err := s.hashes(a.ID, n)
	if err != nil {
		return err
	}
	is, err := s.hashes(a.ID, a.Head)
	if err != nil {
		return err
	}
	var changed []string
	for _, path := range paths {
		if was[path] != is[path] && !slices.Contains(changed, path) {
			changed = append(changed, path)
		}
	}
	if declares {
		before, err := s.declared(a.ID, n)
		if err != nil {
			return err
		}
		now, err := s.declared(a.ID, a.Head)
		if err != nil {
			return err
		}
		if !before.equal(now) {
			changed = append(changed, "the runtime declaration")
		}
	}
	if len(changed) > 0 {
		return refuse(changed)
	}
	return nil
}

func (s *Store) hashes(id string, n int64) (map[string]string, error) {
	files, err := s.files(id, n)
	hashes := make(map[string]string, len(files))
	for _, file := range files {
		hashes[file.Path] = file.Hash
	}
	return hashes, err
}

// restoreArtifact adds an earlier version again as the newest, with the same files.
func (s *Store) restoreArtifact(p struct {
	reach
	Version int64   `json:"version"`
	Base    float64 `json:"baseVersion"`
	Author  *string `json:"author"`
	Note    *string `json:"note"`
	At      int64   `json:"at"`
}) (wrote wroteVersion, err error) {
	err = s.together(func() error {
		a, err := s.findLive(p.reach)
		if err != nil {
			return err
		}
		old, err := s.version(a.ID, p.Version)
		if err != nil {
			return err
		}
		// It writes every file in which the two differ.
		was, err := s.files(a.ID, p.Version)
		if err != nil {
			return err
		}
		is, err := s.files(a.ID, a.Head)
		if err != nil {
			return err
		}
		var differ []string
		for _, file := range slices.Concat(was, is) {
			same := func(other fileRow) bool { return other.Path == file.Path && other.Hash == file.Hash }
			if !slices.ContainsFunc(was, same) || !slices.ContainsFunc(is, same) {
				differ = append(differ, file.Path)
			}
		}
		if err := s.fromBase(a, p.Base, differ, true); err != nil {
			return err
		}
		n := a.Head + 1
		wrote.Version = n
		if err := s.putVersionRow(a.ID, versionRow{n, old.Size, old.Pages, p.Author, p.Note, p.At, nil}); err != nil {
			return err
		}
		if _, err := s.db.Exec(`INSERT INTO artifact_files (artifact_id, n, path, hash, size)
			SELECT artifact_id, ?, path, hash, size FROM artifact_files WHERE artifact_id = ? AND n = ?`, n, a.ID, p.Version); err != nil {
			return err
		}
		if _, err := s.db.Exec(`INSERT INTO artifact_types (artifact_id, n, type, format)
			SELECT artifact_id, ?, type, format FROM artifact_types WHERE artifact_id = ? AND n = ?`, n, a.ID, p.Version); err != nil {
			return err
		}
		// The page and what it declares come back together.
		declared, err := s.declared(a.ID, p.Version)
		if err != nil {
			return err
		}
		if err := s.declare(a.ID, n, declared); err != nil {
			return err
		}
		return s.setHead(a.ID, n, p.At, p.Author)
	})
	return wrote, err
}

type sawArtifact struct {
	Seen    *int64 `json:"seen"`
	Changed bool   `json:"changed"`
}

// seeArtifact notes that the owner had a version open: the newest one of them, never past the latest.
func (s *Store) seeArtifact(p struct {
	reach
	Version int64 `json:"version"`
}) (saw sawArtifact, err error) {
	err = s.attempt(func() error {
		a, err := s.find(p.anywhere())
		if err != nil {
			return err
		}
		next := p.Version
		if a.Seen != nil {
			next = max(next, *a.Seen)
		}
		next = min(next, a.Head)
		if saw.Seen = a.Seen; next < 1 || a.Seen != nil && next == *a.Seen {
			return nil
		}
		saw = sawArtifact{&next, true}
		return s.setSeen(a.ID, next)
	})
	return saw, err
}

// renameArtifact changes the artifact, not a version or its time.
func (s *Store) renameArtifact(p struct {
	reach
	Title string `json:"title"`
}) (any, error) {
	return nil, s.attempt(func() error {
		if _, err := s.findFor(p.reach); err != nil {
			return err
		}
		_, err := s.db.Exec("UPDATE artifacts SET title = ? WHERE id = ?", p.Title, p.ID)
		return err
	})
}

type deletedArtifact struct {
	At      int64 `json:"deletedAt"`
	Changed bool  `json:"changed"`
}

// deleteArtifact moves it to Recently deleted; one there keeps the time it went.
func (s *Store) deleteArtifact(p struct {
	reach
	At int64 `json:"at"`
}) (deleted deletedArtifact, err error) {
	err = s.attempt(func() error {
		a, err := s.find(p.reach)
		if err != nil {
			return err
		}
		if a.DeletedAt != nil {
			deleted = deletedArtifact{*a.DeletedAt, false}
			return nil
		}
		deleted = deletedArtifact{p.At, true}
		_, err = s.db.Exec("UPDATE artifacts SET deleted_at = ? WHERE id = ?", p.At, a.ID)
		return err
	})
	return deleted, err
}

// didChange tells whether a call changed anything.
type didChange struct {
	Changed bool `json:"changed"`
}

func (s *Store) undeleteArtifact(r reach) (back didChange, err error) {
	err = s.attempt(func() error {
		a, err := s.find(r.anywhere())
		if err != nil || a.DeletedAt == nil {
			return err
		}
		back.Changed = true
		_, err = s.db.Exec("UPDATE artifacts SET deleted_at = NULL WHERE id = ?", a.ID)
		return err
	})
	return back, err
}

// fewPages is how many free pages one removal gives back, so that many at once do not stop all else.
const fewPages = "PRAGMA incremental_vacuum(200)"

// eraseArtifact removes one in Recently deleted for good, with the files only it named.
func (s *Store) eraseArtifact(r reach) (any, error) {
	return nil, s.attempt(func() error {
		a, err := s.find(r.anywhere())
		if err != nil {
			return err
		}
		if a.DeletedAt == nil {
			refused := fail("conflict", "artifacts.notDeleted", map[string]any{"id": a.ID}, "%s is not in Recently deleted", a.ID)
			refused.State = a.state()
			return refused
		}
		hashes, err := s.texts("SELECT DISTINCT hash FROM artifact_files WHERE artifact_id = ?", a.ID)
		if err != nil {
			return err
		}
		if _, err := s.db.Exec("DELETE FROM artifacts WHERE id = ?", a.ID); err != nil {
			return err
		}
		if s.options.Content != "" {
			for _, hash := range hashes {
				named, err := s.exists("SELECT 1 FROM artifact_files WHERE hash = ? LIMIT 1", hash)
				if err != nil {
					return err
				}
				if !named {
					s.removeContent(hash)
				}
			}
		}
		return s.db.Script(fewPages)
	})
}

type purged struct {
	Artifacts int64 `json:"artifacts"`
	Files     int   `json:"files"`
}

// purgeArtifacts removes what was deleted before a time and then every content file no version names,
// what a crash left included.
func (s *Store) purgeArtifacts(p struct {
	Before int64 `json:"before"`
}) (gone purged, err error) {
	err = s.read(func() (err error) {
		if gone.Artifacts, err = s.db.Exec("DELETE FROM artifacts WHERE deleted_at IS NOT NULL AND deleted_at < ?", p.Before); err != nil {
			return err
		}
		if gone.Files, err = s.sweepContent(); err != nil || gone.Artifacts == 0 {
			return err
		}
		return s.db.Script("PRAGMA incremental_vacuum")
	})
	return gone, err
}

type claimed struct {
	Changed int64 `json:"changed"`
}

// claimArtifacts gives artifacts without an owner theirs.
func (s *Store) claimArtifacts(p struct {
	Owners []struct {
		ID      string `json:"id"`
		Account string `json:"accountId"`
	} `json:"owners"`
}) (all claimed, err error) {
	if len(p.Owners) == 0 {
		return all, nil
	}
	err = s.together(func() error {
		for _, owner := range p.Owners {
			n, err := s.db.Exec("UPDATE artifacts SET owner_account_id = ? WHERE id = ? AND owner_account_id IS NULL", owner.Account, owner.ID)
			if err != nil {
				return err
			}
			all.Changed += n
		}
		return nil
	})
	return all, err
}

// hiddenArtifacts are those of other accounts.
func (s *Store) hiddenArtifacts(p struct {
	Account *string `json:"accountId"`
}) (ids []string, err error) {
	err = s.attempt(func() (err error) {
		ids, err = s.texts("SELECT id FROM artifacts WHERE owner_account_id IS NOT NULL AND (? IS NULL OR owner_account_id != ?)", p.Account, p.Account)
		return err
	})
	return ids, err
}

type artifactBrief struct {
	ID        string  `json:"id"`
	Version   int64   `json:"version"`
	CreatedAt int64   `json:"createdAt"`
	UpdatedAt int64   `json:"updatedAt"`
	Deleted   bool    `json:"deleted"`
	Owner     *string `json:"ownerAccountId"`
}

// artifactBriefs are all there are with their owners, so that no one takes another account's for
// erased.
func (s *Store) artifactBriefs(struct{}) (all []artifactBrief, err error) {
	err = s.attempt(func() error {
		return s.db.Each("SELECT id, head, created_at, updated_at, deleted_at, owner_account_id FROM artifacts", func(v []any) error {
			all = append(all, artifactBrief{
				textOf(v[0]), sqlite.Int(v[1]), sqlite.Int(v[2]), sqlite.Int(v[3]), v[4] != nil, sqlite.TextOrNil(v[5]),
			})
			return nil
		})
	})
	return all, err
}

var errNoContent = &Failure{Code: "unavailable", Message: "There is no folder for artifact content"}

// putFile keeps a file's bytes and gives back what its row records.
func (s *Store) putFile(path string, data []byte) (fileRow, error) {
	if s.options.Content == "" {
		return fileRow{}, errNoContent
	}
	hash := hashOf(data)
	return fileRow{path, hash, int64(len(data))}, s.putContent(hash, data)
}

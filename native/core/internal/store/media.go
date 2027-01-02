package store

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

const (
	// oldTemporary is how old a file of an unfinished write is before it is removed.
	oldTemporary = time.Minute
	// mostLone files without a row are removed however few rows there are.
	mostLone = 100
)

var (
	isHash      = regexp.MustCompile(`^[0-9a-f]{64}$`).MatchString
	isShard     = regexp.MustCompile(`^[0-9a-f]{2}$`).MatchString
	isTemporary = regexp.MustCompile(`^\.[0-9a-f]{64}\.\d+\.[0-9a-f]+\.tmp$`).MatchString
)

// Media is the bytes of an image, a sound, a clip or an attachment a session keeps.
type Media struct {
	Hash string `json:"hash"`
	Mime string `json:"mime"`
	Data []byte `json:"data"`
}

// mediaRow names a file in the folder of media; the older form holds the bytes in the database.
type mediaRow struct {
	hash, mime string
	size       int64
}

func hashOf(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (s *Store) mediaFile(hash string) string {
	return filepath.Join(s.options.Media, hash[:2], hash)
}

// regular is the size of a plain file, and false for a link, a folder or nothing.
func regular(file string) (size int64, ok bool) {
	info, err := os.Lstat(file)
	if err != nil || !info.Mode().IsRegular() {
		return 0, false
	}
	return info.Size(), true
}

func (s *Store) hasFile(row *mediaRow) bool {
	if row == nil || s.options.Media == "" || !isHash(row.hash) {
		return false
	}
	size, ok := regular(s.mediaFile(row.hash))
	return ok && size == row.size
}

func (s *Store) mediaRow(session, hash string) (row *mediaRow, err error) {
	err = s.db.Each("SELECT mime, size FROM blob_refs WHERE session_id = ? AND hash = ?", func(v []any) error {
		mime, _ := sqlite.Text(v[0])
		row = &mediaRow{hash, mime, sqlite.Int(v[1])}
		return nil
	}, session, hash)
	return row, err
}

// known is which bytes a session keeps. Looking for one reads others whole that lie on the way there,
// so a request asks for them all at once.
type known struct {
	session string
	hashes  map[string]bool
}

// HasMedia tells whether a session keeps bytes under this hash that can be read.
func (s *Store) HasMedia(session, hash string) (bool, error) {
	if s.known == nil || s.known.session != session {
		found := &known{session, map[string]bool{}}
		if err := s.db.Each("SELECT hash FROM blobs WHERE session_id = ?", func(v []any) error {
			name, _ := sqlite.Text(v[0])
			found.hashes[name] = true
			return nil
		}, session); err != nil {
			return false, err
		}
		s.known = found
	}
	if s.known.hashes[hash] {
		return true, nil
	}
	row, err := s.mediaRow(session, hash)
	there := err == nil && s.hasFile(row)
	s.known.hashes[hash] = there
	return there, err
}

func (s *Store) exists(query string, values ...any) (bool, error) {
	found, err := s.db.Value(query, values...)
	return found != nil, err
}

// StoredMedia is where the bytes are that a session keeps: in a file, or here when the database has
// them.
type StoredMedia struct {
	Hash string `json:"hash"`
	Mime string `json:"mime"`
	File string `json:"file,omitzero"`
	Data []byte `json:"data,omitzero"`
}

// Stored looks for the bytes a session keeps under this hash. A file is only named, since the app
// reads it faster itself; it holds what it is named for.
func (s *Store) Stored(session, hash string) (found *StoredMedia, err error) {
	err = s.read(func() error {
		row, err := s.mediaRow(session, hash)
		if err != nil {
			return err
		}
		if s.hasFile(row) {
			if _, ok := s.mediaBytes(row); ok {
				found = &StoredMedia{Hash: hash, Mime: row.mime, File: s.mediaFile(hash)}
				return nil
			}
		}
		media, err := s.media(session, hash)
		if media != nil {
			found = &StoredMedia{Hash: hash, Mime: media.Mime, Data: media.Data}
		}
		return err
	})
	return found, err
}

// mediaBytes reads a file whose bytes are those it is named for.
func (s *Store) mediaBytes(row *mediaRow) ([]byte, bool) {
	data, err := os.ReadFile(s.mediaFile(row.hash))
	return data, err == nil && int64(len(data)) == row.size && hashOf(data) == row.hash
}

func (s *Store) media(session, hash string) (*Media, error) {
	row, err := s.mediaRow(session, hash)
	if err != nil {
		return nil, err
	}
	if row != nil && s.options.Media != "" {
		if s.hasFile(row) {
			if data, ok := s.mediaBytes(row); ok {
				return &Media{hash, row.mime, data}, nil
			}
		}
		s.log("warn", "External media %s of session %s is missing or unreadable", hash, session)
	}
	return s.mediaInside(session, hash)
}

func (s *Store) mediaInside(session, hash string) (found *Media, err error) {
	err = s.db.Each("SELECT mime, data FROM blobs WHERE session_id = ? AND hash = ?", func(v []any) error {
		mime, _ := sqlite.Text(v[0])
		data, _ := v[1].([]byte)
		found = &Media{hash, mime, data}
		return nil
	}, session, hash)
	return found, err
}

// putMedia keeps bytes for a session: in a file, whose hash it adds to `made` when it is new, or in
// the database when that cannot be written. The conversation counts more than where its image is.
func (s *Store) putMedia(session string, media Media, made map[string]bool) error {
	if !s.options.MediaInside && s.options.Media != "" {
		wrote, err := s.writeMedia(media)
		if err == nil {
			if wrote {
				made[media.Hash] = true
			}
			_, err := s.db.Exec("INSERT OR IGNORE INTO blob_refs (session_id, hash, mime, size) VALUES (?, ?, ?, ?)", session, media.Hash, media.Mime, len(media.Data))
			return err
		}
		if isFull(err) {
			return err
		}
		s.log("warn", "Keeping media in the database: %v", err)
	}
	return s.putInside(session, media)
}

func (s *Store) putInside(session string, media Media) error {
	data := media.Data
	if data == nil {
		data = []byte{} // No bytes are no NULL.
	}
	_, err := s.db.Exec("INSERT OR IGNORE INTO blobs (session_id, hash, mime, data) VALUES (?, ?, ?, ?)", session, media.Hash, media.Mime, data)
	return err
}

// writeMedia writes the bytes under their hash, unless a whole file has them: to another name
// first, read back and compared, so that a file is whole whenever it is there.
func (s *Store) writeMedia(media Media) (wrote bool, err error) {
	if !isHash(media.Hash) {
		return false, fmt.Errorf("invalid blob hash: %s", media.Hash)
	}
	if found := hashOf(media.Data); found != media.Hash {
		return false, fmt.Errorf("blob SHA-256 mismatch: expected %s, got %s", media.Hash, found)
	}
	target := s.mediaFile(media.Hash)
	if _, err := os.Lstat(target); err == nil {
		size, ok := regular(target)
		if !ok {
			return false, fmt.Errorf("refusing to write external blob over non-regular path: %s", target)
		}
		if size == int64(len(media.Data)) {
			if there, err := os.ReadFile(target); err == nil && hashOf(there) == media.Hash {
				return false, nil
			}
		}
	}
	folder := filepath.Dir(target)
	if err := os.MkdirAll(folder, 0o777); err != nil {
		return false, err
	}
	temporary := filepath.Join(folder, fmt.Sprintf(".%s.%d.%s.tmp", media.Hash, os.Getpid(), randomHex(6)))
	if err := writeWhole(temporary, media.Data); err != nil {
		os.Remove(temporary)
		return false, err
	}
	back, err := os.ReadFile(temporary)
	if err == nil && !bytes.Equal(back, media.Data) {
		err = fmt.Errorf("external blob temp verification failed for %s", media.Hash)
	}
	if err == nil {
		err = rename(temporary, target)
	}
	if err != nil {
		os.Remove(temporary)
		return false, err
	}
	return true, nil
}

func randomHex(bytes int) string {
	random := make([]byte, bytes)
	rand.Read(random)
	return hex.EncodeToString(random)
}

// writeWhole makes a new file and waits until its bytes are on the disk.
func writeWhole(name string, data []byte) error {
	file, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o666)
	if err != nil {
		return err
	}
	_, err = file.Write(data)
	if err == nil {
		err = file.Sync()
	}
	return errors.Join(err, file.Close())
}

// kept is the media of a session that outlives the rows that are written anew.
type kept struct {
	before []string // Every file the session named.
	files  []mediaRow
	inside []Media
}

func (s *Store) keptMedia(session string, hashes map[string]bool) (k kept, err error) {
	if k.before, err = s.texts("SELECT hash FROM blob_refs WHERE session_id = ?", session); err != nil {
		return k, err
	}
	for _, hash := range slices.Sorted(maps.Keys(hashes)) {
		row, err := s.mediaRow(session, hash)
		if err != nil {
			return k, err
		}
		if s.hasFile(row) {
			k.files = append(k.files, *row)
			continue
		}
		inside, err := s.mediaInside(session, hash)
		if err != nil {
			return k, err
		}
		if inside != nil {
			k.inside = append(k.inside, *inside)
		}
	}
	return k, nil
}

func (s *Store) restoreMedia(session string, k kept) error {
	for _, row := range k.files {
		if _, err := s.db.Exec("INSERT OR IGNORE INTO blob_refs (session_id, hash, mime, size) VALUES (?, ?, ?, ?)", session, row.hash, row.mime, row.size); err != nil {
			return err
		}
	}
	for _, media := range k.inside {
		if err := s.putInside(session, media); err != nil {
			return err
		}
	}
	return nil
}

// dropMedia takes one session's bytes away and adds a file it named to `lone`.
func (s *Store) dropMedia(session, hash string, lone map[string]bool) error {
	if _, err := s.db.Exec("DELETE FROM blobs WHERE session_id = ? AND hash = ?", session, hash); err != nil {
		return err
	}
	removed, err := s.db.Exec("DELETE FROM blob_refs WHERE session_id = ? AND hash = ?", session, hash)
	if removed > 0 {
		lone[hash] = true
	}
	return err
}

// whileNoneWrites runs work under SQLite's write lock, so that no other connection names a file
// meanwhile.
func (s *Store) whileNoneWrites(run func() error) error {
	if err := s.db.Script("BEGIN IMMEDIATE"); err != nil {
		return err
	}
	defer s.db.Script("ROLLBACK") // Nothing was written.
	return run()
}

// pruneMedia removes the files of these hashes that no session names any more.
func (s *Store) pruneMedia(hashes map[string]bool) error {
	if s.options.Media == "" || len(hashes) == 0 {
		return nil
	}
	return s.whileNoneWrites(func() error {
		for hash := range hashes {
			if !isHash(hash) {
				continue
			}
			named, err := s.exists("SELECT 1 FROM blob_refs WHERE hash = ? LIMIT 1", hash)
			if err != nil {
				return err
			}
			file := s.mediaFile(hash)
			if _, ok := regular(file); !named && ok && os.Remove(file) == nil {
				os.Remove(filepath.Dir(file)) // Only when it is empty.
			}
		}
		return nil
	})
}

// SweepMedia removes the files no session names, which a crash leaves between a file and its row,
// and tells how many.
func (s *Store) SweepMedia() (removed int, err error) {
	if s.options.Media == "" || s.keepsMedia {
		return 0, nil
	}
	err = s.read(func() error {
		return s.whileNoneWrites(func() error {
			all, err := s.texts("SELECT DISTINCT hash FROM blob_refs")
			if err != nil {
				return err
			}
			named := make(map[string]bool, len(all))
			for _, hash := range all {
				named[hash] = true
			}
			removed, err = s.sweep(named)
			return err
		})
	})
	return removed, err
}

func (s *Store) sweep(named map[string]bool) (removed int, err error) {
	shards, err := os.ReadDir(s.options.Media)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	var lone, folders []string
	for _, shard := range shards {
		if !shard.IsDir() || !isShard(shard.Name()) {
			continue
		}
		folder := filepath.Join(s.options.Media, shard.Name())
		files, err := os.ReadDir(folder)
		if err != nil {
			continue
		}
		folders = append(folders, folder)
		for _, file := range files {
			name := file.Name()
			if !file.Type().IsRegular() {
				continue
			}
			if isHash(name) {
				if strings.HasPrefix(name, shard.Name()) && !named[name] {
					lone = append(lone, filepath.Join(folder, name))
				}
			} else if info, err := file.Info(); isTemporary(name) && err == nil &&
				time.UnixMilli(s.now()).Sub(info.ModTime()) >= oldTemporary && os.Remove(filepath.Join(folder, name)) == nil {
				removed++
			}
		}
	}
	// A crash leaves a few. When most have no row, the database is likely another one than they
	// belong to, such as a restored copy.
	if len(lone) > max(mostLone, len(named)) {
		s.log("warn", "%d media files belong to no session here and were left alone", len(lone))
		lone = nil
	}
	for _, file := range lone {
		if os.Remove(file) == nil {
			removed++
		}
	}
	for _, folder := range folders {
		os.Remove(folder) // Only when it is empty.
	}
	return removed, nil
}

// texts reads the first column of every row.
func (s *Store) texts(query string, values ...any) (all []string, err error) {
	err = s.db.Each(query, func(v []any) error {
		text, _ := sqlite.Text(v[0])
		all = append(all, text)
		return nil
	}, values...)
	return all, err
}

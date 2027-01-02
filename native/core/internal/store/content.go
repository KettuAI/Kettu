package store

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// The bytes of the artifacts' files are kept once for each hash, which any number of versions name.
// Each is called <hash>.html whatever it holds, as when a version was one page.
const contentSuffix = ".html"

var isUnfinished = regexp.MustCompile(`^[0-9a-f]{64}\.html\.[0-9a-f]+\.tmp$`).MatchString

func (s *Store) contentFile(hash string) string {
	return filepath.Join(s.options.Content, hash[:2], hash+contentSuffix)
}

// putContent writes the bytes unless they are there: to another name first, so that a file is whole
// whenever it is there.
func (s *Store) putContent(hash string, data []byte) error {
	file := s.contentFile(hash)
	if _, err := os.Stat(file); err == nil {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(file), 0o777); err != nil {
		return err
	}
	temporary := file + "." + randomHex(4) + ".tmp"
	err := writeWhole(temporary, data)
	if err == nil {
		err = rename(temporary, file)
	}
	if err != nil {
		os.Remove(temporary)
	}
	return err
}

// removeContent removes the bytes no version names any more. What cannot be removed now goes with the
// next sweep.
func (s *Store) removeContent(hash string) {
	if isHash(hash) {
		file := s.contentFile(hash)
		os.Remove(file)
		os.Remove(filepath.Dir(file)) // Only when it is empty.
	}
}

// sweepContent removes every file whose hash no version names, and those of unfinished writes, and
// tells how many. Files of other names stay.
func (s *Store) sweepContent() (removed int, err error) {
	if s.options.Content == "" || s.keepsContent {
		return 0, nil
	}
	shards, err := os.ReadDir(s.options.Content)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	all, err := s.texts("SELECT DISTINCT hash FROM artifact_files")
	if err != nil {
		return 0, err
	}
	named := make(map[string]bool, len(all))
	for _, hash := range all {
		named[hash] = true
	}
	for _, shard := range shards {
		if !shard.IsDir() || !isShard(shard.Name()) {
			continue
		}
		folder := filepath.Join(s.options.Content, shard.Name())
		files, err := os.ReadDir(folder)
		if err != nil {
			return removed, err
		}
		for _, file := range files {
			hash, is := strings.CutSuffix(file.Name(), contentSuffix)
			lone := is && isHash(hash) && !(named[hash] && strings.HasPrefix(hash, shard.Name()))
			if file.Type().IsRegular() && (lone || isUnfinished(file.Name())) && os.Remove(filepath.Join(folder, file.Name())) == nil {
				removed++
			}
		}
		os.Remove(folder) // Only when it is empty.
	}
	return removed, nil
}

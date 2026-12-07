package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type Recorder struct {
	mu      sync.Mutex
	dir     string
	curDate string
	file    *os.File
	events  *EventWriter
	loc     *time.Location
}

func NewRecorder(dataDir string, events *EventWriter) (*Recorder, error) {
	var dir string
	if dataDir != "" {
		dir = filepath.Join(dataDir, "gateway")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, fmt.Errorf("create gateway log directory: %w", err)
		}
	}
	return &Recorder{
		dir:    dir,
		events: events,
		loc:    time.Local,
	}, nil
}

func (r *Recorder) Record(rec RequestRecord) error {
	var writeErr error
	if r.dir != "" {
		line, err := json.Marshal(rec)
		if err != nil {
			return err
		}
		line = append(line, '\n')
		date := time.UnixMilli(rec.Start).In(r.loc).Format("2006-01-02")

		r.mu.Lock()
		if err := r.ensureFileLocked(date); err != nil {
			writeErr = err
		} else if _, err := r.file.Write(line); err != nil {
			writeErr = err
		}
		r.mu.Unlock()
	}

	if r.events != nil {
		_ = r.events.Emit(RequestEndEvent{
			Type:          "request.end",
			RequestRecord: rec,
		})
	}
	return writeErr
}

func (r *Recorder) ensureFileLocked(date string) error {
	if r.file != nil && r.curDate == date {
		return nil
	}
	if r.file != nil {
		_ = r.file.Close()
		r.file = nil
		r.curDate = ""
	}
	if err := os.MkdirAll(r.dir, 0o700); err != nil {
		return err
	}
	name := filepath.Join(r.dir, fmt.Sprintf("requests-%s.jsonl", date))
	f, err := os.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	r.file = f
	r.curDate = date
	return nil
}

func (r *Recorder) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.file == nil {
		return nil
	}
	err := r.file.Close()
	r.file = nil
	r.curDate = ""
	return err
}

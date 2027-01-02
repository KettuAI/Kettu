// Package sqlite opens SQLite databases on one connection each and keeps their statements ready.
package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"net/url"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	driversqlite "modernc.org/sqlite"
)

// SQLite's primary result codes, the low byte of an error's code.
const (
	Busy       = 5
	Locked     = 6
	IOErr      = 10
	Corrupt    = 11
	Full       = 13
	Constraint = 19
	NotADB     = 26
)

// DB is one connection. It is not safe for use by several goroutines at once.
type DB struct {
	pool       *sql.DB
	conn       *sql.Conn
	statements map[string]*sql.Stmt
}

// Row is one result row by column name. Its values are nil, int64, float64, string or []byte.
type Row map[string]any

// Open opens a database for reading and writing, creating the file when there is none.
func Open(file string) (*DB, error) { return open(file, "rwc", 0) }

// OpenReadOnly opens an agent's own database, waiting up to `wait` for its writer.
func OpenReadOnly(file string, wait time.Duration) (*DB, error) { return open(file, "ro", wait) }

func open(file, mode string, wait time.Duration) (*DB, error) {
	pool, err := sql.Open("sqlite", address(file, mode, wait))
	if err != nil {
		return nil, err
	}
	pool.SetMaxOpenConns(1)
	conn, err := pool.Conn(context.Background())
	if err != nil {
		pool.Close()
		return nil, err
	}
	return &DB{pool: pool, conn: conn, statements: map[string]*sql.Stmt{}}, nil
}

func address(file, mode string, wait time.Duration) string {
	path := filepath.ToSlash(file)
	if runtime.GOOS == "windows" && !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	escaped := (&url.URL{Path: path}).EscapedPath()
	return fmt.Sprintf("file:%s?mode=%s&_pragma=busy_timeout(%d)", escaped, mode, wait.Milliseconds())
}

// Code is an error's primary SQLite result code, or 0 when SQLite did not raise it.
func Code(err error) int {
	var failure *driversqlite.Error
	if errors.As(err, &failure) {
		return failure.Code() & 0xff
	}
	return 0
}

// IsBusy tells whether another program held the database for too long.
func IsBusy(err error) bool { c := Code(err); return c == Busy || c == Locked }

// Close ends the connection.
func (db *DB) Close() error {
	for _, statement := range db.statements {
		statement.Close()
	}
	err := db.conn.Close()
	return errors.Join(err, db.pool.Close())
}

// Script runs statements that take no values and give no rows.
func (db *DB) Script(text string) error {
	_, err := db.conn.ExecContext(context.Background(), text)
	return err
}

func (db *DB) prepare(text string) (*sql.Stmt, error) {
	if statement, ok := db.statements[text]; ok {
		return statement, nil
	}
	statement, err := db.conn.PrepareContext(context.Background(), text)
	if err != nil {
		return nil, err
	}
	db.statements[text] = statement
	return statement, nil
}

// Prepare readies a statement, so that one the database has no table or column for fails here.
func (db *DB) Prepare(text string) error {
	_, err := db.prepare(text)
	return err
}

// Forget gives up a statement that is not likely to come again.
func (db *DB) Forget(text string) {
	if statement, ok := db.statements[text]; ok {
		statement.Close()
		delete(db.statements, text)
	}
}

// Exec runs one statement, kept ready for the next time, and returns how many rows it changed.
func (db *DB) Exec(text string, values ...any) (int64, error) {
	statement, err := db.prepare(text)
	if err != nil {
		return 0, err
	}
	result, err := statement.Exec(values...)
	if err != nil {
		return 0, err
	}
	return result.RowsAffected()
}

// Each calls `row` with every row of a query. The slice is used again for the next row. Another
// statement may run meanwhile, unless it changes what the query reads. The driver turns the text of
// a column declared as a DATE, DATETIME or TIMESTAMP into a time, which loses how it was written, so
// such a column is refused: select it as `+name`.
func (db *DB) Each(text string, row func(values []any) error, values ...any) error {
	statement, err := db.prepare(text)
	if err != nil {
		return err
	}
	rows, err := statement.Query(values...)
	if err != nil {
		return err
	}
	defer rows.Close()
	names, err := rows.Columns()
	if err != nil {
		return err
	}
	found := make([]any, len(names))
	into := make([]any, len(names))
	for i := range found {
		into[i] = column{&found[i]}
	}
	for rows.Next() {
		if err := rows.Scan(into...); err != nil {
			return err
		}
		if err := untimed(names, found); err != nil {
			return err
		}
		if err := row(found); err != nil {
			return err
		}
	}
	return rows.Err()
}

// All returns every row of a query by column name.
func (db *DB) All(text string, values ...any) ([]Row, error) {
	statement, err := db.prepare(text)
	if err != nil {
		return nil, err
	}
	rows, err := statement.Query(values...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	var all []Row
	for rows.Next() {
		found := make([]any, len(names))
		into := make([]any, len(names))
		for i := range found {
			into[i] = &found[i]
		}
		if err := rows.Scan(into...); err != nil {
			return nil, err
		}
		if err := untimed(names, found); err != nil {
			return nil, err
		}
		row := make(Row, len(names))
		for i, name := range names {
			row[name] = found[i]
		}
		all = append(all, row)
	}
	return all, rows.Err()
}

// column takes a value as the driver gives it. The driver makes a new one for each row, so it need
// not be copied again, as it would be for a plain pointer.
type column struct{ to *any }

func (c column) Scan(value any) error {
	*c.to = value
	return nil
}

func untimed(names []string, values []any) error {
	for i, value := range values {
		if _, ok := value.(time.Time); ok {
			return fmt.Errorf("column %s is declared as a time; select it as +%s", names[i], names[i])
		}
	}
	return nil
}

// Value returns the first column of the first row, or nil when there is none.
func (db *DB) Value(text string, values ...any) (value any, err error) {
	stop := errors.New("found")
	err = db.Each(text, func(row []any) error {
		value = row[0]
		return stop
	}, values...)
	if err == stop {
		err = nil
	}
	return value, err
}

// Pragma reads a setting that is a number; one that cannot be read is 0.
func (db *DB) Pragma(name string) (int64, error) {
	var value any
	err := db.conn.QueryRowContext(context.Background(), "PRAGMA "+name).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return Int(value), err
}

// Transaction runs `run` in one transaction and undoes it all when it fails.
func (db *DB) Transaction(run func() error) (err error) {
	if _, err := db.Exec("BEGIN"); err != nil {
		return err
	}
	defer func() {
		if failure := recover(); failure != nil {
			_ = db.Script("ROLLBACK")
			panic(failure)
		}
	}()
	if err := run(); err != nil {
		// SQLite ends the transaction itself after some errors; the first error matters.
		_ = db.Script("ROLLBACK")
		return err
	}
	if _, err := db.Exec("COMMIT"); err != nil {
		_ = db.Script("ROLLBACK")
		return err
	}
	return nil
}

// Int reads a column as a whole number; NULL and text are 0.
func Int(value any) int64 {
	switch v := value.(type) {
	case int64:
		return v
	case float64:
		if v >= math.MinInt64 && v <= math.MaxInt64 {
			return int64(v)
		}
	}
	return 0
}

// Float reads a column as a number; NULL and text are 0.
func Float(value any) float64 {
	switch v := value.(type) {
	case int64:
		return float64(v)
	case float64:
		return v
	}
	return 0
}

// Text reads a text column; ok is false for NULL and every other type.
func Text(value any) (text string, ok bool) {
	text, ok = value.(string)
	return text, ok
}

// TextOrNil reads a text column that may be NULL.
func TextOrNil(value any) *string {
	if text, ok := value.(string); ok {
		return &text
	}
	return nil
}

// IntOrNil reads a number column that may be NULL.
func IntOrNil(value any) *int64 {
	switch value.(type) {
	case int64, float64:
		n := Int(value)
		return &n
	}
	return nil
}

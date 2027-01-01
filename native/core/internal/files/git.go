package files

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

// gitTime is how long one command may take.
const gitTime = 10 * time.Second

// What the repository says must run no program of its own: a project is listed before the user has
// said that it can be trusted.
var safeConfig = [][2]string{
	{"core.fsmonitor", "false"},
	{"core.pager", "cat"},
	{"core.alternateRefsCommand", ""},
	{"core.hooksPath", os.DevNull},
	{"core.sshCommand", ""},
	{"core.askPass", ""},
	{"protocol.ext.allow", "never"},
	{"gc.auto", "0"},
	{"maintenance.auto", "false"},
}

// git is the user's Git and the environment it runs in.
type git struct {
	file string // Empty without one.
	env  []string
}

func newGit(name string, env map[string]string) *git {
	env = withSafeConfig(env)
	g := &git{file: name}
	for key, value := range env {
		g.env = append(g.env, key+"="+value)
	}
	slices.Sort(g.env)
	if name != "" && !filepath.IsAbs(name) {
		g.file = lookUp(name, env["PATH"])
	}
	return g
}

func withSafeConfig(env map[string]string) map[string]string {
	safe := make(map[string]string, len(env)+2*len(safeConfig)+4)
	for key, value := range env {
		safe[key] = value
	}
	count, err := strconv.Atoi(env["GIT_CONFIG_COUNT"])
	if err != nil || count < 0 {
		count = 0
	}
	for _, setting := range safeConfig {
		safe["GIT_CONFIG_KEY_"+strconv.Itoa(count)] = setting[0]
		safe["GIT_CONFIG_VALUE_"+strconv.Itoa(count)] = setting[1]
		count++
	}
	safe["GIT_CONFIG_COUNT"] = strconv.Itoa(count)
	safe["GIT_NO_LAZY_FETCH"] = "1"
	safe["GIT_ALLOW_PROTOCOL"] = "none"
	safe["GIT_OPTIONAL_LOCKS"] = "0"
	return safe
}

// lookUp finds a command in the folders of a PATH; only whole paths count, so that nothing in a
// project is taken for it.
func lookUp(name, path string) string {
	for _, folder := range filepath.SplitList(path) {
		if !filepath.IsAbs(folder) {
			continue
		}
		file := filepath.Join(folder, name)
		if info, err := os.Stat(file); err == nil && info.Mode().IsRegular() && info.Mode()&0o111 != 0 {
			return file
		}
	}
	return ""
}

func (g *git) variable(name string) string {
	for _, entry := range g.env {
		if value, ok := strings.CutPrefix(entry, name+"="); ok {
			return value
		}
	}
	return ""
}

// errNoAnswer says that Git ended with an error, as it does where there is no repository.
var errNoAnswer = errors.New("git has no answer here")

// gitError says that Git could not be run to its end.
type gitError struct {
	Label   string `json:"label"`
	Failure string `json:"failure"`
	Message string `json:"message"`
	Stderr  string `json:"stderr"`
}

func (e *gitError) Error() string { return e.Label + ": " + e.Message }

func (g *git) command(ctx context.Context, folder string, args ...string) *exec.Cmd {
	command := exec.CommandContext(ctx, g.file, append([]string{"-c", "core.quotepath=off"}, args...)...)
	command.Dir = folder
	command.Env = g.env
	command.WaitDelay = time.Second
	hide(command)
	return command
}

// run gives the output of a command to `read` as it comes.
func (g *git) run(folder string, read func(*bufio.Reader) error, args ...string) error {
	if g.file == "" {
		return errNoAnswer
	}
	ctx, cancel := context.WithTimeout(context.Background(), gitTime)
	defer cancel()
	command := g.command(ctx, folder, args...)
	stderr := &firstBytes{most: 2_000}
	command.Stderr = stderr
	fail := func(kind string, err error) error {
		return &gitError{"git " + args[0], kind, err.Error(), stderr.String()}
	}
	out, err := command.StdoutPipe()
	if err != nil {
		return fail("error", err)
	}
	if err := command.Start(); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return errNoAnswer // Git is gone, or the folder is, which the next look at it tells.
		}
		return fail("error", err)
	}
	reading := read(bufio.NewReaderSize(out, 64<<10))
	if reading != nil {
		cancel()
	}
	err = command.Wait()
	var exit *exec.ExitError
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return fail("timeout", errors.New("timed out after "+strconv.Itoa(int(gitTime.Milliseconds()))+" ms"))
	case reading != nil:
		return fail("error", reading)
	case errors.As(err, &exit) && exit.Exited():
		return errNoAnswer
	case err != nil:
		return fail("error", err)
	}
	return nil
}

// output is all a command writes.
func (g *git) output(folder string, args ...string) (string, error) {
	var text []byte
	err := g.run(folder, func(out *bufio.Reader) (err error) {
		text, err = io.ReadAll(out)
		return err
	}, args...)
	return string(text), err
}

// eachNUL calls `each` with every part of an output that ends with a NUL.
func eachNUL(out *bufio.Reader, each func(part []byte)) error {
	var long []byte
	for {
		part, err := out.ReadSlice(0)
		switch {
		case err == nil:
			if long != nil {
				part = append(long, part...)
				long = nil
			}
			each(part[:len(part)-1])
		case errors.Is(err, bufio.ErrBufferFull):
			long = append(long, part...)
		case err == io.EOF:
			return nil
		default:
			return err
		}
	}
}

// firstBytes keeps the start of what is written to it.
type firstBytes struct {
	bytes.Buffer
	most int
}

func (b *firstBytes) Write(part []byte) (int, error) {
	if room := b.most - b.Len(); room > 0 {
		b.Buffer.Write(part[:min(room, len(part))])
	}
	return len(part), nil
}

// asker is a `git check-ignore` that stays open and says of path after path whether the repository's
// rules ignore it, so that Git alone decides what they mean.
type asker struct {
	cancel context.CancelFunc
	in     io.WriteCloser
	out    *bufio.Reader
	ended  chan struct{}
	// last is the folder of the path asked last. The rules in it and above stay as Git read them.
	last string
}

func (g *git) ask(folder string, withIndex bool) (*asker, error) {
	args := []string{"check-ignore", "-z", "--stdin", "--verbose", "--non-matching"}
	if !withIndex {
		args = append(args, "--no-index") // Only names that are not in the index are asked for.
	}
	ctx, cancel := context.WithCancel(context.Background())
	command := g.command(ctx, folder, args...)
	in, err := command.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	out, err := command.StdoutPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	if err := command.Start(); err != nil {
		cancel()
		return nil, err
	}
	a := &asker{cancel: cancel, in: in, out: bufio.NewReaderSize(out, 16<<10), ended: make(chan struct{})}
	go func() {
		<-ctx.Done()
		command.Wait()
		close(a.ended)
	}()
	return a, nil
}

// ignored answers for each of the paths, which are relative to the asker's folder.
func (a *asker) ignored(paths []string) ([]bool, error) {
	stop := time.AfterFunc(gitTime+time.Duration(len(paths))*time.Millisecond, a.cancel)
	defer stop.Stop()
	var questions []byte
	for _, path := range paths {
		if path[0] == ':' {
			questions = append(questions, "./"...) // Git takes a colon in front for a sign to itself.
		}
		questions = append(append(questions, path...), 0)
	}
	// Written beside the reading, since either pipe can fill up.
	wrote := make(chan error, 1)
	go func() {
		_, err := a.in.Write(questions)
		wrote <- err
	}()
	answers := make([]bool, len(paths))
	for i := range paths {
		// The file and line of the rule, the rule and the path.
		for field := range 4 {
			part, err := a.out.ReadSlice(0)
			if errors.Is(err, bufio.ErrBufferFull) {
				rest, next := a.out.ReadBytes(0)
				part, err = append(slices.Clone(part), rest...), next
			}
			if err != nil {
				a.cancel()
				return nil, err
			}
			if field == 2 {
				answers[i] = len(part) > 1 && part[0] != '!'
			}
		}
	}
	a.last = folderOf(paths[len(paths)-1])
	return answers, <-wrote
}

// close ends the asker and waits until it has let go of its folder.
func (a *asker) close() {
	a.in.Close()
	a.cancel()
	<-a.ended
}

package terminal

import (
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Several lines run as one in a shell that takes no bracketed paste. PowerShell reads them from a
// file of ours and runs them in the terminal's own scope, so the folder, variables and functions
// they set stay. The text is read, not run as a script file, so no execution policy applies.

func isPowerShell(shell string) bool {
	switch strings.ToLower(shell) {
	case "pwsh", "pwsh-preview", "powershell":
		return true
	}
	return false
}

// runsOnlyLines: cmd reads its commands line by line, and a batch file reads the same text
// differently.
func runsOnlyLines(shell string) bool { return strings.EqualFold(shell, "cmd") }

// powerShellText is `text` as one literal PowerShell string. PowerShell takes the typographic single
// quotes for the plain one, so they are doubled too.
func powerShellText(text string) (string, error) {
	var out strings.Builder
	out.WriteByte('\'')
	for _, r := range text {
		if r < 0x20 || r == 0x7f {
			return "", errors.New("A path holds control characters") //nolint:staticcheck // The user sees it.
		}
		out.WriteRune(r)
		if r == '\'' || r >= 0x2018 && r <= 0x201b {
			out.WriteRune(r)
		}
	}
	out.WriteByte('\'')
	return out.String(), nil
}

// powerShellBlockLine is the line that reads the file, deletes it, and only then runs what it held.
func powerShellBlockLine(path string) (string, error) {
	file, err := powerShellText(path)
	return `. ([scriptblock]::Create((& { Get-Content -LiteralPath ` + file +
		` -Raw -Encoding UTF8 -ErrorAction Stop; Remove-Item -LiteralPath ` + file + ` -Force })))`, err
}

// writeBlock puts the lines of a block into a file of its own and answers what to type for them.
func writeBlock(folder, block string) (path, line string, err error) {
	path = filepath.Join(folder, fmt.Sprintf("kettu-block-%s.txt", strings.ToLower(rand.Text())))
	if line, err = powerShellBlockLine(path); err != nil {
		return "", "", err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", "", err
	}
	_, err = file.WriteString(block)
	if err = errors.Join(err, file.Close()); err != nil {
		os.Remove(path)
		return "", "", err
	}
	return path, line, nil
}

package pipe

import "os"

// Stdin is what the app sends.
func Stdin() *os.File { return os.Stdin }

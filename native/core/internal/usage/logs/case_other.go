//go:build !darwin

package logs

func onDiskCase(path string) string { return path }

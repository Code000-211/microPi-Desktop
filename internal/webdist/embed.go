// Package webdist embeds the built frontend assets served by upi-daemon.
package webdist

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var raw embed.FS

// FS returns the embedded frontend filesystem rooted at dist/.
func FS() (fs.FS, error) {
	return fs.Sub(raw, "dist")
}

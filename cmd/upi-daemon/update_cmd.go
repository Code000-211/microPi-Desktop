package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/Code000-211/microPi-Desktop/internal/daemon"
	"github.com/MichaelKinsy/PiG/coding"
)

func formatVersionLine() string {
	return fmt.Sprintf("upi-daemon %s (µPi %s)", daemon.DesktopVersion, coding.MicroPiVersion)
}

func runUpdateCommand(args []string, stdout, stderr io.Writer, opts daemon.SelfUpdateOptions) int {
	fs := flag.NewFlagSet("update", flag.ContinueOnError)
	fs.SetOutput(stderr)
	checkOnly := fs.Bool("check", false, "Only check for updates without installing")
	force := fs.Bool("force", false, "Reinstall even if already on the latest release")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	status, err := daemon.CheckSelfUpdate(ctx, opts)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "upi-daemon update: %v\n", err)
		return 1
	}

	if *checkOnly {
		if status.UpdateAvailable {
			_, _ = fmt.Fprintf(stdout, "Update available: %s -> %s (%s)\n", status.CurrentVersion, status.LatestVersion, status.ReleaseURL)
		} else {
			_, _ = fmt.Fprintf(stdout, "upi-daemon is up to date (%s; latest release: %s)\n", status.CurrentVersion, status.LatestVersion)
		}
		return 0
	}

	if !status.UpdateAvailable && !*force && status.CurrentVersion != "dev" {
		_, _ = fmt.Fprintf(stdout, "upi-daemon is already up to date (%s)\n", status.CurrentVersion)
		return 0
	}

	if !status.CanUpdate {
		_, _ = fmt.Fprintf(stderr, "upi-daemon update: cannot update (%s)\n", status.Reason)
		return 1
	}

	_, _ = fmt.Fprintf(stdout, "Updating upi-daemon %s -> %s...\n", status.CurrentVersion, status.LatestVersion)
	res, err := daemon.ApplySelfUpdate(ctx, opts)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "upi-daemon update: %v\n", err)
		return 1
	}
	_, _ = fmt.Fprintf(stdout, "Updated upi-daemon (%s -> %s) at %s\n", res.PreviousVersion, res.InstalledVersion, res.ExePath)
	_, _ = fmt.Fprintln(stdout, "Restart any running upi-daemon process to use the new version.")
	return 0
}

func execRestartSelf() error {
	if runtime.GOOS != "linux" {
		return fmt.Errorf("in-place restart is only supported on Linux (running %s)", runtime.GOOS)
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	return syscall.Exec(exe, os.Args, os.Environ())
}

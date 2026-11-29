package daemon

import (
	"bufio"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// SSHHost describes one concrete Host entry parsed from ~/.ssh/config.
type SSHHost struct {
	Alias    string `json:"alias"`
	HostName string `json:"hostName,omitempty"`
	User     string `json:"user,omitempty"`
	Port     int    `json:"port,omitempty"`
}

// ParseSSHConfig reads ~/.ssh/config (or path if non-empty) and returns concrete Host entries.
// Wildcard patterns (*, ?, !) are skipped. Missing config files return an empty list without error.
func ParseSSHConfig(path string) ([]SSHHost, error) {
	if path == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return []SSHHost{}, nil
		}
		path = filepath.Join(home, ".ssh", "config")
	}
	visited := make(map[string]bool)
	seen := make(map[string]int)
	var hosts []SSHHost
	if err := parseSSHFile(path, visited, seen, &hosts); err != nil {
		return nil, err
	}
	if hosts == nil {
		hosts = []SSHHost{}
	}
	return hosts, nil
}

func parseSSHFile(path string, visited map[string]bool, seen map[string]int, hosts *[]SSHHost) error {
	clean := filepath.Clean(path)
	if visited[clean] {
		return nil
	}
	visited[clean] = true

	f, err := os.Open(clean)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	defer func() { _ = f.Close() }()

	baseDir := filepath.Dir(clean)
	var current []int

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if idx := strings.IndexByte(line, '#'); idx >= 0 {
			line = strings.TrimSpace(line[:idx])
		}
		key, val := splitSSHDirective(line)
		if key == "" || val == "" {
			continue
		}
		switch strings.ToLower(key) {
		case "include":
			for pattern := range strings.FieldsSeq(val) {
				if !filepath.IsAbs(pattern) {
					pattern = filepath.Join(baseDir, pattern)
				}
				matches, _ := filepath.Glob(pattern)
				slices.Sort(matches)
				for _, m := range matches {
					if err := parseSSHFile(m, visited, seen, hosts); err != nil {
						return err
					}
				}
			}
		case "host":
			current = current[:0]
			for alias := range strings.FieldsSeq(val) {
				if strings.ContainsAny(alias, "*?!") {
					continue
				}
				idx, exists := seen[alias]
				if !exists {
					idx = len(*hosts)
					seen[alias] = idx
					*hosts = append(*hosts, SSHHost{Alias: alias})
				}
				current = append(current, idx)
			}
		case "match":
			current = current[:0]
		case "hostname":
			for _, idx := range current {
				if (*hosts)[idx].HostName == "" {
					(*hosts)[idx].HostName = val
				}
			}
		case "user":
			for _, idx := range current {
				if (*hosts)[idx].User == "" {
					(*hosts)[idx].User = val
				}
			}
		case "port":
			if port, err := strconv.Atoi(val); err == nil && port > 0 {
				for _, idx := range current {
					if (*hosts)[idx].Port == 0 {
						(*hosts)[idx].Port = port
					}
				}
			}
		}
	}
	return scanner.Err()
}

func splitSSHDirective(line string) (string, string) {
	if i := strings.IndexAny(line, " \t="); i >= 0 {
		key := strings.TrimSpace(line[:i])
		val := strings.TrimSpace(strings.TrimLeft(line[i:], " \t="))
		return key, val
	}
	return "", ""
}

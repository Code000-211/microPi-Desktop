package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/MichaelKinsy/PiG/coding"
)

const defaultNPMRegistry = "https://registry.npmjs.org"

// PiCatalogHit represents one package returned by the pi.dev catalog (npm keywords:pi-package).
type PiCatalogHit struct {
	Name            string   `json:"name"`
	Version         string   `json:"version"`
	Description     string   `json:"description"`
	Kinds           []string `json:"kinds"`
	WeeklyDownloads *int64   `json:"weeklyDownloads,omitempty"`
	NPM             string   `json:"npm,omitempty"`
	Homepage        string   `json:"homepage,omitempty"`
	Repository      string   `json:"repository,omitempty"`
	Date            string   `json:"date,omitempty"`
}

type npmSearchResponse struct {
	Objects []struct {
		Downloads *struct {
			Weekly int64 `json:"weekly"`
		} `json:"downloads"`
		Package struct {
			Name        string   `json:"name"`
			Version     string   `json:"version"`
			Description string   `json:"description"`
			Keywords    []string `json:"keywords"`
			Date        string   `json:"date"`
			Links       struct {
				NPM        string `json:"npm"`
				Homepage   string `json:"homepage"`
				Repository string `json:"repository"`
			} `json:"links"`
		} `json:"package"`
	} `json:"objects"`
}

// SearchPiCatalog queries the npm registry for packages tagged with keywords:pi-package,
// matching pi.dev/packages and Moebius's registry search.
func SearchPiCatalog(ctx context.Context, client *http.Client, registryBase, query, kind string, limit int) ([]PiCatalogHit, error) {
	if registryBase == "" {
		registryBase = defaultNPMRegistry
	}
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	kind = strings.ToLower(strings.TrimSpace(kind))
	if kind == "all" {
		kind = ""
	}
	size := limit
	if kind != "" {
		size = 120
	}

	text := "keywords:pi-package"
	if q := strings.TrimSpace(query); q != "" {
		text += " " + q
	}
	u := fmt.Sprintf("%s/-/v1/search?text=%s&size=%d",
		strings.TrimRight(registryBase, "/"),
		url.QueryEscape(text),
		size,
	)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "microPi-Desktop/0.1")

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("npm registry returned HTTP %d", resp.StatusCode)
	}

	var parsed npmSearchResponse
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return nil, err
	}

	hits := make([]PiCatalogHit, 0, min(len(parsed.Objects), limit))
	for _, obj := range parsed.Objects {
		p := obj.Package
		kinds := classifyPiKinds(p.Keywords)
		if kind != "" && !slices.Contains(kinds, kind) {
			continue
		}
		var weekly *int64
		if obj.Downloads != nil {
			w := obj.Downloads.Weekly
			weekly = &w
		}
		hits = append(hits, PiCatalogHit{
			Name:            p.Name,
			Version:         p.Version,
			Description:     p.Description,
			Kinds:           kinds,
			WeeklyDownloads: weekly,
			NPM:             p.Links.NPM,
			Homepage:        p.Links.Homepage,
			Repository:      p.Links.Repository,
			Date:            p.Date,
		})
		if len(hits) >= limit {
			break
		}
	}
	return hits, nil
}

func classifyPiKinds(keywords []string) []string {
	var kinds []string
	add := func(k string) {
		if !slices.Contains(kinds, k) {
			kinds = append(kinds, k)
		}
	}
	for _, kw := range keywords {
		switch strings.ToLower(strings.TrimSpace(kw)) {
		case "pi-extension", "extension", "extensions":
			add("extension")
		case "pi-skill", "skill", "skills":
			add("skill")
		case "pi-theme", "theme", "themes":
			add("theme")
		case "pi-prompt", "prompt", "prompts":
			add("prompt")
		}
	}
	if len(kinds) == 0 {
		kinds = []string{"extension"}
	}
	return kinds
}

func (s *Server) packageManagerFor(cwd string) (*coding.PackageManager, *coding.AgentSessionServices, error) {
	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:      cwd,
		AgentDir: s.agentDir,
	})
	if err != nil {
		return nil, nil, err
	}
	pm := coding.NewPackageManager(svcs.CWD(), s.agentDir, svcs.SettingsManager(), coding.PackageCommandOutputCapture)
	return pm, svcs, nil
}

func (s *Server) handlePackagesSearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	kind := r.URL.Query().Get("kind")
	hits, err := SearchPiCatalog(r.Context(), s.httpClient, s.npmRegistry, q, kind, 40)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"packages": hits})
}

func (s *Server) handlePackagesInstalled(w http.ResponseWriter, r *http.Request) {
	cwd := r.URL.Query().Get("cwd")
	pm, svcs, err := s.packageManagerFor(cwd)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer svcs.Close()
	writeJSON(w, http.StatusOK, map[string]any{"packages": pm.ListConfiguredPackages()})
}

func (s *Server) handlePackagesInstall(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Source string `json:"source"`
		Local  bool   `json:"local"`
		CWD    string `json:"cwd"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	if strings.TrimSpace(req.Source) == "" {
		writeError(w, http.StatusBadRequest, "source is required")
		return
	}
	pm, svcs, err := s.packageManagerFor(req.CWD)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer svcs.Close()
	if err := pm.InstallAndPersist(req.Source, req.Local); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	scopeCWD := ""
	if req.Local {
		scopeCWD = svcs.CWD()
	}
	reload := s.hub.ReloadSessions(r.Context(), scopeCWD)
	writeJSON(w, http.StatusOK, map[string]any{
		"installed": req.Source,
		"packages":  pm.ListConfiguredPackages(),
		"reload":    reload,
	})
}

func (s *Server) handlePackagesRemove(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Source string `json:"source"`
		Local  bool   `json:"local"`
		CWD    string `json:"cwd"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	pm, svcs, err := s.packageManagerFor(req.CWD)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer svcs.Close()
	removed, err := pm.RemoveAndPersist(req.Source, req.Local)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	var reload ReloadSummary
	if removed {
		scopeCWD := ""
		if req.Local {
			scopeCWD = svcs.CWD()
		}
		reload = s.hub.ReloadSessions(r.Context(), scopeCWD)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"removed":  removed,
		"packages": pm.ListConfiguredPackages(),
		"reload":   reload,
	})
}

func (s *Server) handlePackagesUpdate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Source string `json:"source"`
		CWD    string `json:"cwd"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	pm, svcs, err := s.packageManagerFor(req.CWD)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer svcs.Close()
	if err := pm.Update(req.Source); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	reload := s.hub.ReloadSessions(r.Context(), "")
	writeJSON(w, http.StatusOK, map[string]any{
		"packages": pm.ListConfiguredPackages(),
		"reload":   reload,
	})
}

func (s *Server) handlePackagesCheckUpdates(w http.ResponseWriter, r *http.Request) {
	cwd := r.URL.Query().Get("cwd")
	pm, svcs, err := s.packageManagerFor(cwd)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer svcs.Close()
	writeJSON(w, http.StatusOK, map[string]any{"updates": pm.CheckForAvailableUpdates()})
}

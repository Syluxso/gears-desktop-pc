package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	_ "modernc.org/sqlite"
)

type apiServer struct {
	mux         *http.ServeMux
	gearsCLI    string
	registryDB  string
	backendLogs string
}

type healthResponse struct {
	Status  string `json:"status"`
	Service string `json:"service"`
	Time    string `json:"time"`
}

type sseEvent struct {
	Type      string `json:"type"`
	Timestamp string `json:"timestamp"`
	Message   string `json:"message"`
}

type workspaceEntry struct {
	ID           int64   `json:"id"`
	Name         string  `json:"name"`
	Path         string  `json:"path"`
	IsActive     bool    `json:"is_active"`
	CreatedAt    string  `json:"created_at"`
	LastOpenedAt *string `json:"last_opened_at,omitempty"`
}

type workspaceOpenRequest struct {
	Path string `json:"path"`
}

type workspaceUseRequest struct {
	ID int64 `json:"id"`
}

type watchRequest struct {
	Path string `json:"path,omitempty"`
}

type watchResponse struct {
	Running    bool   `json:"running"`
	ExitCode   int    `json:"exit_code"`
	Workspace  string `json:"workspace"`
	Output     string `json:"output"`
	StartedPID int    `json:"started_pid,omitempty"`
}

type dbPresetQueryRequest struct {
	Preset string `json:"preset"`
	Limit  int    `json:"limit"`
	Path   string `json:"path,omitempty"`
}

type dbPresetQueryResponse struct {
	Preset   string     `json:"preset"`
	Columns  []string   `json:"columns"`
	Rows     [][]string `json:"rows"`
	RowCount int        `json:"row_count"`
}

func newServer() *apiServer {
	mux := http.NewServeMux()
	s := &apiServer{
		mux:         mux,
		gearsCLI:    resolveGearsCLIPath(),
		registryDB:  mustRegistryDBPath(),
		backendLogs: mustBackendLogDir(),
	}

	mux.HandleFunc("/health", s.handleHealth)
	mux.HandleFunc("/events/stream", s.handleEventsStream)
	mux.HandleFunc("/api/workspaces", s.handleWorkspaces)
	mux.HandleFunc("/api/workspaces/current", s.handleCurrentWorkspace)
	mux.HandleFunc("/api/workspaces/open", s.handleOpenWorkspace)
	mux.HandleFunc("/api/workspaces/use", s.handleUseWorkspace)
	mux.HandleFunc("/api/watch/status", s.handleWatchStatus)
	mux.HandleFunc("/api/watch/start", s.handleWatchStart)
	mux.HandleFunc("/api/watch/stop", s.handleWatchStop)
	mux.HandleFunc("/api/logs/watch/stream", s.handleWatchLogStream)
	mux.HandleFunc("/api/db/preset-query", s.handleDBPresetQuery)

	return s
}

func (s *apiServer) handleHealth(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	resp := healthResponse{
		Status:  "ok",
		Service: "desktop-pc-backend",
		Time:    time.Now().UTC().Format(time.RFC3339),
	}
	_ = json.NewEncoder(w).Encode(resp)
}

func (s *apiServer) handleEventsStream(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()

	// Send an initial connection event.
	writeSSE(w, "connected", sseEvent{
		Type:      "connected",
		Timestamp: time.Now().UTC().Format(time.RFC3339),
		Message:   "SSE stream connected",
	})
	flusher.Flush()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			writeSSE(w, "heartbeat", sseEvent{
				Type:      "heartbeat",
				Timestamp: time.Now().UTC().Format(time.RFC3339),
				Message:   "backend alive",
			})
			flusher.Flush()
		}
	}
}

func writeSSE(w http.ResponseWriter, eventName string, payload any) {
	b, err := json.Marshal(payload)
	if err != nil {
		return
	}
	_, _ = fmt.Fprintf(w, "event: %s\n", eventName)
	_, _ = fmt.Fprintf(w, "data: %s\n\n", string(b))
}

func (s *apiServer) handleWorkspaces(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	entries, err := s.listWorkspaces()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	writeJSON(w, http.StatusOK, entries)
}

func (s *apiServer) handleCurrentWorkspace(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	entry, err := s.currentWorkspace()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	if entry == nil {
		writeJSON(w, http.StatusOK, map[string]any{"workspace": nil})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"workspace": entry})
}

func (s *apiServer) handleOpenWorkspace(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req workspaceOpenRequest
	if err := decodeBody(r, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	entry, err := s.openWorkspace(req.Path)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"workspace": entry})
}

func (s *apiServer) handleUseWorkspace(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req workspaceUseRequest
	if err := decodeBody(r, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	entry, err := s.useWorkspace(req.ID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"workspace": entry})
}

func (s *apiServer) handleWatchStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	workspacePath := strings.TrimSpace(r.URL.Query().Get("path"))
	if workspacePath == "" {
		current, err := s.currentWorkspace()
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if current == nil {
			http.Error(w, "no active workspace", http.StatusBadRequest)
			return
		}
		workspacePath = current.Path
	}

	output, code, err := s.runGearsCommand(workspacePath, "watch", "status")
	if err != nil && code == 0 {
		code = 1
	}

	resp := watchResponse{
		Running:   strings.Contains(output, "Watch is enabled"),
		ExitCode:  code,
		Workspace: workspacePath,
		Output:    output,
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *apiServer) handleWatchStart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	workspacePath, err := s.resolveWorkspaceFromRequest(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	logFile := filepath.Join(s.backendLogs, "watch.log")
	file, err := os.OpenFile(logFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		http.Error(w, fmt.Sprintf("failed to open watch log: %v", err), http.StatusInternalServerError)
		return
	}

	cmd := exec.Command(s.gearsCLI, "watch", "start")
	cmd.Dir = workspacePath
	cmd.Stdout = file
	cmd.Stderr = file

	if err := cmd.Start(); err != nil {
		_ = file.Close()
		http.Error(w, fmt.Sprintf("failed to start watch: %v", err), http.StatusInternalServerError)
		return
	}

	_ = cmd.Process.Release()
	_ = file.Close()

	writeJSON(w, http.StatusOK, watchResponse{
		Running:    true,
		ExitCode:   0,
		Workspace:  workspacePath,
		StartedPID: cmd.Process.Pid,
		Output:     "watch start launched",
	})
}

func (s *apiServer) handleWatchStop(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	workspacePath, err := s.resolveWorkspaceFromRequest(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	output, code, runErr := s.runGearsCommand(workspacePath, "watch", "stop")
	if runErr != nil && code == 0 {
		code = 1
	}

	writeJSON(w, http.StatusOK, watchResponse{
		Running:   false,
		ExitCode:  code,
		Workspace: workspacePath,
		Output:    output,
	})
}

func (s *apiServer) handleWatchLogStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	logFile := filepath.Join(s.backendLogs, "watch.log")
	lastOffset := int64(0)

	if lines := readLastLines(logFile, 40); len(lines) > 0 {
		for _, line := range lines {
			writeSSE(w, "log", sseEvent{
				Type:      "log",
				Timestamp: time.Now().UTC().Format(time.RFC3339),
				Message:   line,
			})
		}
		flusher.Flush()
	}

	writeSSE(w, "connected", sseEvent{
		Type:      "connected",
		Timestamp: time.Now().UTC().Format(time.RFC3339),
		Message:   "watch log stream connected",
	})
	flusher.Flush()

	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			lines, nextOffset := readLinesSince(logFile, lastOffset)
			lastOffset = nextOffset

			for _, line := range lines {
				writeSSE(w, "log", sseEvent{
					Type:      "log",
					Timestamp: time.Now().UTC().Format(time.RFC3339),
					Message:   line,
				})
			}

			writeSSE(w, "heartbeat", sseEvent{
				Type:      "heartbeat",
				Timestamp: time.Now().UTC().Format(time.RFC3339),
				Message:   "watch log stream alive",
			})
			flusher.Flush()
		}
	}
}

func (s *apiServer) handleDBPresetQuery(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req dbPresetQueryRequest
	if err := decodeBody(r, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	workspacePath := strings.TrimSpace(req.Path)
	if workspacePath == "" {
		current, err := s.currentWorkspace()
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if current == nil {
			http.Error(w, "no active workspace", http.StatusBadRequest)
			return
		}
		workspacePath = current.Path
	}

	dbPath := filepath.Join(workspacePath, ".gears", ".gearbox", "gears.db")
	if _, err := os.Stat(dbPath); err != nil {
		http.Error(w, fmt.Sprintf("workspace database not found: %s", dbPath), http.StatusBadRequest)
		return
	}

	limit := req.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 500 {
		limit = 500
	}

	query, err := presetQuerySQL(req.Preset)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		http.Error(w, fmt.Sprintf("failed to open workspace db: %v", err), http.StatusInternalServerError)
		return
	}
	defer db.Close()

	rows, err := db.Query(query, limit)
	if err != nil {
		http.Error(w, fmt.Sprintf("query failed: %v", err), http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	columns, err := rows.Columns()
	if err != nil {
		http.Error(w, fmt.Sprintf("failed to read columns: %v", err), http.StatusInternalServerError)
		return
	}

	resultRows := make([][]string, 0, limit)
	for rows.Next() {
		scanDest := make([]any, len(columns))
		scanRefs := make([]any, len(columns))
		for i := range scanDest {
			scanRefs[i] = &scanDest[i]
		}

		if err := rows.Scan(scanRefs...); err != nil {
			http.Error(w, fmt.Sprintf("failed to scan row: %v", err), http.StatusInternalServerError)
			return
		}

		row := make([]string, len(columns))
		for i, v := range scanDest {
			switch val := v.(type) {
			case nil:
				row[i] = ""
			case []byte:
				row[i] = string(val)
			default:
				row[i] = fmt.Sprint(val)
			}
		}
		resultRows = append(resultRows, row)
	}

	if err := rows.Err(); err != nil {
		http.Error(w, fmt.Sprintf("row iteration failed: %v", err), http.StatusInternalServerError)
		return
	}

	writeJSON(w, http.StatusOK, dbPresetQueryResponse{
		Preset:   req.Preset,
		Columns:  columns,
		Rows:     resultRows,
		RowCount: len(resultRows),
	})
}

func presetQuerySQL(preset string) (string, error) {
	switch strings.TrimSpace(strings.ToLower(preset)) {
	case "command_log":
		return `
			SELECT id, command, args, exit_code, timestamp
			FROM command_log
			ORDER BY id DESC
			LIMIT ?
		`, nil
	case "projects":
		return `
			SELECT id, name, path, status, watch_enabled, last_activity_at
			FROM projects
			ORDER BY id DESC
			LIMIT ?
		`, nil
	case "content_items":
		return `
			SELECT id, type, label, slug, state, updated_at
			FROM content_items
			ORDER BY id DESC
			LIMIT ?
		`, nil
	default:
		return "", fmt.Errorf("unsupported preset: %s", preset)
	}
}

func readLastLines(path string, maxLines int) []string {
	if maxLines <= 0 {
		return []string{}
	}

	b, err := os.ReadFile(path)
	if err != nil {
		return []string{}
	}

	parts := strings.Split(string(b), "\n")
	result := make([]string, 0, maxLines)
	for i := len(parts) - 1; i >= 0 && len(result) < maxLines; i-- {
		line := strings.TrimSpace(parts[i])
		if line == "" {
			continue
		}
		result = append(result, line)
	}

	for i, j := 0, len(result)-1; i < j; i, j = i+1, j-1 {
		result[i], result[j] = result[j], result[i]
	}

	return result
}

func readLinesSince(path string, offset int64) ([]string, int64) {
	file, err := os.Open(path)
	if err != nil {
		return []string{}, offset
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return []string{}, offset
	}

	size := info.Size()
	if size < offset {
		offset = 0
	}

	if _, err := file.Seek(offset, io.SeekStart); err != nil {
		return []string{}, offset
	}

	b, err := io.ReadAll(file)
	if err != nil {
		return []string{}, offset
	}

	nextOffset := offset + int64(len(b))
	if len(b) == 0 {
		return []string{}, nextOffset
	}

	parts := strings.Split(string(b), "\n")
	lines := make([]string, 0, len(parts))
	for _, part := range parts {
		line := strings.TrimSpace(part)
		if line == "" {
			continue
		}
		lines = append(lines, line)
	}

	return lines, nextOffset
}

func (s *apiServer) resolveWorkspaceFromRequest(r *http.Request) (string, error) {
	var req watchRequest
	if err := decodeBody(r, &req); err != nil {
		return "", err
	}

	if strings.TrimSpace(req.Path) != "" {
		return req.Path, nil
	}

	current, err := s.currentWorkspace()
	if err != nil {
		return "", err
	}
	if current == nil {
		return "", fmt.Errorf("no active workspace")
	}
	return current.Path, nil
}

func (s *apiServer) runGearsCommand(workspacePath string, args ...string) (string, int, error) {
	cmd := exec.Command(s.gearsCLI, args...)
	cmd.Dir = workspacePath
	out, err := cmd.CombinedOutput()
	output := strings.TrimSpace(string(out))

	if err == nil {
		return output, 0, nil
	}

	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return output, exitErr.ExitCode(), err
	}

	return output, 1, err
}

func (s *apiServer) openWorkspace(path string) (*workspaceEntry, error) {
	db, err := s.openRegistryDB()
	if err != nil {
		return nil, err
	}
	defer db.Close()

	if strings.TrimSpace(path) == "" {
		path = "."
	}

	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, fmt.Errorf("failed to resolve workspace path: %w", err)
	}
	abs = filepath.Clean(abs)

	if err := validateWorkspace(abs); err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	name := filepath.Base(abs)

	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	if _, err := tx.Exec("UPDATE workspaces SET is_active = 0 WHERE is_active = 1"); err != nil {
		return nil, err
	}

	_, err = tx.Exec(`
		INSERT INTO workspaces (name, path, is_active, created_at, last_opened_at)
		VALUES (?, ?, 1, ?, ?)
		ON CONFLICT(path) DO UPDATE SET
			name = excluded.name,
			is_active = 1,
			last_opened_at = excluded.last_opened_at
	`, name, abs, now, now)
	if err != nil {
		return nil, err
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}

	return s.currentWorkspace()
}

func (s *apiServer) useWorkspace(id int64) (*workspaceEntry, error) {
	if id <= 0 {
		return nil, fmt.Errorf("invalid workspace id")
	}

	db, err := s.openRegistryDB()
	if err != nil {
		return nil, err
	}
	defer db.Close()

	now := time.Now().UTC()
	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	if _, err := tx.Exec("UPDATE workspaces SET is_active = 0 WHERE is_active = 1"); err != nil {
		return nil, err
	}

	res, err := tx.Exec("UPDATE workspaces SET is_active = 1, last_opened_at = ? WHERE id = ?", now, id)
	if err != nil {
		return nil, err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return nil, fmt.Errorf("workspace id %d not found", id)
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}

	return s.currentWorkspace()
}

func (s *apiServer) listWorkspaces() ([]workspaceEntry, error) {
	db, err := s.openRegistryDB()
	if err != nil {
		return nil, err
	}
	defer db.Close()

	rows, err := db.Query(`
		SELECT id, name, path, is_active, created_at, last_opened_at
		FROM workspaces
		ORDER BY is_active DESC, COALESCE(last_opened_at, created_at) DESC, name ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	result := []workspaceEntry{}
	for rows.Next() {
		e, err := scanWorkspace(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, e)
	}

	return result, nil
}

func (s *apiServer) currentWorkspace() (*workspaceEntry, error) {
	db, err := s.openRegistryDB()
	if err != nil {
		return nil, err
	}
	defer db.Close()

	row := db.QueryRow(`
		SELECT id, name, path, is_active, created_at, last_opened_at
		FROM workspaces
		WHERE is_active = 1
		LIMIT 1
	`)

	e, err := scanWorkspace(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}

	return &e, nil
}

func (s *apiServer) openRegistryDB() (*sql.DB, error) {
	db, err := sql.Open("sqlite", s.registryDB)
	if err != nil {
		return nil, err
	}

	if _, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS workspaces (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			path TEXT NOT NULL UNIQUE,
			is_active BOOLEAN NOT NULL DEFAULT 0,
			created_at DATETIME NOT NULL,
			last_opened_at DATETIME
		);
		CREATE INDEX IF NOT EXISTS idx_workspaces_active ON workspaces(is_active);
	`); err != nil {
		_ = db.Close()
		return nil, err
	}

	return db, nil
}

type workspaceScanner interface {
	Scan(dest ...any) error
}

func scanWorkspace(scanner workspaceScanner) (workspaceEntry, error) {
	var e workspaceEntry
	var createdRaw string
	var lastOpened sql.NullTime

	err := scanner.Scan(&e.ID, &e.Name, &e.Path, &e.IsActive, &createdRaw, &lastOpened)
	if err != nil {
		return e, err
	}

	if parsed, parseErr := time.Parse(time.RFC3339Nano, createdRaw); parseErr == nil {
		e.CreatedAt = parsed.Format(time.RFC3339)
	} else {
		e.CreatedAt = createdRaw
	}
	if lastOpened.Valid {
		v := lastOpened.Time.Format(time.RFC3339)
		e.LastOpenedAt = &v
	}

	return e, nil
}

func validateWorkspace(path string) error {
	info, err := os.Stat(path)
	if err != nil || !info.IsDir() {
		return fmt.Errorf("workspace path does not exist or is not a directory: %s", path)
	}

	gearsDir := filepath.Join(path, ".gears")
	if stat, err := os.Stat(gearsDir); err != nil || !stat.IsDir() {
		return fmt.Errorf("not a gears workspace (missing .gears): %s", path)
	}

	return nil
}

func decodeBody(r *http.Request, out any) error {
	if r.Body == nil {
		return nil
	}
	defer r.Body.Close()

	decoder := json.NewDecoder(r.Body)
	if err := decoder.Decode(out); err != nil {
		if errors.Is(err, os.ErrInvalid) {
			return nil
		}
		if strings.Contains(err.Error(), "EOF") {
			return nil
		}
		return fmt.Errorf("invalid request body")
	}

	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func mustRegistryDBPath() string {
	configDir, err := os.UserConfigDir()
	if err != nil {
		panic(err)
	}
	base := filepath.Join(configDir, "gears-desktop")
	if err := os.MkdirAll(base, 0755); err != nil {
		panic(err)
	}
	return filepath.Join(base, "workspaces.db")
}

func mustBackendLogDir() string {
	configDir, err := os.UserConfigDir()
	if err != nil {
		panic(err)
	}
	dir := filepath.Join(configDir, "gears-desktop", "logs")
	if err := os.MkdirAll(dir, 0755); err != nil {
		panic(err)
	}
	return dir
}

func resolveGearsCLIPath() string {
	if env := strings.TrimSpace(os.Getenv("DESKTOP_PC_GEARS_PATH")); env != "" {
		return env
	}

	candidates := []string{
		"gears",
		"gears.exe",
		filepath.Join("..", "..", "gears", "gears.exe"),
	}

	for _, candidate := range candidates {
		if strings.Contains(candidate, string(filepath.Separator)) {
			if _, err := os.Stat(candidate); err == nil {
				abs, absErr := filepath.Abs(candidate)
				if absErr == nil {
					return abs
				}
				return candidate
			}
			continue
		}

		if _, err := exec.LookPath(candidate); err == nil {
			return candidate
		}
	}

	return "gears"
}

func main() {
	addr := ":8088"
	if v := os.Getenv("DESKTOP_PC_BACKEND_ADDR"); v != "" {
		addr = v
	}

	srv := &http.Server{
		Addr:    addr,
		Handler: withCORS(newServer().mux),
	}

	go func() {
		log.Printf("desktop-pc backend listening on %s", addr)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("server failed: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	<-sigCh

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		log.Printf("shutdown error: %v", err)
	}
}

func withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		next.ServeHTTP(w, r)
	})
}

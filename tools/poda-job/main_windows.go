// poda-job runs one NON-INTERACTIVE program inside a Windows Job Object and nothing else.
//
// Scope (P9): strictly for non-interactive executions (CREATE_NO_WINDOW, piped stdin/stdout/stderr,
// no console/TTY or interactive prompts).
//
// It requires verified parent identity (PID + creation ticks, P6) and fails closed if the parent
// cannot be opened, already exited, or its creation time does not match. It creates a job with
// KILL_ON_JOB_CLOSE (no breakaway), creates a restrictive-DACL control named pipe (current user
// SID only, FILE_FLAG_FIRST_PIPE_INSTANCE) that authenticates the client's PID and creation time
// against the expected parent (P3), waits for that verified control connection before resuming
// the root, synchronizes irreversible close state with CreateProcess and ResumeThread (P2/P7),
// rejects .cmd/.bat scripts explicitly (P8), writes reports only to a new exclusive absolute path
// tagged with runId without swallowing write errors (P4), and kills everything in the job when
// the program, the helper, the control pipe, or the helper's parent ends.
//
//	poda-job parent-identity
//	poda-job run --control <name> --run-id <id> --parent-pid <pid> --parent-created-ticks <ticks> --report <abs-path> -- <program> [args...]
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	// PROC_THREAD_ATTRIBUTE_JOB_LIST: the process is created inside the job, never outside it for a moment.
	procThreadAttributeJobList          = 0x0002000D
	jobObjectBasicAccountingInformation = 1
	jobObjectBasicProcessIdList         = 3
)

var (
	kernel32                       = windows.NewLazySystemDLL("kernel32.dll")
	procIsProcessInJob             = kernel32.NewProc("IsProcessInJob")
	procGetNamedPipeClientProcID   = kernel32.NewProc("GetNamedPipeClientProcessId")
	procDisconnectNamedPipe        = kernel32.NewProc("DisconnectNamedPipe")
)

type jobAccounting struct {
	TotalUserTime             int64
	TotalKernelTime           int64
	ThisPeriodTotalUserTime   int64
	ThisPeriodTotalKernelTime int64
	TotalPageFaultCount       uint32
	TotalProcesses            uint32
	ActiveProcesses           uint32
	TotalTerminatedProcesses  uint32
}

type processEntry struct {
	Pid          uint32 `json:"pid"`
	CreatedMs    int64  `json:"createdMs"`
	CreatedTicks string `json:"createdTicks,omitempty"`
	Name         string `json:"name"`
}

// Report is written exclusively to a new absolute path tagged with RunId so callers never
// mistake a stale or foreign report for this execution (P4).
type Report struct {
	RunId             string         `json:"runId"`
	RootPid           uint32         `json:"rootPid,omitempty"`
	RootCreatedMs     int64          `json:"rootCreatedMs,omitempty"`
	RootCreatedTicks  string         `json:"rootCreatedTicks,omitempty"`
	InJob             bool           `json:"inJob"`
	LeftOver          *uint32        `json:"leftOver,omitempty"`
	LeftOverProcesses []processEntry `json:"leftOverProcesses,omitempty"`
	ActiveAfterClose  *uint32        `json:"activeAfterClose,omitempty"`
	ConfirmedEmpty    *bool          `json:"confirmedEmpty,omitempty"`
	ExitCode          *uint32        `json:"exitCode,omitempty"`
	Error             string         `json:"error,omitempty"`
	ReportWriteError  string         `json:"reportWriteError,omitempty"`
	FinishedAtUnixMs  int64          `json:"finishedAtUnixMs,omitempty"`
}

type state struct {
	job                windows.Handle
	runId              string
	reportPath         string
	parentPid          uint32
	parentCreatedTicks uint64

	// lifecycleMu serializes CreateProcess, ResumeThread, and closeGroup so close() is irreversible
	// and can never confirm empty while the root is about to be created or resumed (P2).
	lifecycleMu sync.Mutex
	// inflightClose ensures run() never calls os.Exit before serve() finishes writing the close reply.
	inflightClose sync.WaitGroup

	// controlReady is closed once the authenticated parent connects to the control pipe (P3).
	controlOnce    sync.Once
	controlReady   chan struct{}
	controlAborted chan struct{}

	mu                sync.Mutex
	closing           bool
	closeCompleted    bool
	closeActive       uint32
	closeConfirmed    bool
	rootPid           uint32
	rootCreatedMs     int64
	rootCreatedTicks  string
	inJob             bool
	rootDone          bool
	exitCode          uint32
	leftOverSet       bool
	leftOver          uint32
	leftOverProcesses []processEntry
	activeAfterClose  uint32
	confirmedEmpty    bool
	finished          bool
	aborted           bool
	errorText         string
	reportWriteError  string

	// Test seam for P7 unit tests (nil in production).
	checkEmptyFn func() (uint32, bool)
}

func newState(runId, reportPath string, parentPid uint32, parentCreatedTicks uint64) *state {
	return &state{
		runId:              runId,
		reportPath:         reportPath,
		parentPid:          parentPid,
		parentCreatedTicks: parentCreatedTicks,
		controlReady:       make(chan struct{}),
		controlAborted:     make(chan struct{}),
	}
}

func (s *state) signalControlReady() {
	s.controlOnce.Do(func() {
		close(s.controlReady)
	})
}

func (s *state) signalControlAborted() {
	s.controlOnce.Do(func() {
		close(s.controlAborted)
	})
}

func (s *state) isClosing() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closing
}

func activeProcesses(job windows.Handle) uint32 {
	var info jobAccounting
	if err := windows.QueryInformationJobObject(job, jobObjectBasicAccountingInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)), nil); err != nil {
		return ^uint32(0)
	}
	return info.ActiveProcesses
}

// jobPids lists every process currently assigned to the job.
func jobPids(job windows.Handle) ([]uint32, error) {
	max := 256
	for attempt := 0; attempt < 8; attempt++ {
		buf := make([]byte, 8+int(unsafe.Sizeof(uintptr(0)))*max)
		var ret uint32
		err := windows.QueryInformationJobObject(job, jobObjectBasicProcessIdList, uintptr(unsafe.Pointer(&buf[0])), uint32(len(buf)), &ret)
		if err != nil && !errors.Is(err, windows.ERROR_MORE_DATA) {
			return nil, err
		}
		assigned := *(*uint32)(unsafe.Pointer(&buf[0]))
		count := *(*uint32)(unsafe.Pointer(&buf[4]))
		if err == nil {
			pids := make([]uint32, 0, count)
			base := unsafe.Pointer(&buf[0])
			for i := uint32(0); i < count; i++ {
				pid := *(*uintptr)(unsafe.Add(base, 8+int(i)*int(unsafe.Sizeof(uintptr(0)))))
				pids = append(pids, uint32(pid))
			}
			return pids, nil
		}
		if int(assigned)+16 > max {
			max = int(assigned) + 64
		} else {
			max *= 2
		}
	}
	return nil, errors.New("the job has too many processes to list")
}

func processCreatedTimes(handle windows.Handle) (ticks uint64, ms int64, ok bool) {
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(handle, &creation, &exit, &kernel, &user); err != nil {
		return 0, 0, false
	}
	t := (uint64(creation.HighDateTime) << 32) | uint64(creation.LowDateTime)
	return t, creation.Nanoseconds() / 1_000_000, true
}

func processName(handle windows.Handle) string {
	buf := make([]uint16, 1024)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(handle, 0, &buf[0], &size); err != nil {
		return ""
	}
	full := windows.UTF16ToString(buf[:size])
	for i := len(full) - 1; i >= 0; i-- {
		if full[i] == '\\' || full[i] == '/' {
			return full[i+1:]
		}
	}
	return full
}

// workSnapshot lists work processes currently inside the job (excluding conhost.exe) along with
// their creation identity captured directly from the live job before termination (P1).
func workSnapshot(job windows.Handle) (uint32, []processEntry) {
	pids, err := jobPids(job)
	if err != nil {
		return activeProcesses(job), nil
	}
	var work uint32
	entries := make([]processEntry, 0, len(pids))
	for _, pid := range pids {
		h, openErr := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
		if openErr != nil {
			work++
			entries = append(entries, processEntry{Pid: pid})
			continue
		}
		name := processName(h)
		ticks, ms, ok := processCreatedTimes(h)
		_ = windows.CloseHandle(h)
		if !strings.EqualFold(name, "conhost.exe") {
			work++
			entry := processEntry{Pid: pid, Name: name}
			if ok {
				entry.CreatedMs = ms
				entry.CreatedTicks = strconv.FormatUint(ticks, 10)
			}
			entries = append(entries, entry)
		}
	}
	return work, entries
}

// createExclusiveReportFile creates the report path with O_CREATE|O_EXCL so an existing or stale
// report file is NEVER overwritten or mistaken for this run (P4).
func createExclusiveReportFile(path string, runId string) error {
	if path == "" {
		return errors.New("report path is required")
	}
	if !filepath.IsAbs(path) {
		return fmt.Errorf("report path must be absolute: %s", path)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("report path must be new and exclusive (%s): %w", path, err)
	}
	stub, err := json.MarshalIndent(Report{RunId: runId, InJob: false}, "", "  ")
	if err != nil {
		_ = f.Close()
		return err
	}
	_, writeErr := f.Write(stub)
	closeErr := f.Close()
	if writeErr != nil {
		return writeErr
	}
	return closeErr
}

func writeJSONAtomic(path string, runId string, value any) error {
	if path == "" {
		return errors.New("report path is required")
	}
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + "." + runId + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	for attempt := 0; ; attempt++ {
		err = os.Rename(tmp, path)
		if err == nil {
			return nil
		}
		if attempt >= 400 || (!errors.Is(err, windows.ERROR_ACCESS_DENIED) && !errors.Is(err, windows.ERROR_SHARING_VIOLATION)) {
			_ = os.Remove(tmp)
			return err
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// reportLocked builds the report from the current state; the caller holds s.mu.
func (s *state) reportLocked() Report {
	r := Report{
		RunId:            s.runId,
		RootPid:          s.rootPid,
		RootCreatedMs:    s.rootCreatedMs,
		RootCreatedTicks: s.rootCreatedTicks,
		InJob:            s.inJob,
		Error:            s.errorText,
		ReportWriteError: s.reportWriteError,
	}
	if s.leftOverSet {
		v := s.leftOver
		r.LeftOver = &v
		if len(s.leftOverProcesses) > 0 {
			r.LeftOverProcesses = append([]processEntry(nil), s.leftOverProcesses...)
		}
	}
	if s.finished || s.closeCompleted {
		a := s.activeAfterClose
		c := s.confirmedEmpty
		r.ActiveAfterClose = &a
		r.ConfirmedEmpty = &c
	}
	if s.finished {
		e := s.exitCode
		r.ExitCode = &e
		r.FinishedAtUnixMs = time.Now().UnixMilli()
	}
	return r
}

// writeReport writes the JSON report and surfaces any write error loudly instead of ignoring it (P4).
func (s *state) writeReport() error {
	s.mu.Lock()
	r := s.reportLocked()
	s.mu.Unlock()
	if err := writeJSONAtomic(s.reportPath, s.runId, r); err != nil {
		s.mu.Lock()
		s.reportWriteError = err.Error()
		s.mu.Unlock()
		fmt.Fprintln(os.Stderr, "poda-job: report write error: "+err.Error())
		return err
	}
	return nil
}

func (s *state) checkEmptyOnce() (uint32, bool) {
	if s.checkEmptyFn != nil {
		return s.checkEmptyFn()
	}
	after := activeProcesses(s.job)
	pids, err := jobPids(s.job)
	if after == 0 && err == nil && len(pids) == 0 {
		return 0, true
	}
	return after, false
}

// terminateAndConfirm ends every process of the job and waits until the job reports no active
// process and no pid in its list.
func (s *state) terminateAndConfirm(code uint32) (before uint32, procs []processEntry, after uint32, confirmed bool) {
	if s.checkEmptyFn == nil {
		before, procs = workSnapshot(s.job)
		_ = windows.TerminateJobObject(s.job, code)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		after, confirmed = s.checkEmptyOnce()
		if confirmed {
			return before, procs, 0, true
		}
		if time.Now().After(deadline) {
			return before, procs, after, false
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (s *state) list() map[string]any {
	pids, err := jobPids(s.job)
	if err != nil {
		return map[string]any{"ok": false, "error": err.Error()}
	}
	entries := make([]processEntry, 0, len(pids))
	for _, pid := range pids {
		created := int64(0)
		ticksStr := ""
		name := ""
		if h, openErr := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid); openErr == nil {
			if t, ms, ok := processCreatedTimes(h); ok {
				created = ms
				ticksStr = strconv.FormatUint(t, 10)
			}
			name = processName(h)
			_ = windows.CloseHandle(h)
		}
		entries = append(entries, processEntry{Pid: pid, CreatedMs: created, CreatedTicks: ticksStr, Name: name})
	}
	return map[string]any{"ok": true, "active": len(entries), "processes": entries}
}

func (s *state) status() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	active := uint32(0)
	if s.job != 0 {
		active = activeProcesses(s.job)
	}
	out := map[string]any{
		"ok":               true,
		"runId":            s.runId,
		"rootPid":          s.rootPid,
		"rootCreatedMs":    s.rootCreatedMs,
		"rootCreatedTicks": s.rootCreatedTicks,
		"inJob":            s.inJob,
		"rootDone":         s.rootDone,
		"closing":          s.closing,
		"finished":         s.finished,
		"active":           active,
		"leftOverSet":      s.leftOverSet,
		"leftOver":         s.leftOver,
		"confirmedEmpty":   s.confirmedEmpty,
	}
	if s.rootDone || s.finished {
		out["exitCode"] = s.exitCode
	}
	if s.errorText != "" {
		out["error"] = s.errorText
	}
	if s.reportWriteError != "" {
		out["reportWriteError"] = s.reportWriteError
	}
	return out
}

// closeGroup transitions to an irreversible closing state synchronized with CreateProcess and
// ResumeThread (P2). Repeated close() calls return the real stored/re-checked result and never
// fabricate confirmed=true when a prior close failed to confirm empty (P7).
func (s *state) closeGroup(code uint32) map[string]any {
	s.mu.Lock()
	s.closing = true
	s.aborted = true
	s.mu.Unlock()

	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()

	s.mu.Lock()
	alreadyDone := s.closeCompleted || s.finished
	prevConfirmed := s.confirmedEmpty
	prevActive := s.activeAfterClose
	rootPid := s.rootPid
	s.mu.Unlock()

	if alreadyDone {
		// P7: Never fabricate confirmed=true. Re-verify if previously confirmed, or re-attempt if not.
		if prevConfirmed {
			active, ok := s.checkEmptyOnce()
			s.mu.Lock()
			s.closeActive = active
			s.closeConfirmed = ok
			s.activeAfterClose = active
			s.confirmedEmpty = ok
			s.mu.Unlock()
			return map[string]any{"ok": true, "active": active, "confirmed": ok, "rootPid": rootPid}
		}
		_, _, after, confirmed := s.terminateAndConfirm(code)
		s.mu.Lock()
		s.closeActive = after
		s.closeConfirmed = confirmed
		s.activeAfterClose = after
		s.confirmedEmpty = confirmed
		if !confirmed && prevActive > 0 && after == 0 {
			after = prevActive
		}
		s.mu.Unlock()
		_ = s.writeReport()
		return map[string]any{"ok": true, "active": after, "confirmed": confirmed, "rootPid": rootPid}
	}

	before, procs, after, confirmed := s.terminateAndConfirm(code)
	s.mu.Lock()
	if !s.leftOverSet {
		s.leftOverSet = true
		s.leftOver = before
		s.leftOverProcesses = procs
	}
	s.closeCompleted = true
	s.closeActive = after
	s.closeConfirmed = confirmed
	s.activeAfterClose = after
	s.confirmedEmpty = confirmed
	rootPid = s.rootPid
	s.mu.Unlock()
	_ = s.writeReport()
	return map[string]any{"ok": true, "active": after, "confirmed": confirmed, "rootPid": rootPid}
}

func (s *state) handleCommand(line string) map[string]any {
	switch strings.TrimSpace(line) {
	case "status":
		return s.status()
	case "list":
		return s.list()
	case "close":
		return s.closeGroup(137)
	case "ping":
		return map[string]any{"ok": true, "runId": s.runId}
	default:
		return map[string]any{"ok": false, "error": "unknown command"}
	}
}

func (s *state) onDisconnect() {
	s.mu.Lock()
	s.closing = true
	s.aborted = true
	s.mu.Unlock()
	s.signalControlAborted()
	if s.job != 0 {
		_ = windows.TerminateJobObject(s.job, 137)
	}
}

func verifyPipeClient(pipe windows.Handle, expectedPid uint32, expectedTicks uint64) error {
	var clientPid uint32
	ok, _, callErr := procGetNamedPipeClientProcID.Call(uintptr(pipe), uintptr(unsafe.Pointer(&clientPid)))
	if ok == 0 {
		return fmt.Errorf("GetNamedPipeClientProcessId failed: %v", callErr)
	}
	if clientPid != expectedPid {
		return fmt.Errorf("control pipe client pid %d does not match expected parent pid %d", clientPid, expectedPid)
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, clientPid)
	if err != nil {
		return fmt.Errorf("open control pipe client pid %d: %w", clientPid, err)
	}
	defer windows.CloseHandle(h)
	ticks, _, got := processCreatedTimes(h)
	if !got {
		return fmt.Errorf("could not read creation time of control pipe client pid %d", clientPid)
	}
	if ticks != expectedTicks {
		return fmt.Errorf("control pipe client creation ticks %d do not match expected parent ticks %d", ticks, expectedTicks)
	}
	return nil
}

func createUserOnlySecurityAttributes() (*windows.SecurityAttributes, error) {
	tok := windows.GetCurrentProcessToken()
	tu, err := tok.GetTokenUser()
	if err != nil {
		return nil, fmt.Errorf("get current token user: %w", err)
	}
	sidStr := tu.User.Sid.String()
	// Protected DACL granting full access ONLY to the current user SID.
	sddl := fmt.Sprintf("D:P(A;;GA;;;%s)", sidStr)
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, fmt.Errorf("build pipe security descriptor: %w", err)
	}
	return &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: sd,
		InheritHandle:      0,
	}, nil
}

func (s *state) serve(pipe windows.Handle) {
	for {
		err := windows.ConnectNamedPipe(pipe, nil)
		if err != nil && !errors.Is(err, windows.ERROR_PIPE_CONNECTED) {
			s.onDisconnect()
			_ = windows.CloseHandle(pipe)
			return
		}
		if verifyErr := verifyPipeClient(pipe, s.parentPid, s.parentCreatedTicks); verifyErr != nil {
			// P3: Reject unauthorized client immediately; disconnect and fail closed.
			fmt.Fprintln(os.Stderr, "poda-job: rejected control client: "+verifyErr.Error())
			_, _, _ = procDisconnectNamedPipe.Call(uintptr(pipe))
			s.mu.Lock()
			if s.errorText == "" {
				s.errorText = "unauthorized control pipe client: " + verifyErr.Error()
			}
			s.mu.Unlock()
			s.onDisconnect()
			_ = windows.CloseHandle(pipe)
			return
		}
		// Client authenticated as expected parent (PID + creation ticks) -> ready to resume root (P3).
		s.signalControlReady()
		break
	}
	file := os.NewFile(uintptr(pipe), "poda-job-control")
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 4096), 1<<20)
	for scanner.Scan() {
		line := scanner.Text()
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		isClose := trimmed == "close"
		if isClose {
			s.inflightClose.Add(1)
		}
		reply, _ := json.Marshal(s.handleCommand(trimmed))
		reply = append(reply, '\n')
		_, writeErr := file.Write(reply)
		if isClose {
			s.inflightClose.Done()
		}
		if writeErr != nil {
			break
		}
	}
	s.onDisconnect()
	// Closing our end lets the wrapper see EOF; the job is already terminated.
	_ = file.Close()
}

func failReport(s *state, message string) int {
	s.mu.Lock()
	s.errorText = message
	s.mu.Unlock()
	_ = s.writeReport()
	fmt.Fprintln(os.Stderr, "poda-job: "+message)
	return 125
}

func validToken(name string, maxLen int) bool {
	if len(name) == 0 || len(name) > maxLen {
		return false
	}
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}

func isBatchScript(name string) bool {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(name)))
	return ext == ".cmd" || ext == ".bat"
}

// inheritable makes the helper's standard handles the only ones the program receives.
func inheritable() []windows.Handle {
	var handles []windows.Handle
	seen := map[windows.Handle]bool{}
	for _, which := range []uint32{windows.STD_INPUT_HANDLE, windows.STD_OUTPUT_HANDLE, windows.STD_ERROR_HANDLE} {
		handle, err := windows.GetStdHandle(which)
		if err != nil || handle == 0 || handle == windows.InvalidHandle || seen[handle] {
			continue
		}
		if windows.SetHandleInformation(handle, windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT) == nil {
			seen[handle] = true
			handles = append(handles, handle)
		}
	}
	return handles
}

func stdHandle(which uint32) windows.Handle {
	handle, _ := windows.GetStdHandle(which)
	return handle
}

// verifyAndOpenParent opens the expected parent process and proves its PID + creation ticks + liveness (P6).
func verifyAndOpenParent(parentPid uint32, expectedTicks uint64) (windows.Handle, error) {
	if parentPid == 0 || expectedTicks == 0 {
		return 0, errors.New("parent identity (parent-pid and parent-created-ticks) is required")
	}
	h, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, parentPid)
	if err != nil {
		return 0, fmt.Errorf("cannot open parent pid %d: %w", parentPid, err)
	}
	actualTicks, _, ok := processCreatedTimes(h)
	if !ok {
		_ = windows.CloseHandle(h)
		return 0, fmt.Errorf("cannot read creation time of parent pid %d", parentPid)
	}
	if actualTicks != expectedTicks {
		_ = windows.CloseHandle(h)
		return 0, fmt.Errorf("parent pid %d creation ticks %d do not match expected %d (PID reused)", parentPid, actualTicks, expectedTicks)
	}
	waitRes, waitErr := windows.WaitForSingleObject(h, 0)
	if waitErr != nil || waitRes != uint32(windows.WAIT_TIMEOUT) {
		_ = windows.CloseHandle(h)
		return 0, fmt.Errorf("parent pid %d already exited before startup", parentPid)
	}
	return h, nil
}

func cmdParentIdentity() int {
	ppid := uint32(os.Getppid())
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, ppid)
	if err != nil {
		fmt.Fprintln(os.Stderr, "poda-job: open parent: "+err.Error())
		return 125
	}
	defer windows.CloseHandle(h)
	ticks, ms, ok := processCreatedTimes(h)
	if !ok {
		fmt.Fprintln(os.Stderr, "poda-job: read parent creation time failed")
		return 125
	}
	out, _ := json.Marshal(map[string]any{
		"pid":          ppid,
		"createdTicks": strconv.FormatUint(ticks, 10),
		"createdMs":    ms,
	})
	fmt.Println(string(out))
	return 0
}

func main() {
	os.Exit(run())
}

func run() int {
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "parent-identity" {
		return cmdParentIdentity()
	}
	if len(args) == 0 || args[0] != "run" {
		fmt.Fprintln(os.Stderr, "poda-job: usage: poda-job run --control <name> --run-id <id> --parent-pid <pid> --parent-created-ticks <ticks> --report <abs-path> -- <program> [args...]")
		return 125
	}
	args = args[1:]
	control := ""
	runId := ""
	reportPath := ""
	var parentPid uint32
	var parentCreatedTicks uint64
	testPauseBeforeCreate := ""
	var command []string
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--control":
			if i+1 >= len(args) {
				fmt.Fprintln(os.Stderr, "poda-job: --control needs a name")
				return 125
			}
			control = args[i+1]
			i++
		case "--run-id":
			if i+1 >= len(args) {
				fmt.Fprintln(os.Stderr, "poda-job: --run-id needs an id")
				return 125
			}
			runId = args[i+1]
			i++
		case "--parent-pid":
			if i+1 >= len(args) {
				fmt.Fprintln(os.Stderr, "poda-job: --parent-pid needs a pid")
				return 125
			}
			v, err := strconv.ParseUint(args[i+1], 10, 32)
			if err != nil || v == 0 {
				fmt.Fprintln(os.Stderr, "poda-job: invalid --parent-pid")
				return 125
			}
			parentPid = uint32(v)
			i++
		case "--parent-created-ticks":
			if i+1 >= len(args) {
				fmt.Fprintln(os.Stderr, "poda-job: --parent-created-ticks needs ticks")
				return 125
			}
			v, err := strconv.ParseUint(args[i+1], 10, 64)
			if err != nil || v == 0 {
				fmt.Fprintln(os.Stderr, "poda-job: invalid --parent-created-ticks")
				return 125
			}
			parentCreatedTicks = v
			i++
		case "--report":
			if i+1 >= len(args) {
				fmt.Fprintln(os.Stderr, "poda-job: --report needs an absolute path")
				return 125
			}
			reportPath = args[i+1]
			i++
		case "--test-pause-before-create":
			if i+1 >= len(args) {
				fmt.Fprintln(os.Stderr, "poda-job: --test-pause-before-create needs a path")
				return 125
			}
			testPauseBeforeCreate = args[i+1]
			i++
		case "--":
			command = args[i+1:]
			i = len(args)
		default:
			fmt.Fprintln(os.Stderr, "poda-job: unknown argument: "+args[i])
			return 125
		}
	}
	if !validToken(control, 120) || !validToken(runId, 128) || len(command) == 0 {
		fmt.Fprintln(os.Stderr, "poda-job: valid --control, --run-id, and program are required")
		return 125
	}

	// P4: report path MUST be absolute, new, and exclusive before anything else starts.
	if err := createExclusiveReportFile(reportPath, runId); err != nil {
		fmt.Fprintln(os.Stderr, "poda-job: "+err.Error())
		return 125
	}

	s := newState(runId, reportPath, parentPid, parentCreatedTicks)

	// P6: Require verified parent identity (PID + creation ticks) and fail closed if parent is dead/reused.
	parentHandle, err := verifyAndOpenParent(parentPid, parentCreatedTicks)
	if err != nil {
		return failReport(s, "parent identity check failed: "+err.Error())
	}
	defer windows.CloseHandle(parentHandle)

	// P8: Reject .cmd and .bat batch scripts with a clear reason (both raw command and resolved LookPath).
	if isBatchScript(command[0]) {
		return failReport(s, fmt.Sprintf("rejected batch script %q: .cmd and .bat files are disallowed because Windows executes them via cmd.exe with shell quoting hazards; invoke an executable directly or cmd.exe explicitly", command[0]))
	}
	program, err := exec.LookPath(command[0])
	if err != nil {
		return failReport(s, "find program: "+err.Error())
	}
	if isBatchScript(program) {
		return failReport(s, fmt.Sprintf("rejected batch script %q (resolved from %q): .cmd and .bat files are disallowed because Windows executes them via cmd.exe with shell quoting hazards; invoke an executable directly or cmd.exe explicitly", program, command[0]))
	}

	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return failReport(s, "create job: "+err.Error())
	}
	s.job = job
	defer windows.CloseHandle(job)
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return failReport(s, "job limits: "+err.Error())
	}

	// P6: The verified parent gone, the run ends too: nothing is left running alone.
	go func() {
		_, _ = windows.WaitForSingleObject(parentHandle, windows.INFINITE)
		s.mu.Lock()
		s.closing = true
		s.aborted = true
		s.mu.Unlock()
		s.signalControlAborted()
		_ = windows.TerminateJobObject(job, 137)
		os.Exit(137)
	}()

	// P3: Restrictive DACL (current user SID only) + FILE_FLAG_FIRST_PIPE_INSTANCE + client PID/creation check.
	pipeSA, err := createUserOnlySecurityAttributes()
	if err != nil {
		return failReport(s, "control pipe security: "+err.Error())
	}
	pipeName, err := windows.UTF16PtrFromString(`\\.\pipe\` + control)
	if err != nil {
		return failReport(s, "control pipe: "+err.Error())
	}
	pipe, err := windows.CreateNamedPipe(
		pipeName,
		windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_FIRST_PIPE_INSTANCE,
		windows.PIPE_TYPE_BYTE|windows.PIPE_READMODE_BYTE|windows.PIPE_WAIT|windows.PIPE_REJECT_REMOTE_CLIENTS,
		1, 4096, 4096, 0, pipeSA,
	)
	if err != nil {
		return failReport(s, "create control pipe: "+err.Error())
	}
	go s.serve(pipe)

	// P3: Complete authenticated control connection BEFORE creating/resuming the root process.
	select {
	case <-s.controlReady:
	case <-s.controlAborted:
		return failReport(s, "control pipe aborted before root started")
	case <-time.After(10 * time.Second):
		return failReport(s, "timed out waiting for authenticated control pipe connection")
	}

	// Deterministic test hook for P2: pause before CreateProcess until sentinel file exists or close() arrives.
	if testPauseBeforeCreate != "" {
		deadline := time.Now().Add(10 * time.Second)
		for !s.isClosing() && time.Now().Before(deadline) {
			if _, statErr := os.Stat(testPauseBeforeCreate); statErr == nil {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
	}

	attributes, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		return failReport(s, "attribute list: "+err.Error())
	}
	defer attributes.Delete()
	jobs := []windows.Handle{job}
	if err := attributes.Update(procThreadAttributeJobList, unsafe.Pointer(&jobs[0]), unsafe.Sizeof(jobs[0])); err != nil {
		return failReport(s, "job attribute: "+err.Error())
	}
	handles := inheritable()
	if len(handles) > 0 {
		if err := attributes.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), uintptr(len(handles))*unsafe.Sizeof(handles[0])); err != nil {
			return failReport(s, "handle list: "+err.Error())
		}
	}
	startup := windows.StartupInfoEx{ProcThreadAttributeList: attributes.List()}
	startup.Cb = uint32(unsafe.Sizeof(startup))
	startup.Flags = windows.STARTF_USESTDHANDLES
	startup.StdInput = stdHandle(windows.STD_INPUT_HANDLE)
	startup.StdOutput = stdHandle(windows.STD_OUTPUT_HANDLE)
	startup.StdErr = stdHandle(windows.STD_ERROR_HANDLE)

	commandLine, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(command))
	if err != nil {
		return failReport(s, "command line: "+err.Error())
	}
	application, err := windows.UTF16PtrFromString(program)
	if err != nil {
		return failReport(s, "program path: "+err.Error())
	}

	// P2: Synchronize CreateProcess + IsProcessInJob + ResumeThread with closeGroup via lifecycleMu.
	var info windows.ProcessInformation
	s.lifecycleMu.Lock()
	if s.isClosing() {
		s.lifecycleMu.Unlock()
		s.mu.Lock()
		if !s.closeCompleted {
			s.activeAfterClose = 0
			s.confirmedEmpty = true
			s.closeCompleted = true
		}
		s.finished = true
		s.exitCode = 137
		s.mu.Unlock()
		_ = s.writeReport()
		s.inflightClose.Wait()
		return 137
	}
	flags := uint32(windows.CREATE_SUSPENDED | windows.EXTENDED_STARTUPINFO_PRESENT | windows.CREATE_NO_WINDOW)
	if err := windows.CreateProcess(application, commandLine, nil, nil, len(handles) > 0, flags, nil, nil, &startup.StartupInfo, &info); err != nil {
		s.lifecycleMu.Unlock()
		return failReport(s, "start "+command[0]+": "+err.Error())
	}
	var inJob int32
	ok, _, callErr := procIsProcessInJob.Call(uintptr(info.Process), uintptr(job), uintptr(unsafe.Pointer(&inJob)))
	if ok == 0 || inJob == 0 {
		_ = windows.TerminateProcess(info.Process, 125)
		_ = windows.CloseHandle(info.Process)
		_ = windows.CloseHandle(info.Thread)
		s.lifecycleMu.Unlock()
		return failReport(s, fmt.Sprintf("job: the process was not created inside it: %v", callErr))
	}
	createdTicks, createdMs, _ := processCreatedTimes(info.Process)
	s.mu.Lock()
	s.rootPid = info.ProcessId
	s.rootCreatedMs = createdMs
	s.rootCreatedTicks = strconv.FormatUint(createdTicks, 10)
	s.inJob = true
	s.mu.Unlock()
	if reportErr := s.writeReport(); reportErr != nil {
		_ = windows.TerminateProcess(info.Process, 125)
		_ = windows.TerminateJobObject(job, 125)
		_ = windows.CloseHandle(info.Process)
		_ = windows.CloseHandle(info.Thread)
		s.lifecycleMu.Unlock()
		return 125
	}
	if s.isClosing() {
		_ = windows.TerminateProcess(info.Process, 137)
		_, _, after, confirmed := s.terminateAndConfirm(137)
		_ = windows.CloseHandle(info.Process)
		_ = windows.CloseHandle(info.Thread)
		s.mu.Lock()
		s.closeCompleted = true
		s.closeActive = after
		s.closeConfirmed = confirmed
		s.activeAfterClose = after
		s.confirmedEmpty = confirmed
		s.finished = true
		s.exitCode = 137
		s.mu.Unlock()
		_ = s.writeReport()
		s.lifecycleMu.Unlock()
		s.inflightClose.Wait()
		return 137
	}
	if _, err := windows.ResumeThread(info.Thread); err != nil {
		_ = windows.TerminateProcess(info.Process, 125)
		_ = windows.TerminateJobObject(job, 125)
		_ = windows.CloseHandle(info.Process)
		_ = windows.CloseHandle(info.Thread)
		s.lifecycleMu.Unlock()
		return failReport(s, "resume: "+err.Error())
	}
	s.lifecycleMu.Unlock()
	defer windows.CloseHandle(info.Process)
	defer windows.CloseHandle(info.Thread)

	_, _ = windows.WaitForSingleObject(info.Process, windows.INFINITE)
	var code uint32
	_ = windows.GetExitCodeProcess(info.Process, &code)

	// What the root left running is seen (with creation identity from the job) and then ended.
	s.lifecycleMu.Lock()
	s.mu.Lock()
	s.rootDone = true
	s.exitCode = code
	leftSet := s.leftOverSet
	s.mu.Unlock()
	left, leftProcs, after, confirmed := s.terminateAndConfirm(137)
	s.mu.Lock()
	if !leftSet {
		s.leftOverSet = true
		s.leftOver = left
		s.leftOverProcesses = leftProcs
	}
	s.closeCompleted = true
	s.closeActive = after
	s.closeConfirmed = confirmed
	s.activeAfterClose = after
	s.confirmedEmpty = confirmed
	s.finished = true
	s.mu.Unlock()
	s.lifecycleMu.Unlock()

	if reportErr := s.writeReport(); reportErr != nil {
		s.inflightClose.Wait()
		return 125
	}
	s.inflightClose.Wait()
	return int(code)
}

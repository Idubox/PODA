package main

import (
	"testing"
)

func TestCloseGroupSecondCloseDoesNotFabricateConfirmed(t *testing.T) {
	// P7: If a first close failed to confirm empty (active=2, confirmed=false), a second close()
	// must re-check and return the real unconfirmed status, NEVER fabricate confirmed=true.
	s := newState("run-test-p7", "", 1, 1)
	checks := 0
	s.checkEmptyFn = func() (uint32, bool) {
		checks++
		return 2, false
	}
	s.finished = true
	s.closeCompleted = true
	s.activeAfterClose = 2
	s.confirmedEmpty = false

	reply := s.closeGroup(137)
	if reply["confirmed"] != false {
		t.Fatalf("expected second close to return confirmed=false when job still has active processes, got %#v", reply)
	}
	if reply["active"] != uint32(2) {
		t.Fatalf("expected active=2, got %#v", reply)
	}
	if checks == 0 {
		t.Fatalf("expected closeGroup to re-check job state")
	}

	// Once the job actually empties, a subsequent close() confirms empty truthfully.
	s.checkEmptyFn = func() (uint32, bool) {
		return 0, true
	}
	reply2 := s.closeGroup(137)
	if reply2["confirmed"] != true || reply2["active"] != uint32(0) {
		t.Fatalf("expected confirmed=true active=0 once empty, got %#v", reply2)
	}
}

func TestIsBatchScriptRejectsCmdAndBat(t *testing.T) {
	for _, bad := range []string{"foo.cmd", "foo.CMD", "C:\\dir\\run.bat", "SCRIPT.BAT"} {
		if !isBatchScript(bad) {
			t.Fatalf("expected %q to be rejected as batch script", bad)
		}
	}
	for _, ok := range []string{"node.exe", "cmd.exe", "powershell.exe", "script.cjs"} {
		if isBatchScript(ok) {
			t.Fatalf("expected %q to be allowed", ok)
		}
	}
}

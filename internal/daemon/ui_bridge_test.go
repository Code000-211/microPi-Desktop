package daemon

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/MichaelKinsy/PiG/coding/extension"
)

func TestWebUIRequireHumanBypassesAutoApprove(t *testing.T) {
	reqCh := make(chan UIRequest, 4)
	ui := NewWebUIContext(func(msgType string, payload any) {
		if msgType == "ui_request" {
			if req, ok := payload.(UIRequest); ok {
				reqCh <- req
			}
		}
	}, WithHasSubscribers(func() bool { return true }))

	ui.SetAutoApprove(true)

	// Normal confirm is still auto-approved immediately.
	ok, err := ui.Confirm(context.Background(), "Normal", "proceed?", extension.ExtensionUIDialogOptions{})
	if err != nil || !ok {
		t.Fatalf("normal Confirm with AutoApprove=true = (%v, %v), want (true, nil)", ok, err)
	}
	select {
	case req := <-reqCh:
		t.Fatalf("expected normal auto-approved confirm not to emit ui_request, got %+v", req)
	default:
	}

	// RequireHuman confirm (via context helper) must NOT be bypassed by AutoApprove.
	done := make(chan struct {
		ok  bool
		err error
	}, 1)
	go func() {
		confirmed, err := ui.Confirm(WithRequireHuman(context.Background()), "Sensitive", "grant secret?", extension.ExtensionUIDialogOptions{})
		done <- struct {
			ok  bool
			err error
		}{ok: confirmed, err: err}
	}()

	var req UIRequest
	select {
	case req = <-reqCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected RequireHuman Confirm to emit ui_request even when AutoApprove=true")
	}
	if !req.RequireHuman {
		t.Fatalf("expected UIRequest.RequireHuman=true, got %+v", req)
	}

	// Must remain pending until a human resolves it.
	select {
	case res := <-done:
		t.Fatalf("RequireHuman Confirm resolved unexpectedly before human response: (%v, %v)", res.ok, res.err)
	case <-time.After(40 * time.Millisecond):
	}

	if !ui.Resolve(UIResponse{ID: req.ID, Confirmed: false}) {
		t.Fatalf("expected Resolve to match pending RequireHuman request")
	}
	select {
	case res := <-done:
		if res.err != nil || res.ok {
			t.Fatalf("RequireHuman Confirm = (%v, %v), want (false, nil)", res.ok, res.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("RequireHuman Confirm did not finish after Resolve")
	}
}

func TestWebUISetAutoApproveSkipsPendingRequireHuman(t *testing.T) {
	reqCh := make(chan UIRequest, 4)
	ui := NewWebUIContext(func(msgType string, payload any) {
		if msgType == "ui_request" {
			if req, ok := payload.(UIRequest); ok {
				reqCh <- req
			}
		}
	}, WithHasSubscribers(func() bool { return true }))

	type confirmResult struct {
		ok  bool
		err error
	}
	normalDone := make(chan confirmResult, 1)
	humanDone := make(chan confirmResult, 1)

	go func() {
		ok, err := ui.Confirm(context.Background(), "Normal pending", "run tool?", extension.ExtensionUIDialogOptions{})
		normalDone <- confirmResult{ok: ok, err: err}
	}()
	go func() {
		ok, err := ui.ConfirmHuman(context.Background(), "Human pending", "delete prod?", extension.ExtensionUIDialogOptions{})
		humanDone <- confirmResult{ok: ok, err: err}
	}()

	var humanReq UIRequest
	for i := 0; i < 2; i++ {
		select {
		case req := <-reqCh:
			if req.RequireHuman {
				humanReq = req
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for pending ui_request #%d", i+1)
		}
	}
	if humanReq.ID == "" {
		t.Fatalf("did not observe RequireHuman pending request")
	}

	ui.SetAutoApprove(true)

	// Normal confirm must be drained and approved.
	select {
	case res := <-normalDone:
		if res.err != nil || !res.ok {
			t.Fatalf("normal pending Confirm = (%v, %v), want (true, nil)", res.ok, res.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("normal pending Confirm was not auto-approved by SetAutoApprove(true)")
	}

	// RequireHuman confirm must remain pending and untouched.
	select {
	case res := <-humanDone:
		t.Fatalf("RequireHuman pending Confirm was drained by SetAutoApprove(true): (%v, %v)", res.ok, res.err)
	case <-time.After(40 * time.Millisecond):
	}
	snap := ui.Snapshot()
	if len(snap.Pending) != 1 || snap.Pending[0].ID != humanReq.ID || !snap.Pending[0].RequireHuman {
		t.Fatalf("expected only RequireHuman request to remain pending, got %+v", snap.Pending)
	}

	// Clean up by resolving explicitly.
	if !ui.Resolve(UIResponse{ID: humanReq.ID, Confirmed: true}) {
		t.Fatalf("expected Resolve to accept remaining RequireHuman request")
	}
	select {
	case res := <-humanDone:
		if res.err != nil || !res.ok {
			t.Fatalf("RequireHuman Confirm after explicit approve = (%v, %v), want (true, nil)", res.ok, res.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("RequireHuman Confirm did not complete after explicit approve")
	}
}

func TestWebUIUnattendedFailsClosedAfterGrace(t *testing.T) {
	var (
		mu       sync.Mutex
		resolved []map[string]string
	)
	ui := NewWebUIContext(
		func(msgType string, payload any) {
			if msgType == "ui_resolved" {
				if m, ok := payload.(map[string]string); ok {
					mu.Lock()
					resolved = append(resolved, m)
					mu.Unlock()
				}
			}
		},
		WithHasSubscribers(func() bool { return false }),
		WithNoSubscriberGrace(35*time.Millisecond),
	)

	start := time.Now()
	ok, err := ui.ConfirmHuman(context.Background(), "Sensitive", "no client attached", extension.ExtensionUIDialogOptions{})
	elapsed := time.Since(start)
	if ok || !errors.Is(err, context.Canceled) {
		t.Fatalf("unattended ConfirmHuman = (%v, %v), want (false, context.Canceled)", ok, err)
	}
	if elapsed < 25*time.Millisecond || elapsed > time.Second {
		t.Fatalf("unattended ConfirmHuman elapsed = %v, expected close to 35ms grace window", elapsed)
	}
	if pending := ui.Snapshot().Pending; len(pending) != 0 {
		t.Fatalf("expected pending dialogs to be cleared, got %+v", pending)
	}
	mu.Lock()
	gotResolved := append([]map[string]string(nil), resolved...)
	mu.Unlock()
	if len(gotResolved) != 1 || gotResolved[0]["reason"] != "no_subscribers" {
		t.Fatalf("expected ui_resolved reason=no_subscribers, got %+v", gotResolved)
	}

	// Non-confirm unattended ask() also fails closed instead of hanging forever.
	if _, err := ui.Select(context.Background(), "Pick", []string{"a", "b"}, extension.ExtensionUIDialogOptions{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("unattended Select err = %v, want context.Canceled", err)
	}
	mu.Lock()
	gotResolved = append([]map[string]string(nil), resolved...)
	mu.Unlock()
	if len(gotResolved) != 2 || gotResolved[1]["reason"] != "no_subscribers" {
		t.Fatalf("expected second ui_resolved reason=no_subscribers, got %+v", gotResolved)
	}
}

func TestWebUIRequireHumanSubscriberConnectsAndResolves(t *testing.T) {
	var hasSub atomic.Bool
	reqCh := make(chan UIRequest, 2)
	ui := NewWebUIContext(
		func(msgType string, payload any) {
			if msgType == "ui_request" {
				if req, ok := payload.(UIRequest); ok {
					reqCh <- req
				}
			}
		},
		WithHasSubscribers(hasSub.Load),
		WithNoSubscriberGrace(120*time.Millisecond),
	)

	// Start unattended; connect subscriber before grace window expires.
	done := make(chan struct {
		ok  bool
		err error
	}, 1)
	go func() {
		ok, err := ui.ConfirmHuman(context.Background(), "Approve?", "deploy", extension.ExtensionUIDialogOptions{})
		done <- struct {
			ok  bool
			err error
		}{ok: ok, err: err}
	}()

	req := <-reqCh
	time.Sleep(25 * time.Millisecond)
	hasSub.Store(true)

	// Wait past the original grace window to confirm the connected subscriber keeps the dialog alive.
	time.Sleep(160 * time.Millisecond)
	select {
	case res := <-done:
		t.Fatalf("expected dialog to stay open after subscriber connected, got (%v, %v)", res.ok, res.err)
	default:
	}

	if !ui.Resolve(UIResponse{ID: req.ID, Confirmed: true}) {
		t.Fatalf("expected Resolve to succeed for connected subscriber")
	}
	select {
	case res := <-done:
		if res.err != nil || !res.ok {
			t.Fatalf("ConfirmHuman with connected subscriber = (%v, %v), want (true, nil)", res.ok, res.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("ConfirmHuman did not finish after Resolve")
	}
}

func TestWebUIMaxDialogTimeoutBoundsAsk(t *testing.T) {
	ui := NewWebUIContext(
		func(string, any) {},
		WithHasSubscribers(func() bool { return true }),
		WithMaxDialogTimeout(40*time.Millisecond),
	)

	start := time.Now()
	ok, err := ui.Confirm(context.Background(), "No explicit timeout", "wait", extension.ExtensionUIDialogOptions{})
	elapsed := time.Since(start)
	if ok || !errors.Is(err, context.Canceled) {
		t.Fatalf("Confirm max timeout = (%v, %v), want (false, context.Canceled)", ok, err)
	}
	if elapsed < 30*time.Millisecond || elapsed > time.Second {
		t.Fatalf("Confirm max timeout elapsed = %v, expected close to 40ms", elapsed)
	}

	// Explicit TimeoutMs exceeding maxTimeout is still capped.
	huge := 60_000.0
	start = time.Now()
	ok, err = ui.Confirm(context.Background(), "Huge timeout", "wait", extension.ExtensionUIDialogOptions{Timeout: &huge})
	elapsed = time.Since(start)
	if ok || !errors.Is(err, context.Canceled) {
		t.Fatalf("Confirm capped timeout = (%v, %v), want (false, context.Canceled)", ok, err)
	}
	if elapsed > time.Second {
		t.Fatalf("Confirm huge timeout was not capped by maxTimeout: elapsed=%v", elapsed)
	}
}

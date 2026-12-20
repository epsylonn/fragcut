package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"

	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/msg"
)

// Bounds applied to the tick rate recovered from CSVCMsg_ServerInfo.
const (
	minTickRate = 1.0
	maxTickRate = 1024.0
	// timingReadLimit caps how much of the demo is fed to the parser while
	// looking for the first ServerInfo message.
	timingReadLimit = 1 << 24
)

// cmdDemoTiming implements `demo-timing --demo <path>`.
//
// It prints {"tickRate": <float>} derived from the TickInterval of the first
// CSVCMsg_ServerInfo net-message in the demo.
func cmdDemoTiming(args []string) error {
	fs := flag.NewFlagSet("demo-timing", flag.ContinueOnError)
	demoPath := fs.String("demo", "", "demo file to inspect")
	if err := fs.Parse(args); err != nil {
		return err
	}
	rate, err := readDemoTickRate(*demoPath)
	if err != nil {
		return err
	}
	return writeJSON(map[string]float64{"tickRate": rate})
}

// readDemoTickRate opens the demo, parses only until the first ServerInfo
// message provides a usable TickInterval, and validates the resulting rate.
func readDemoTickRate(demoPath string) (float64, error) {
	f, err := os.Open(demoPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return 0, fmt.Errorf("Demo file not found: %w", err)
		}
		if errors.Is(err, fs.ErrPermission) {
			return 0, fmt.Errorf("Access to demo file denied: %w", err)
		}
		return 0, err
	}
	defer f.Close()

	p := demoinfocs.NewParser(io.LimitReader(f, timingReadLimit), demoinfocs.WithMsgQueueBufferSize(0))
	defer p.Close()

	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)

	var rate float64
	errComplete := errors.New("demo timing complete")
	p.OnNetMessage(func(m *msg.CSVCMsg_ServerInfo) {
		if m == nil || m.TickInterval == nil {
			return
		}
		v := float64(*m.TickInterval)
		if v > 0 && v <= math.MaxFloat64 {
			rate = 1.0 / v
			cancel(errComplete)
		}
	})

	if err := p.ParseToEnd(ctx); err != nil && !errors.Is(err, context.Canceled) {
		return 0, fmt.Errorf("read demo timing: %w", err)
	}
	if rate >= minTickRate && rate <= maxTickRate {
		return rate, nil
	}
	return 0, errors.New("recorded demo tick rate is unavailable")
}

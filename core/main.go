// Command fragcut-core is the demo parser and highlight planner behind the
// FragCut app: it reads a CS2 demo (.dem) and writes a render plan (clips with
// tick ranges, POV target and per-kill details).
package main

import (
	"fmt"
	"os"
)

const (
	programName = "fragcut-core"
	version     = "0.6.2"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("no command provided (want: plan, parse or demo-timing)")
	}
	cmd, rest := args[0], args[1:]
	switch cmd {
	case "parse":
		return cmdParse(rest)
	case "demo-timing":
		return cmdDemoTiming(rest)
	case "plan":
		// Builds the POV highlight timeline consumed by the orchestrator
		// (see plan.go).
		return cmdPlan(rest)
	default:
		return fmt.Errorf("unknown command: %s (want: plan, parse or demo-timing)", cmd)
	}
}

package main

// plan.go implements the highlight planner (`plan`).
//
// The plan is a simple timeline: a list of clips (tick ranges) with a spectate
// target (killer POV, or victim POV for death clips) plus per-kill details
// (weapon, victim, headshot / no-scope / wallbang / ... flags) so that a UI can
// present the individual highlights for the user to pick. The orchestrator
// turns each clip into HLAE console commands (mirv_streams recording +
// spec_player) via a generated mirv_script.

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// RenderPlan is the timeline consumed by the orchestrator's HLAE script
// generator.
type RenderPlan struct {
	Version       int     `json:"version"`
	Generator     string  `json:"generator"`
	DemoPath      string  `json:"demoPath"`
	DemoName      string  `json:"demoName"`
	MapName       string  `json:"mapName"`
	TickRate      float64 `json:"tickRate"`
	DurationTicks int     `json:"durationTicks"`
	// RecordFPS is the capture frame rate. It is locked to the demo tick rate
	// (one recorded frame per demo tick) so the HLAE capture never skips or
	// duplicates a tick. OutputFPS is the frame rate of the encoded video.
	RecordFPS int `json:"recordFps"`
	OutputFPS int `json:"outputFps"`
	Width     int `json:"width"`
	Height    int `json:"height"`
	SpecMode  int `json:"specMode"`
	// Match metadata (shown in the highlight picker).
	MatchDate       string       `json:"matchDate,omitempty"`
	ScoreCT         int          `json:"scoreCt,omitempty"`
	ScoreT          int          `json:"scoreT,omitempty"`
	Rounds          int          `json:"rounds,omitempty"`
	DurationSeconds float64      `json:"durationSeconds,omitempty"`
	Clips           []RenderClip `json:"clips"`
}

// RenderClip is one recorded take: demo ticks [StartTick, EndTick] with the
// camera following TargetName (killer POV, or victim POV for death clips).
//
// A highlight is one player's kills in one round. When the dead time between
// two of those kills is long, the highlight is cut into several clips
// ("parts") that share HighlightID; the renderer records each part as its own
// take and joins them in order, so the video jumps straight from one kill to
// the next instead of playing the pause.
type RenderClip struct {
	ID            string     `json:"id"`
	HighlightID   string     `json:"highlightId,omitempty"`
	Part          int        `json:"part,omitempty"`
	Parts         int        `json:"parts,omitempty"`
	Kind          string     `json:"kind"`
	Reason        string     `json:"reason"`
	StartTick     int        `json:"startTick"`
	EndTick       int        `json:"endTick"`
	FocusTick     int        `json:"focusTick"`
	RoundNumber   int        `json:"roundNumber,omitempty"`
	TargetName    string     `json:"targetName"`
	TargetSteamID string     `json:"targetSteamId,omitempty"`
	TargetSide    string     `json:"targetSide,omitempty"`
	VictimNames   []string   `json:"victimNames,omitempty"`
	Weapons       []string   `json:"weapons,omitempty"`
	KillTicks     []int      `json:"killTicks,omitempty"`
	DeathTicks    []int      `json:"deathTicks,omitempty"`
	Headshots     int        `json:"headshots,omitempty"`
	Score         int        `json:"score,omitempty"`
	CameraMode    string     `json:"cameraMode"`
	Kills         []ClipKill `json:"kills,omitempty"`
}

// ClipKill is one kill event inside a clip (for kills: the clip target killed
// Opponent; for deaths: Opponent killed the clip target).
type ClipKill struct {
	Kind         string `json:"kind"` // "kill" | "death"
	Tick         int    `json:"tick"`
	Opponent     string `json:"opponent,omitempty"`
	Weapon       string `json:"weapon,omitempty"`
	Headshot     bool   `json:"headshot,omitempty"`
	NoScope      bool   `json:"noScope,omitempty"`
	Wallbang     bool   `json:"wallbang,omitempty"`
	ThroughSmoke bool   `json:"throughSmoke,omitempty"`
	Blinded      bool   `json:"blinded,omitempty"`
	Airborne     bool   `json:"airborne,omitempty"`
	Penetrated   int    `json:"penetrated,omitempty"`
	Opening      bool   `json:"opening,omitempty"` // first kill of the round
	Trade        bool   `json:"trade,omitempty"`   // avenged a teammate's death
}

type planOptions struct {
	MaxClips        int
	PreSeconds      float64
	PostSeconds     float64
	SkipGapSeconds  float64
	OutputFPS       int
	Width           int
	Height          int
	SpecMode        int
	IncludeTeamKill bool
	IncludeDeaths   bool
	Weapons         []string
	MinKills        int
	Sort            string
}

func cmdPlan(args []string) error {
	fs := flag.NewFlagSet("plan", flag.ContinueOnError)
	demoPath := fs.String("demo", "", "Path to the .dem file")
	outPath := fs.String("out", "", "Write the plan JSON to this file instead of stdout")
	maxClips := fs.Int("max-clips", 8, "Maximum number of highlights (0 = unlimited)")
	preSeconds := fs.Float64("pre-seconds", 2.0, "Seconds of pre-roll before the first kill of a highlight (and before every kill after a jump cut)")
	postSeconds := fs.Float64("post-seconds", 2.5, "Seconds of post-roll after the last kill of a highlight (and after every kill before a jump cut)")
	skipGap := fs.Float64("skip-gap-seconds", 1.5, "Skip pauses in a multi-kill highlight: jump straight to the next kill when the dead time between two kills (the gap minus post-roll and pre-roll) is longer than this (0 = keep the highlight continuous)")
	fps := fs.Int("fps", 60, "Output video frame rate (capture is locked to the demo tick rate, one frame per tick)")
	width := fs.Int("width", 1920, "Output width")
	height := fs.Int("height", 1080, "Output height")
	specMode := fs.Int("spec-mode", 2, "Observer mode sent via spec_mode with each spec_player (2 = in-eye/POV, 0 = leave default)")
	teamKills := fs.Bool("include-teamkills", false, "Include team kills")
	includeDeaths := fs.Bool("include-deaths", false, "Also create victim-POV clips for deaths")
	weapons := fs.String("weapons", "", "Only include events with these weapons: comma-separated names or categories (awp, sniper, rifle, pistol, smg, shotgun, lmg, knife, grenade, zeus, deagle, scout)")
	minKills := fs.Int("min-kills", 0, "Only keep highlights with at least this many kills")
	sortBy := fs.String("sort", "timeline", "Highlight selection/order: timeline (chronological) or score (best highlights first: multi-kills, opening/trade kills, headshots, no-scope, wallbang, smoke, blinded, airborne)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *demoPath == "" {
		return errors.New("missing required --demo flag")
	}
	if *fps < 1 || *fps > 1000 {
		return fmt.Errorf("invalid --fps %d", *fps)
	}
	if *width < 16 || *height < 16 {
		return fmt.Errorf("invalid resolution %dx%d", *width, *height)
	}
	if *minKills < 0 {
		return fmt.Errorf("invalid --min-kills %d", *minKills)
	}
	if *skipGap < 0 {
		return fmt.Errorf("invalid --skip-gap-seconds %v", *skipGap)
	}
	sortMode := strings.ToLower(strings.TrimSpace(*sortBy))
	if sortMode != "timeline" && sortMode != "score" {
		return fmt.Errorf("invalid --sort %q (want timeline or score)", *sortBy)
	}

	res, err := ParseDemo(*demoPath)
	if err != nil {
		return err
	}
	opts := planOptions{
		MaxClips:        *maxClips,
		PreSeconds:      *preSeconds,
		PostSeconds:     *postSeconds,
		SkipGapSeconds:  *skipGap,
		OutputFPS:       *fps,
		Width:           *width,
		Height:          *height,
		SpecMode:        *specMode,
		IncludeTeamKill: *teamKills,
		IncludeDeaths:   *includeDeaths,
		Weapons:         splitList(*weapons),
		MinKills:        *minKills,
		Sort:            sortMode,
	}
	plan := buildRenderPlan(res, opts)
	if abs, absErr := filepath.Abs(*demoPath); absErr == nil {
		plan.DemoPath = abs
	}
	b, err := json.MarshalIndent(plan, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	if *outPath == "" {
		_, err = os.Stdout.Write(b)
		return err
	}
	if dir := filepath.Dir(*outPath); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return fmt.Errorf("create plan output dir: %w", err)
		}
	}
	if err := os.WriteFile(*outPath, b, 0o644); err != nil {
		return fmt.Errorf("write plan: %w", err)
	}
	return nil
}

func splitList(s string) []string {
	var out []string
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		if part != "" {
			out = append(out, part)
		}
	}
	return out
}

// weaponAliases maps weapon categories to substrings of the display names
// produced by the demo parser (e.g. "AK-47", "AWP", "Glock-18", "Knife",
// "Desert Eagle", "HE Grenade", "Zeus x27").
var weaponAliases = map[string][]string{
	"knife":   {"knife"},
	"awp":     {"awp"},
	"sniper":  {"awp", "ssg 08", "scar-20", "g3sg1"},
	"rifle":   {"ak-47", "m4a4", "m4a1", "aug", "sg 553", "famas", "galil"},
	"pistol":  {"glock", "usp-s", "p2000", "p250", "desert eagle", "dual berettas", "five-seven", "tec-9", "cz75", "r8 revolver"},
	"deagle":  {"desert eagle"},
	"scout":   {"ssg 08"},
	"smg":     {"mp9", "mac-10", "mp7", "mp5", "ump-45", "p90", "pp-bizon"},
	"shotgun": {"mag-7", "sawed-off", "nova", "xm1014"},
	"lmg":     {"m249", "negev"},
	"grenade": {"grenade", "molotov", "incendiary"},
	"zeus":    {"zeus"},
	"taser":   {"zeus"},
}

// weaponMatches reports whether weapon matches any of the filters. A filter
// is either a category alias or a case-insensitive substring of the display
// name ("ak", "awp", "m4a1", ...).
func weaponMatches(weapon string, filters []string) bool {
	if len(filters) == 0 {
		return true
	}
	w := strings.ToLower(strings.TrimSpace(weapon))
	if w == "" {
		return false
	}
	for _, f := range filters {
		f = strings.ToLower(strings.TrimSpace(f))
		if f == "" {
			continue
		}
		if strings.Contains(w, f) {
			return true
		}
		for _, alt := range weaponAliases[f] {
			if strings.Contains(w, alt) {
				return true
			}
		}
	}
	return false
}

// planEvent is one highlight-worthy moment: a kill (target = killer) or a
// death (target = victim).
type planEvent struct {
	kind          string // "kill" | "death"
	tick          int
	round         int
	targetName    string
	targetSteamID string
	targetSide    string
	victim        string // victim of the shot (the clip target itself for a death)
	opponent      string // the other player: victim for a kill, killer for a death
	weapon        string
	score         int
	headshot      bool
	noScope       bool
	wallbang      bool
	throughSmoke  bool
	blinded       bool
	airborne      bool
	penetrated    int
	opening       bool
	trade         bool
	teamKill      bool
}

// Score bonuses that depend on the round context rather than on the kill itself.
const (
	openingKillBonus = 3
	tradeKillBonus   = 2
)

func killEventScore(k KillEvent) int {
	score := 10
	if k.IsHeadshot {
		score += 4
	}
	if k.IsNoScope {
		score += 5
	}
	if k.IsWallbang {
		score += 3
	}
	if k.IsThroughSmoke {
		score += 2
	}
	if k.IsKillerBlinded {
		score += 2
	}
	if k.IsKillerAirborne {
		score += 2
	}
	if k.IsVictimAirborne {
		score += 1
	}
	return score
}

// buildRenderPlan selects kills (and optionally deaths) and turns them into
// POV clips. A highlight is one player's kills in one round - the same unit
// the game counts as a multi-kill (2K/3K/4K/ACE) - so all kills by that
// player in that round belong to one highlight, however far apart they are.
// When the dead time between two kills of a highlight is longer than
// SkipGapSeconds the highlight is cut into several clips (parts) that the
// renderer joins, so the video skips the pause and jumps to the next kill.
// Deaths (optional) join the victim's highlight when they fall inside one of
// its parts and otherwise become their own victim-POV clip.
func buildRenderPlan(res DemoParseResult, opts planOptions) RenderPlan {
	tickRate := res.TickRate
	if tickRate <= 0 {
		tickRate = 64
	}
	recordFPS := int(math.Round(tickRate))
	if recordFPS < 1 {
		recordFPS = 64
	}
	outputFPS := opts.OutputFPS
	if outputFPS < 1 {
		outputFPS = 60
	}
	plan := RenderPlan{
		Version:       1,
		Generator:     parserVersion,
		DemoPath:      res.FilePath,
		DemoName:      res.FileName,
		MapName:       res.MapName,
		TickRate:      tickRate,
		DurationTicks: res.DurationTicks,
		RecordFPS:     recordFPS,
		OutputFPS:     outputFPS,
		Width:         opts.Width,
		Height:        opts.Height,
		SpecMode:      opts.SpecMode,
		Clips:         []RenderClip{},
		MatchDate:     res.MatchDate,
		Rounds:        len(res.Rounds),
	}
	if res.MatchScore != nil {
		plan.ScoreCT = res.MatchScore.CT
		plan.ScoreT = res.MatchScore.T
	}
	if res.DurationTicks > 0 {
		plan.DurationSeconds = math.Round(float64(res.DurationTicks)/tickRate*10) / 10
	}

	rounds := make(map[int]Round, len(res.Rounds))
	for _, r := range res.Rounds {
		rounds[r.Number] = r
	}
	preTicks := int(opts.PreSeconds * tickRate)
	postTicks := int(opts.PostSeconds * tickRate)

	// 1. Collect events in timeline order.
	var events []planEvent
	for _, k := range res.Kills {
		if k.IsTeamKill && !opts.IncludeTeamKill {
			continue
		}
		if k.KillerName == nil || strings.TrimSpace(*k.KillerName) == "" {
			continue // world / unknown killer
		}
		if k.KillerSteamID == nil && isBombIdentity(k.KillerSteamID, k.KillerName) {
			continue // bomb explosion: no player POV to spectate
		}
		if k.VictimName != nil && *k.VictimName == *k.KillerName {
			continue // suicide
		}
		victim := ""
		if k.VictimName != nil {
			victim = *k.VictimName
		}
		weapon := ""
		if k.Weapon != nil {
			weapon = *k.Weapon
		}
		if !weaponMatches(weapon, opts.Weapons) {
			continue
		}
		steamID := ""
		if k.KillerSteamID != nil {
			steamID = *k.KillerSteamID
		}
		killerSide := ""
		if k.KillerSide != nil {
			killerSide = *k.KillerSide
		}
		victimSide := ""
		if k.VictimSide != nil {
			victimSide = *k.VictimSide
		}
		score := killEventScore(k)
		if k.IsTradeKill {
			score += tradeKillBonus
		}
		events = append(events, planEvent{
			kind:          "kill",
			tick:          k.Tick,
			round:         k.RoundNumber,
			targetName:    *k.KillerName,
			targetSteamID: steamID,
			targetSide:    killerSide,
			victim:        victim,
			opponent:      victim,
			weapon:        weapon,
			score:         score,
			headshot:      k.IsHeadshot,
			noScope:       k.IsNoScope,
			wallbang:      k.IsWallbang,
			throughSmoke:  k.IsThroughSmoke,
			blinded:       k.IsKillerBlinded,
			airborne:      k.IsKillerAirborne,
			penetrated:    k.PenetratedObjects,
			trade:         k.IsTradeKill && !k.IsTeamKill,
			teamKill:      k.IsTeamKill,
		})
		if opts.IncludeDeaths && strings.TrimSpace(victim) != "" {
			victimID := ""
			if k.VictimSteamID != nil {
				victimID = *k.VictimSteamID
			}
			events = append(events, planEvent{
				kind:          "death",
				tick:          k.Tick,
				round:         k.RoundNumber,
				targetName:    victim,
				targetSteamID: victimID,
				targetSide:    victimSide,
				victim:        victim,
				opponent:      *k.KillerName,
				weapon:        weapon,
				score:         2,
				headshot:      k.IsHeadshot,
				noScope:       k.IsNoScope,
				wallbang:      k.IsWallbang,
				throughSmoke:  k.IsThroughSmoke,
				blinded:       k.IsKillerBlinded,
				airborne:      k.IsKillerAirborne,
				penetrated:    k.PenetratedObjects,
			})
		}
	}
	sort.SliceStable(events, func(i, j int) bool { return events[i].tick < events[j].tick })

	// The first (non-team) kill of each round is the opening kill. Team kills
	// do not take the opening slot from the first real kill.
	openingSeen := make(map[int]bool, len(rounds))
	for i := range events {
		ev := &events[i]
		if ev.kind != "kill" || ev.teamKill || openingSeen[ev.round] {
			continue
		}
		openingSeen[ev.round] = true
		ev.opening = true
		ev.score += openingKillBonus
	}

	// 2. Split the events into kills and deaths. Kills are grouped per target
	//    (steam id when known, else lower-case name) and round, preserving
	//    timeline order of first appearance.
	type groupKey struct {
		round  int
		target string
	}
	eventTarget := func(ev planEvent) string {
		if ev.targetSteamID != "" {
			return ev.targetSteamID
		}
		return strings.ToLower(strings.TrimSpace(ev.targetName))
	}
	groups := make(map[groupKey][]planEvent)
	var order []groupKey
	var deaths []planEvent
	for _, ev := range events {
		if ev.kind != "kill" {
			deaths = append(deaths, ev)
			continue
		}
		key := groupKey{round: ev.round, target: eventTarget(ev)}
		if _, ok := groups[key]; !ok {
			order = append(order, key)
		}
		groups[key] = append(groups[key], ev)
	}

	clampRange := func(round, start, end int) (int, int) {
		if r, ok := rounds[round]; ok {
			if r.StartTick > 0 && start < r.StartTick {
				start = r.StartTick
			}
			// The post-roll may run into the round-end period (RoundEnd ->
			// RoundEndOfficial, several seconds) so that a round-winning kill
			// - which happens on the RoundEnd tick itself - and its aftermath
			// are captured. It stops at the official end, before the next
			// round's freeze time.
			limit := r.OfficialEndTick
			if limit <= 0 {
				limit = r.EndTick
			}
			if limit > 0 && end > limit {
				end = limit
			}
		}
		if start < 0 {
			start = 0
		}
		if res.DurationTicks > 0 && end > res.DurationTicks {
			end = res.DurationTicks
		}
		return start, end
	}

	addEvent := func(clip *RenderClip, ev planEvent) {
		clip.VictimNames = append(clip.VictimNames, ev.victim)
		clip.Weapons = append(clip.Weapons, ev.weapon)
		clip.Kills = append(clip.Kills, ClipKill{
			Kind:         ev.kind,
			Tick:         ev.tick,
			Opponent:     ev.opponent,
			Weapon:       ev.weapon,
			Headshot:     ev.headshot,
			NoScope:      ev.noScope,
			Wallbang:     ev.wallbang,
			ThroughSmoke: ev.throughSmoke,
			Blinded:      ev.blinded,
			Airborne:     ev.airborne,
			Penetrated:   ev.penetrated,
			Opening:      ev.opening,
			Trade:        ev.trade,
		})
		if ev.headshot {
			clip.Headshots++
		}
		if ev.kind == "kill" {
			clip.KillTicks = append(clip.KillTicks, ev.tick)
		} else {
			clip.DeathTicks = append(clip.DeathTicks, ev.tick)
		}
	}

	skipEnabled := opts.SkipGapSeconds > 0
	skipTicks := int(math.Round(opts.SkipGapSeconds * tickRate))
	if skipTicks < 0 {
		skipTicks = 0
	}

	// 3. Build highlights. A highlight is one player's kills in one round.
	//    Its kills are cut into segments (parts) when the dead time between
	//    two consecutive kills - the gap minus the post-roll after the
	//    earlier kill and the pre-roll before the later one - is longer than
	//    skipTicks. Each part is a normal RenderClip; the renderer records
	//    the parts in plan order and joins them, so the video jumps straight
	//    from the post-roll of one kill to the pre-roll of the next.
	type hlSegment struct {
		start     int
		end       int
		focusTick int
		events    []planEvent
	}
	type highlight struct {
		round         int
		targetName    string
		targetSteamID string
		targetSide    string
		events        []planEvent // events of every kept part, in tick order
		segments      []hlSegment
		kills         int
		base          int
		score         int
		kind          string
		reason        string
	}

	finalizeHighlight := func(h *highlight) {
		h.kills = 0
		deaths := 0
		h.base = 0
		for _, ev := range h.events {
			if ev.kind == "kill" {
				h.kills++
			} else {
				deaths++
			}
			h.base += ev.score
		}
		switch {
		case h.kills > 0 && deaths == 0:
			h.kind = "kill"
		case h.kills == 0:
			h.kind = "death"
		default:
			h.kind = "mixed"
		}
		h.score = h.base
		switch {
		case h.kills >= 2:
			h.reason = "multi-kill"
			h.score += 20 * (h.kills - 1)
		case h.kills == 1 && deaths == 0:
			h.reason = "kill"
		case h.kills == 0:
			h.reason = "death"
		default:
			h.reason = "kill+death"
		}
	}

	newHighlight := func(evs []planEvent) *highlight {
		if len(evs) == 0 {
			return nil
		}
		sorted := append([]planEvent(nil), evs...)
		sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].tick < sorted[j].tick })
		h := &highlight{
			round:         sorted[0].round,
			targetName:    sorted[0].targetName,
			targetSteamID: sorted[0].targetSteamID,
			targetSide:    sorted[0].targetSide,
		}
		// Runs of kills that play continuously (dead time <= skipTicks).
		var runs [][]planEvent
		run := []planEvent{sorted[0]}
		for _, ev := range sorted[1:] {
			prev := run[len(run)-1]
			hole := (ev.tick - preTicks) - (prev.tick + postTicks)
			if skipEnabled && hole > skipTicks {
				runs = append(runs, run)
				run = []planEvent{ev}
			} else {
				run = append(run, ev)
			}
		}
		runs = append(runs, run)
		for _, r := range runs {
			start, end := clampRange(r[0].round, r[0].tick-preTicks, r[len(r)-1].tick+postTicks)
			if end <= start || end-start < 2 {
				continue // outside the demo / round bounds: nothing to record
			}
			h.segments = append(h.segments, hlSegment{start: start, end: end, focusTick: r[0].tick, events: r})
			h.events = append(h.events, r...)
		}
		if len(h.segments) == 0 {
			return nil
		}
		finalizeHighlight(h)
		return h
	}

	var highlights []*highlight
	hlByKey := make(map[groupKey]int, len(order))
	for _, key := range order {
		if h := newHighlight(groups[key]); h != nil {
			hlByKey[key] = len(highlights)
			highlights = append(highlights, h)
		}
	}

	// 4. Deaths: attach to the victim's own highlight when the death happens
	//    inside one of its parts (a trade), otherwise a standalone victim-POV
	//    highlight. A death during a skipped pause is standalone.
	for _, ev := range deaths {
		key := groupKey{round: ev.round, target: eventTarget(ev)}
		if idx, ok := hlByKey[key]; ok {
			h := highlights[idx]
			attached := false
			for si := range h.segments {
				seg := &h.segments[si]
				if ev.tick >= seg.start && ev.tick <= seg.end {
					seg.events = append(seg.events, ev)
					sort.SliceStable(seg.events, func(i, j int) bool { return seg.events[i].tick < seg.events[j].tick })
					h.events = append(h.events, ev)
					finalizeHighlight(h)
					attached = true
					break
				}
			}
			if attached {
				continue
			}
		}
		if h := newHighlight([]planEvent{ev}); h != nil {
			highlights = append(highlights, h)
		}
	}

	// 5. Highlight order: timeline first, optional min-kills filter, optional
	//    score selection, optional limit. Highlights (not parts) are filtered
	//    and counted; the parts of a highlight always stay together, in order.
	hlStart := func(h *highlight) int { return h.segments[0].start }
	sort.SliceStable(highlights, func(i, j int) bool { return hlStart(highlights[i]) < hlStart(highlights[j]) })
	if opts.MinKills > 0 {
		kept := highlights[:0]
		for _, h := range highlights {
			if h.kills >= opts.MinKills {
				kept = append(kept, h)
			}
		}
		highlights = kept
	}
	if opts.Sort == "score" {
		sort.SliceStable(highlights, func(i, j int) bool {
			if highlights[i].score != highlights[j].score {
				return highlights[i].score > highlights[j].score
			}
			return hlStart(highlights[i]) < hlStart(highlights[j])
		})
	}
	if opts.MaxClips > 0 && len(highlights) > opts.MaxClips {
		highlights = highlights[:opts.MaxClips]
	}
	if opts.Sort != "score" {
		sort.SliceStable(highlights, func(i, j int) bool { return hlStart(highlights[i]) < hlStart(highlights[j]) })
	}

	// 6. Flatten into render clips. Part ids stay unique (they name the take
	//    folders); every part of a highlight carries the highlight's score
	//    and reason so the picker can rank and label the whole highlight.
	n := 0
	for hi, h := range highlights {
		hlID := fmt.Sprintf("hl-%04d", hi+1)
		for si, seg := range h.segments {
			n++
			clip := RenderClip{
				ID:            fmt.Sprintf("clip-%04d", n),
				HighlightID:   hlID,
				Part:          si + 1,
				Parts:         len(h.segments),
				Reason:        h.reason,
				StartTick:     seg.start,
				EndTick:       seg.end,
				FocusTick:     seg.focusTick,
				RoundNumber:   h.round,
				TargetName:    h.targetName,
				TargetSteamID: h.targetSteamID,
				TargetSide:    h.targetSide,
				Score:         h.score,
				CameraMode:    "pov",
			}
			for _, ev := range seg.events {
				addEvent(&clip, ev)
			}
			switch {
			case len(clip.KillTicks) > 0 && len(clip.DeathTicks) == 0:
				clip.Kind = "kill"
			case len(clip.KillTicks) == 0:
				clip.Kind = "death"
			default:
				clip.Kind = "mixed"
			}
			plan.Clips = append(plan.Clips, clip)
		}
	}
	return plan
}

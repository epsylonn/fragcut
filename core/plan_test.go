package main

import (
	"reflect"
	"testing"
)

// Synthetic demo data for the highlight planner. No demo file is needed:
// buildRenderPlan only looks at TickRate, DurationTicks, Rounds and Kills.

func strp(s string) *string { return &s }

func mkKill(round, tick int, killer, victim, weapon string) KillEvent {
	id := func(name string) string { return "7656119800000000" + name }
	side := func(name string) string {
		switch name {
		case "alice", "bob":
			return "CT"
		default:
			return "T"
		}
	}
	return KillEvent{
		RoundNumber:   round,
		Tick:          tick,
		KillerName:    strp(killer),
		KillerSteamID: strp(id(killer)),
		KillerSide:    strp(side(killer)),
		VictimName:    strp(victim),
		VictimSteamID: strp(id(victim)),
		VictimSide:    strp(side(victim)),
		Weapon:        strp(weapon),
	}
}

func testOpts() planOptions {
	return planOptions{
		MaxClips:       0,
		PreSeconds:     2,
		PostSeconds:    2.5,
		SkipGapSeconds: 1.5,
		OutputFPS:      60,
		Width:          1920,
		Height:         1080,
		SpecMode:       2,
		Sort:           "timeline",
	}
}

func testResult(kills []KillEvent, rounds ...Round) DemoParseResult {
	return DemoParseResult{
		TickRate:      64,
		DurationTicks: 200000,
		MapName:       "de_test",
		Rounds:        rounds,
		Kills:         kills,
	}
}

// 64 tick: pre-roll 2 s = 128 ticks, post-roll 2.5 s = 160 ticks, skip 1.5 s = 96 ticks.
const (
	tPre  = 128
	tPost = 160
	tSkip = 96
)

func clipSummary(c RenderClip) string {
	return c.ID + " " + c.HighlightID + " " + itoa(c.Part) + "/" + itoa(c.Parts) + " " + itoa(c.StartTick) + "-" + itoa(c.EndTick) + " " + c.Kind + " " + c.Reason
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}

func TestJumpCutSplitsHighlightIntoParts(t *testing.T) {
	r1 := Round{Number: 1, StartTick: 1000, FreezeEndTick: 1500, EndTick: 9000, OfficialEndTick: 9400}
	kills := []KillEvent{
		mkKill(1, 2000, "alice", "carol", "AK-47"),
		mkKill(1, 2100, "alice", "dave", "AK-47"),
		mkKill(1, 3000, "alice", "erin", "AK-47"),
		mkKill(1, 6000, "alice", "frank", "AK-47"),
		mkKill(1, 8000, "alice", "grace", "AK-47"),
	}
	plan := buildRenderPlan(testResult(kills, r1), testOpts())

	// 2000 -> 2100: hole = (2100-128) - (2000+160) = -188 (same part)
	// 2100 -> 3000: hole = 2872 - 2260 = 612 > 96 (cut)
	// 3000 -> 6000: hole = 5872 - 3160 = 2712 > 96 (cut)
	// 6000 -> 8000: hole = 7872 - 6160 = 1712 > 96 (cut)
	want := []string{
		"clip-0001 hl-0001 1/4 1872-2260 kill multi-kill",
		"clip-0002 hl-0001 2/4 2872-3160 kill multi-kill",
		"clip-0003 hl-0001 3/4 5872-6160 kill multi-kill",
		"clip-0004 hl-0001 4/4 7872-8160 kill multi-kill",
	}
	if len(plan.Clips) != len(want) {
		t.Fatalf("got %d clips, want %d", len(plan.Clips), len(want))
	}
	for i, w := range want {
		if got := clipSummary(plan.Clips[i]); got != w {
			t.Errorf("clip %d = %q, want %q", i, got, w)
		}
	}
	wantKills := [][]int{{2000, 2100}, {3000}, {6000}, {8000}}
	wantFocus := []int{2000, 3000, 6000, 8000}
	for i, c := range plan.Clips {
		if !reflect.DeepEqual(c.KillTicks, wantKills[i]) {
			t.Errorf("clip %d killTicks = %v, want %v", i, c.KillTicks, wantKills[i])
		}
		if c.FocusTick != wantFocus[i] {
			t.Errorf("clip %d focusTick = %d, want %d", i, c.FocusTick, wantFocus[i])
		}
		if c.TargetName != "alice" || c.RoundNumber != 1 || c.CameraMode != "pov" {
			t.Errorf("clip %d target/round/camera = %q/%d/%q", i, c.TargetName, c.RoundNumber, c.CameraMode)
		}
		// 5 plain kills: 5*10 + 20*(5-1) = 130, +3 opening kill (tick 2000) = 133, carried by every part.
		if c.Score != 133 {
			t.Errorf("clip %d score = %d, want 133", i, c.Score)
		}
	}
	// Every kill appears exactly once across the parts.
	total := 0
	for _, c := range plan.Clips {
		total += len(c.KillTicks)
	}
	if total != len(kills) {
		t.Errorf("kill ticks across parts = %d, want %d", total, len(kills))
	}
}

func TestSkipDisabledKeepsHighlightContinuous(t *testing.T) {
	r1 := Round{Number: 1, StartTick: 1000, FreezeEndTick: 1500, EndTick: 9000, OfficialEndTick: 9400}
	kills := []KillEvent{
		mkKill(1, 2000, "alice", "carol", "AK-47"),
		mkKill(1, 2100, "alice", "dave", "AK-47"),
		mkKill(1, 3000, "alice", "erin", "AK-47"),
		mkKill(1, 6000, "alice", "frank", "AK-47"),
		mkKill(1, 8000, "alice", "grace", "AK-47"),
	}
	opts := testOpts()
	opts.SkipGapSeconds = 0
	plan := buildRenderPlan(testResult(kills, r1), opts)
	if len(plan.Clips) != 1 {
		t.Fatalf("got %d clips, want 1 continuous clip", len(plan.Clips))
	}
	c := plan.Clips[0]
	if got := clipSummary(c); got != "clip-0001 hl-0001 1/1 1872-8160 kill multi-kill" {
		t.Errorf("clip = %q", got)
	}
	if len(c.KillTicks) != 5 || len(c.Kills) != 5 {
		t.Errorf("killTicks=%v kills=%d, want 5 kills", c.KillTicks, len(c.Kills))
	}
	if c.Score != 133 {
		t.Errorf("score = %d, want 133 (130 + 3 opening)", c.Score)
	}
}

func TestSkipThresholdIsStrict(t *testing.T) {
	r1 := Round{Number: 1, StartTick: 1000, FreezeEndTick: 1500, EndTick: 20000, OfficialEndTick: 20000}
	// hole = (x - pre) - (prev + post) = x - prev - pre - post; with prev = 2000
	// and pre+post+skip = 128+160+96 = 384, a hole of exactly 96 ticks is x = 2384.
	atLimit := testResult([]KillEvent{
		mkKill(1, 2000, "alice", "carol", "AK-47"),
		mkKill(1, 2000+tPre+tPost+tSkip, "alice", "dave", "AK-47"), // hole == 96 == skipTicks
	}, r1)
	if plan := buildRenderPlan(atLimit, testOpts()); len(plan.Clips) != 1 {
		t.Errorf("hole == skipTicks: got %d parts, want 1 (continuous)", len(plan.Clips))
	}
	overLimit := testResult([]KillEvent{
		mkKill(1, 2000, "alice", "carol", "AK-47"),
		mkKill(1, 2001+tPre+tPost+tSkip, "alice", "dave", "AK-47"), // hole == 97
	}, r1)
	plan := buildRenderPlan(overLimit, testOpts())
	if len(plan.Clips) != 2 {
		t.Fatalf("hole == skipTicks+1: got %d parts, want 2", len(plan.Clips))
	}
	// The second part starts pre-roll before the second kill.
	if wantStart := 2001 + tPost + tSkip; plan.Clips[1].StartTick != wantStart {
		t.Errorf("part 2 start = %d, want %d", plan.Clips[1].StartTick, wantStart)
	}
	// Skip gap is rounded to ticks: 1.5 s at 64 tick = 96 ticks.
	opts := testOpts()
	opts.SkipGapSeconds = 1.51 // round(96.64) = 97 -> the 97-tick hole is kept in
	if plan := buildRenderPlan(overLimit, opts); len(plan.Clips) != 1 {
		t.Errorf("skip 1.51 s (97 ticks), hole 97: got %d parts, want 1", len(plan.Clips))
	}
}

func TestRoundWinningKillCapturedUntilOfficialEnd(t *testing.T) {
	// R4 of the test demo: kills at 25236, 28182, 28489 and the round-winning
	// kill at 30463 == EndTick; the round officially ends 448 ticks later.
	r4 := Round{Number: 4, StartTick: 23347, FreezeEndTick: 24627, EndTick: 30463, OfficialEndTick: 30911}
	kills := []KillEvent{
		mkKill(4, 25236, "alice", "bob", "M4A4"),
		mkKill(4, 28182, "alice", "carol", "M4A4"),
		mkKill(4, 28489, "alice", "dave", "M4A4"),
		mkKill(4, 30463, "alice", "erin", "M4A4"),
	}
	plan := buildRenderPlan(testResult(kills, r4), testOpts())
	want := []string{
		"clip-0001 hl-0001 1/3 25108-25396 kill multi-kill",
		"clip-0002 hl-0001 2/3 28054-28649 kill multi-kill",
		"clip-0003 hl-0001 3/3 30335-30623 kill multi-kill",
	}
	if len(plan.Clips) != len(want) {
		t.Fatalf("got %d clips, want %d", len(plan.Clips), len(want))
	}
	for i, w := range want {
		if got := clipSummary(plan.Clips[i]); got != w {
			t.Errorf("clip %d = %q, want %q", i, got, w)
		}
	}
	last := plan.Clips[2]
	// The kill frame at EndTick must be inside the recorded range with post-roll after it.
	if last.KillTicks[0] != 30463 || last.EndTick <= last.KillTicks[0] {
		t.Errorf("round-winning kill tick %d not followed by post-roll (end %d)", last.KillTicks[0], last.EndTick)
	}
	if last.EndTick-last.KillTicks[0] != tPost {
		t.Errorf("post-roll after round-winning kill = %d ticks, want %d", last.EndTick-last.KillTicks[0], tPost)
	}

	// The post-roll never runs past the official end of the round.
	rShort := r4
	rShort.OfficialEndTick = 30550
	plan = buildRenderPlan(testResult(kills, rShort), testOpts())
	if got := plan.Clips[2].EndTick; got != 30550 {
		t.Errorf("official-end clamp: end = %d, want 30550", got)
	}

	// Without OfficialEndTick the end falls back to EndTick.
	rNoOfficial := Round{Number: 4, StartTick: 23347, FreezeEndTick: 24627, EndTick: 30463}
	plan = buildRenderPlan(testResult(kills, rNoOfficial), testOpts())
	if got := plan.Clips[2].EndTick; got != 30463 {
		t.Errorf("fallback end = %d, want EndTick 30463", got)
	}

	// The start is still clamped to the round start.
	rLate := Round{Number: 5, StartTick: 40000, FreezeEndTick: 41000, EndTick: 50000, OfficialEndTick: 50448}
	plan = buildRenderPlan(testResult([]KillEvent{mkKill(5, 40100, "alice", "bob", "AK-47")}, rLate), testOpts())
	if len(plan.Clips) != 1 || plan.Clips[0].StartTick != 40000 || plan.Clips[0].EndTick != 40260 {
		t.Fatalf("round-start clamp: got %+v", plan.Clips)
	}
}

func TestMinKillsMaxClipsAndSortWorkOnHighlights(t *testing.T) {
	r1 := Round{Number: 1, StartTick: 1000, FreezeEndTick: 1500, EndTick: 20000, OfficialEndTick: 20000}
	r2 := Round{Number: 2, StartTick: 21000, FreezeEndTick: 21500, EndTick: 40000, OfficialEndTick: 40000}
	r3 := Round{Number: 3, StartTick: 41000, FreezeEndTick: 41500, EndTick: 60000, OfficialEndTick: 60000}
	kills := []KillEvent{
		// R1: alice 3 plain kills far apart -> 3 parts, score 3*10 + 2*20 + 3 opening = 73
		mkKill(1, 3000, "alice", "carol", "AK-47"),
		mkKill(1, 6000, "alice", "dave", "AK-47"),
		mkKill(1, 9000, "alice", "erin", "AK-47"),
		// R2: bob 1 opening kill -> score 10 + 3 = 13
		mkKill(2, 23000, "bob", "carol", "M4A4"),
		// R3: dave 2 kills close together, both with every bonus flag -> 2 parts? no, 1 part
	}
	d1 := mkKill(3, 43000, "dave", "frank", "AWP")
	d1.IsHeadshot, d1.IsNoScope, d1.IsWallbang, d1.IsThroughSmoke = true, true, true, true
	d1.IsKillerBlinded, d1.IsKillerAirborne, d1.IsVictimAirborne = true, true, true
	d2 := mkKill(3, 43100, "dave", "grace", "AWP")
	d2.IsHeadshot, d2.IsNoScope, d2.IsWallbang, d2.IsThroughSmoke = true, true, true, true
	d2.IsKillerBlinded, d2.IsKillerAirborne, d2.IsVictimAirborne = true, true, true
	kills = append(kills, d1, d2)
	res := testResult(kills, r1, r2, r3)

	// Full timeline plan: 3 highlights, 5 parts.
	plan := buildRenderPlan(res, testOpts())
	want := []string{
		"clip-0001 hl-0001 1/3 2872-3160 kill multi-kill",
		"clip-0002 hl-0001 2/3 5872-6160 kill multi-kill",
		"clip-0003 hl-0001 3/3 8872-9160 kill multi-kill",
		"clip-0004 hl-0002 1/1 22872-23160 kill kill",
		"clip-0005 hl-0003 1/1 42872-43260 kill multi-kill",
	}
	if len(plan.Clips) != len(want) {
		t.Fatalf("timeline: got %d clips, want %d", len(plan.Clips), len(want))
	}
	for i, w := range want {
		if got := clipSummary(plan.Clips[i]); got != w {
			t.Errorf("timeline clip %d = %q, want %q", i, got, w)
		}
	}
	// killEventScore: 10+4+5+3+2+2+2+1 = 29 per kill; 2 kills -> 58 + 20 = 78, +3 opening = 81.
	if got := plan.Clips[4].Score; got != 81 {
		t.Errorf("dave score = %d, want 81", got)
	}
	if got := plan.Clips[0].Score; got != 73 {
		t.Errorf("alice score = %d, want 73", got)
	}
	if got := plan.Clips[3].Score; got != 13 {
		t.Errorf("bob score = %d, want 13", got)
	}

	// --max-clips 2 keeps 2 highlights = alice's 3 parts + bob's 1 part.
	opts := testOpts()
	opts.MaxClips = 2
	plan = buildRenderPlan(res, opts)
	if len(plan.Clips) != 4 || plan.Clips[2].HighlightID != "hl-0001" || plan.Clips[3].HighlightID != "hl-0002" {
		t.Errorf("max-clips 2: got %d clips: %v", len(plan.Clips), plan.Clips)
	}

	// --min-kills 2 drops bob's single kill.
	opts = testOpts()
	opts.MinKills = 2
	plan = buildRenderPlan(res, opts)
	if len(plan.Clips) != 4 {
		t.Fatalf("min-kills 2: got %d clips, want 4", len(plan.Clips))
	}
	for _, c := range plan.Clips {
		if c.TargetName == "bob" {
			t.Errorf("min-kills 2: bob's single kill should be filtered out")
		}
	}

	// --sort score --max-clips 1 picks dave (81), keeping his part together.
	opts = testOpts()
	opts.Sort = "score"
	opts.MaxClips = 1
	plan = buildRenderPlan(res, opts)
	if len(plan.Clips) != 1 || plan.Clips[0].TargetName != "dave" || plan.Clips[0].HighlightID != "hl-0001" {
		t.Errorf("sort score max 1: got %+v", plan.Clips)
	}

	// --sort score without a limit: dave (81), alice (73, 3 parts adjacent), bob (13).
	opts = testOpts()
	opts.Sort = "score"
	plan = buildRenderPlan(res, opts)
	var got []string
	for _, c := range plan.Clips {
		got = append(got, c.HighlightID+" "+c.TargetName+" "+itoa(c.Part)+"/"+itoa(c.Parts))
	}
	wantOrder := []string{"hl-0001 dave 1/1", "hl-0002 alice 1/3", "hl-0002 alice 2/3", "hl-0002 alice 3/3", "hl-0003 bob 1/1"}
	if !reflect.DeepEqual(got, wantOrder) {
		t.Errorf("sort score order = %v, want %v", got, wantOrder)
	}
}

func TestDeathsAttachToOwnPartOrStandalone(t *testing.T) {
	r1 := Round{Number: 1, StartTick: 1000, FreezeEndTick: 1500, EndTick: 20000, OfficialEndTick: 20000}
	kills := []KillEvent{
		mkKill(1, 2000, "alice", "carol", "AK-47"),
		mkKill(1, 2100, "alice", "dave", "AK-47"),
		mkKill(1, 2150, "bob", "alice", "M4A4"),       // trade: alice dies inside her part 1 [1872, 2260]
		mkKill(1, 2600, "carol", "dave", "Glock-18"),  // dave has no kills -> standalone death clip
		mkKill(1, 3000, "alice", "erin", "AK-47"),     // alice's part 2 [2872, 3160]
		mkKill(1, 4000, "carol", "alice", "Glock-18"), // alice dies in the skipped pause -> standalone
	}
	opts := testOpts()
	opts.IncludeDeaths = true
	plan := buildRenderPlan(testResult(kills, r1), opts)

	type row struct{ hl, who, part, span, kind string }
	var rows []row
	for _, c := range plan.Clips {
		rows = append(rows, row{c.HighlightID, c.TargetName, itoa(c.Part) + "/" + itoa(c.Parts), itoa(c.StartTick) + "-" + itoa(c.EndTick), c.Kind})
	}
	// Every kill also yields a death event for its victim (include-deaths).
	want := []row{
		{"hl-0001", "alice", "1/2", "1872-2260", "mixed"}, // 2 kills + her death at 2150
		{"hl-0001", "alice", "2/2", "2872-3160", "kill"},  // kill at 3000
		{"hl-0002", "carol", "1/1", "1872-2160", "death"}, // carol died at 2000, before any of her kills
		{"hl-0003", "dave", "1/1", "1972-2260", "death"},  // dave died at 2100 (no kills by dave)
		{"hl-0004", "bob", "1/1", "2022-2310", "kill"},    // bob's trade kill at 2150
		{"hl-0005", "carol", "1/2", "2472-2760", "kill"},  // carol's kill of dave at 2600
		{"hl-0005", "carol", "2/2", "3872-4160", "kill"},  // carol's kill of alice at 4000 (jump cut)
		{"hl-0006", "dave", "1/1", "2472-2760", "death"},  // dave died again at 2600
		{"hl-0007", "erin", "1/1", "2872-3160", "death"},  // erin died at 3000
		{"hl-0008", "alice", "1/1", "3872-4160", "death"}, // alice died in the skipped pause -> standalone
	}
	if !reflect.DeepEqual(rows, want) {
		t.Fatalf("clips:\n got  %v\n want %v", rows, want)
	}
	part1 := plan.Clips[0]
	if !reflect.DeepEqual(part1.KillTicks, []int{2000, 2100}) || !reflect.DeepEqual(part1.DeathTicks, []int{2150}) {
		t.Errorf("part 1 ticks: kills %v deaths %v", part1.KillTicks, part1.DeathTicks)
	}
	// Events of the part are in tick order: kill, kill, death.
	var kinds []string
	for _, k := range part1.Kills {
		kinds = append(kinds, k.Kind+":"+itoa(k.Tick))
	}
	if wantKinds := []string{"kill:2000", "kill:2100", "death:2150"}; !reflect.DeepEqual(kinds, wantKinds) {
		t.Errorf("part 1 events = %v, want %v", kinds, wantKinds)
	}
	// Highlight score: 3 kills (30) + 3 opening (tick 2000) + 2*20 multi-kill bonus + death (2) = 75.
	if part1.Score != 75 || part1.Reason != "multi-kill" {
		t.Errorf("alice score/reason = %d/%q, want 75/multi-kill", part1.Score, part1.Reason)
	}
	// carol: 2 plain kills -> 10+10+20 = 40, multi-kill, both parts carry it.
	if plan.Clips[5].Score != 40 || plan.Clips[5].Reason != "multi-kill" || plan.Clips[6].Score != 40 {
		t.Errorf("carol score/reason = %d/%q (part 2: %d/%q), want 40/multi-kill", plan.Clips[5].Score, plan.Clips[5].Reason, plan.Clips[6].Score, plan.Clips[6].Reason)
	}
	for _, i := range []int{2, 3, 7, 8, 9} {
		if c := plan.Clips[i]; c.Score != 2 || c.Reason != "death" || c.Kind != "death" {
			t.Errorf("standalone death clip %d: score/reason/kind = %d/%q/%q, want 2/death/death", i, c.Score, c.Reason, c.Kind)
		}
	}
	// The trade death was attached to alice's highlight, not listed as its own clip:
	// only her death in the skipped pause (tick 4000) is a standalone death clip.
	aliceDeaths := 0
	for _, c := range plan.Clips {
		if c.TargetName == "alice" && c.Kind == "death" {
			aliceDeaths++
			if !reflect.DeepEqual(c.DeathTicks, []int{4000}) {
				t.Errorf("alice standalone death clip has deathTicks %v, want [4000]", c.DeathTicks)
			}
		}
	}
	if aliceDeaths != 1 {
		t.Errorf("alice standalone death clips = %d, want 1", aliceDeaths)
	}
	// Without --include-deaths there are no death clips at all.
	plan = buildRenderPlan(testResult(kills, r1), testOpts())
	for _, c := range plan.Clips {
		if c.Kind != "kill" || len(c.DeathTicks) != 0 {
			t.Errorf("include-deaths off: unexpected %s clip %s", c.Kind, c.ID)
		}
	}
}

func TestWeaponFilterTeamKillsAndInvalidKills(t *testing.T) {
	r1 := Round{Number: 1, StartTick: 1000, FreezeEndTick: 1500, EndTick: 20000, OfficialEndTick: 20000}
	tk := mkKill(1, 2300, "dave", "erin", "AK-47")
	tk.IsTeamKill = true
	world := mkKill(1, 2400, "carol", "dave", "HE Grenade")
	world.KillerName, world.KillerSteamID = nil, nil // world kill: no POV
	suicide := mkKill(1, 2500, "erin", "erin", "AK-47")
	kills := []KillEvent{
		mkKill(1, 2000, "alice", "carol", "AWP"),
		mkKill(1, 2100, "bob", "dave", "AK-47"),
		mkKill(1, 2200, "carol", "alice", "Knife"),
		tk, world, suicide,
	}
	res := testResult(kills, r1)

	targets := func(opts planOptions) []string {
		var out []string
		for _, c := range buildRenderPlan(res, opts).Clips {
			out = append(out, c.TargetName)
		}
		return out
	}
	if got, want := targets(testOpts()), []string{"alice", "bob", "carol"}; !reflect.DeepEqual(got, want) {
		t.Errorf("default targets = %v, want %v", got, want)
	}
	opts := testOpts()
	opts.Weapons = []string{"awp"}
	if got, want := targets(opts), []string{"alice"}; !reflect.DeepEqual(got, want) {
		t.Errorf("weapons awp = %v, want %v", got, want)
	}
	opts = testOpts()
	opts.Weapons = []string{"rifle"}
	if got, want := targets(opts), []string{"bob"}; !reflect.DeepEqual(got, want) {
		t.Errorf("weapons rifle = %v, want %v", got, want)
	}
	opts = testOpts()
	opts.IncludeTeamKill = true
	if got, want := targets(opts), []string{"alice", "bob", "carol", "dave"}; !reflect.DeepEqual(got, want) {
		t.Errorf("include teamkills = %v, want %v", got, want)
	}
}

func TestWeaponMatches(t *testing.T) {
	cases := []struct {
		weapon  string
		filters []string
		want    bool
	}{
		{"AWP", nil, true},
		{"AWP", []string{"awp"}, true},
		{"SSG 08", []string{"sniper"}, true},
		{"G3SG1", []string{"sniper"}, true},
		{"AK-47", []string{"rifle"}, true},
		{"M4A1-S", []string{"rifle"}, true},
		{"Desert Eagle", []string{"deagle"}, true},
		{"Desert Eagle", []string{"pistol"}, true},
		{"Glock-18", []string{"pistol"}, true},
		{"MP9", []string{"smg"}, true},
		{"XM1014", []string{"shotgun"}, true},
		{"Negev", []string{"lmg"}, true},
		{"HE Grenade", []string{"grenade"}, true},
		{"Incendiary Grenade", []string{"grenade"}, true},
		{"Knife", []string{"knife"}, true},
		{"Zeus x27", []string{"zeus"}, true},
		{"AWP", []string{"pistol"}, false},
		{"", []string{"awp"}, false},
		{"", nil, true},
		{"M4A4", []string{"ak", "m4a4"}, true},
	}
	for _, c := range cases {
		if got := weaponMatches(c.weapon, c.filters); got != c.want {
			t.Errorf("weaponMatches(%q, %v) = %v, want %v", c.weapon, c.filters, got, c.want)
		}
	}
}

func TestOpeningAndTradeFlags(t *testing.T) {
	r1 := Round{Number: 1, StartTick: 1000, FreezeEndTick: 1500, EndTick: 20000, OfficialEndTick: 20000}
	r2 := Round{Number: 2, StartTick: 21000, FreezeEndTick: 21500, EndTick: 40000, OfficialEndTick: 40000}
	// R1: dave team-kills erin first (included via IncludeTeamKill) - that must
	// not take the opening slot; alice's kill at 2000 is the opening kill and
	// bob's kill at 2150 is a trade kill (flagged by the parser).
	tk := mkKill(1, 1900, "dave", "erin", "AK-47")
	tk.IsTeamKill = true
	trade := mkKill(1, 2150, "bob", "alice", "M4A4")
	trade.IsTradeKill = true
	kills := []KillEvent{
		tk,
		mkKill(1, 2000, "alice", "carol", "AK-47"),
		trade,
		// R2: carol's kill at 23000 is the opening kill of round 2.
		mkKill(2, 23000, "carol", "dave", "Glock-18"),
	}
	opts := testOpts()
	opts.IncludeTeamKill = true
	opts.Sort = "score"
	plan := buildRenderPlan(testResult(kills, r1, r2), opts)

	byTarget := map[string]RenderClip{}
	for _, c := range plan.Clips {
		byTarget[c.TargetName] = c
	}
	// alice: opening kill = 10 + 3 = 13.
	if c := byTarget["alice"]; c.Score != 13 || len(c.Kills) != 1 || !c.Kills[0].Opening || c.Kills[0].Trade {
		t.Errorf("alice: score=%d kills=%+v, want 13 with opening flag", c.Score, c.Kills)
	}
	// bob: trade kill = 10 + 2 = 12.
	if c := byTarget["bob"]; c.Score != 12 || len(c.Kills) != 1 || c.Kills[0].Opening || !c.Kills[0].Trade {
		t.Errorf("bob: score=%d kills=%+v, want 12 with trade flag", c.Score, c.Kills)
	}
	// carol: round 2 opening kill = 13 (not a trade).
	if c := byTarget["carol"]; c.Score != 13 || len(c.Kills) != 1 || !c.Kills[0].Opening || c.Kills[0].Trade {
		t.Errorf("carol: score=%d kills=%+v, want 13 with opening flag", c.Score, c.Kills)
	}
	// dave: team kill, neither opening nor trade -> 10.
	if c := byTarget["dave"]; c.Score != 10 || len(c.Kills) != 1 || c.Kills[0].Opening || c.Kills[0].Trade {
		t.Errorf("dave: score=%d kills=%+v, want 10 without flags", c.Score, c.Kills)
	}
	// Score order: alice (13, earlier tick) and carol (13) first, then bob (12), dave (10).
	var order []string
	for _, c := range plan.Clips {
		order = append(order, c.TargetName)
	}
	wantOrder := []string{"alice", "carol", "bob", "dave"}
	if !reflect.DeepEqual(order, wantOrder) {
		t.Errorf("score order = %v, want %v", order, wantOrder)
	}

	// Without team kills: the opening slot of round 1 still belongs to alice.
	opts = testOpts()
	plan = buildRenderPlan(testResult(kills, r1, r2), opts)
	for _, c := range plan.Clips {
		if c.TargetName == "alice" && (!c.Kills[0].Opening || c.Score != 13) {
			t.Errorf("default opts alice: score=%d kills=%+v", c.Score, c.Kills)
		}
	}
}

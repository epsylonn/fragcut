package main

import (
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/cs"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/events"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/msg"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/sendtables"
	"google.golang.org/protobuf/proto"
)

// parserVersion identifies the parser in DemoParseResult.ParserVersion.
const parserVersion = programName + " " + version

// parseState is the mutable state threaded through the demoinfocs event
// handlers of one ParseDemo run.
type parseState struct {
	radarReplay *radarReplayCollector
	gameState   *demoinfocs.GameState
	result      DemoParseResult

	playersBySteamID map[string]*Player
	playersByName    map[string]*Player
	players          []*Player
	weaponsSeen      map[string]struct{}
	originalWeapons  *originalWeaponCollector
	rewriteIndex     *rewriteIndexCollector

	utilityIndexByID           map[string]int
	utilityIDByGrenadeEntityID map[string]utilityEventLink
	flashUtilityIDByEntityID   map[int]utilityEventLink
	activeInfernoUtilityByID   map[cs.UniqueID]string
	thrownGrenadesByEntityID   map[int]thrownGrenadeInfo
	recentThrownGrenades       []thrownGrenadeInfo

	rounds                     []Round
	roundIndexByNumber         map[int]int
	currentRoundNumber         int
	currentRoundOpen           bool
	pendingOfficialRoundNumber int
	warningsSeen               map[string]struct{}
	excludedSeen               map[string]struct{}
	matchStarted               bool
	openingRoundLive           bool
}

// cmdParse implements `parse --demo <path> [--json]`.
func cmdParse(args []string) error {
	fs := flag.NewFlagSet("parse", flag.ContinueOnError)
	demoPath := fs.String("demo", "", "Path to the .dem file")
	asJSON := fs.Bool("json", false, "Output JSON result")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *demoPath == "" {
		return errors.New("missing required --demo flag")
	}
	res, err := ParseDemo(*demoPath)
	if err != nil {
		return err
	}
	if !*asJSON {
		return nil
	}
	return writeJSON(res)
}

// ParseDemo parses the demo at demoPath and returns the normalized result.
//
// The demo is streamed through demoinfocs with user-command parsing disabled
// while a SHA-256 fingerprint is computed over the same bytes. After parsing,
// the file's size and modification time are re-checked so a demo that
// changed during analysis is rejected.
func ParseDemo(demoPath string) (DemoParseResult, error) {
	var zero DemoParseResult

	f, err := os.Open(demoPath)
	if err != nil {
		return zero, fmt.Errorf("open demo: %w", err)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return zero, fmt.Errorf("stat demo: %w", err)
	}
	size := info.Size()

	h := sha256.New()
	tee := io.TeeReader(f, h)
	p := demoinfocs.NewParser(tee, demoinfocs.WithUserCmdParsing(demoinfocs.UserCmdParsingDisabled))
	defer p.Close()
	gs := p.GameState()

	state := &parseState{
		radarReplay: newRadarReplayCollector(),
		gameState:   gs,
		result: DemoParseResult{
			ParsedAt:      time.Now().Format(time.RFC3339),
			ParserBuildID: getParserBuildID(),
			DemoID:        buildDemoID(demoPath, size),
			FilePath:      demoPath,
			FileName:      filepath.Base(demoPath),
			FileSizeBytes: size,
			ParserVersion: parserVersion,
			MatchDate:     readMatchDate(demoPath),
			MapName:       "",
			Players:       []Player{},
			Rounds:        []Round{},
			Kills:         []KillEvent{},
			Utilities:     []UtilityEvent{},
			Weapons:       []string{},
			Warnings:      []string{},
			Debug:         DebugInfo{ExcludedPlayers: []ExcludedPlayer{}},
		},
		playersBySteamID:           make(map[string]*Player),
		playersByName:              make(map[string]*Player),
		players:                    []*Player{},
		weaponsSeen:                make(map[string]struct{}),
		originalWeapons:            newOriginalWeaponCollector(),
		rewriteIndex:               newRewriteIndexCollector(),
		utilityIndexByID:           make(map[string]int),
		utilityIDByGrenadeEntityID: make(map[string]utilityEventLink),
		flashUtilityIDByEntityID:   make(map[int]utilityEventLink),
		activeInfernoUtilityByID:   make(map[cs.UniqueID]string),
		thrownGrenadesByEntityID:   make(map[int]thrownGrenadeInfo),
		recentThrownGrenades:       []thrownGrenadeInfo{},
		roundIndexByNumber:         make(map[int]int),
		warningsSeen:               make(map[string]struct{}),
		excludedSeen:               make(map[string]struct{}),
	}

	registerEventHandlers(p, state)
	if err := p.ParseToEnd(context.Background()); err != nil {
		return zero, fmt.Errorf("parse demo events: %w", err)
	}

	// Map preparation groups are stored after the demo's network stream; the
	// collector points MapPreparation at a trailer that is only read here.
	if mp := state.rewriteIndex.index.MapPreparation; mp != nil {
		if err := readGroupTrailer(mp, f, size); err == nil {
			if len(mp.Groups) == 0 {
				state.rewriteIndex.index.MapPreparation = nil
			}
		} else {
			addWarning(state, "map preparation unavailable: "+err.Error())
			state.rewriteIndex.index.MapPreparation = nil
		}
	}

	if _, err := io.Copy(io.Discard, tee); err != nil {
		return zero, fmt.Errorf("finish demo fingerprint: %w", err)
	}

	info2, err := f.Stat()
	if err != nil {
		return zero, fmt.Errorf("stat parsed demo: %w", err)
	}
	if info2.Size() != info.Size() || !info2.ModTime().Equal(info.ModTime()) {
		return zero, errors.New("demo changed during analysis")
	}

	ticks := gs.IngameTick()
	sum := hex.EncodeToString(h.Sum(nil))
	state.result.RewriteIndex = state.rewriteIndex.result(ticks, sum, info2.Size())
	state.result.TickRate = p.TickRate()
	state.result.DurationTicks = gs.IngameTick()
	state.result.DurationSeconds = p.CurrentTime().Seconds()

	captureMatchScore(p, state)
	if state.result.TickRate <= 0 {
		addWarning(state, "tick rate could not be derived from the parsed demo")
	}

	collectRemainingPlayers(p, state)

	if state.currentRoundOpen {
		tick := gs.IngameTick()
		if idx, ok := state.roundIndexByNumber[state.currentRoundNumber]; ok {
			if state.rounds[idx].EndTick == 0 {
				state.rounds[idx].EndTick = tick
			}
			state.currentRoundOpen = false
		}
	}

	finalizeRoundBoundaries(state)
	normalizeCompetitiveRounds(state)

	actionPlayers := 0
	for _, pl := range state.players {
		if pl != nil && pl.seenInAction {
			actionPlayers++
		}
	}
	state.result.Debug.ActionPlayersCount = actionPlayers

	state.result.Players = collectPlayers(state)
	state.result.Debug.NormalizedPlayersCount = len(state.result.Players)
	state.result.OriginalWeapons = state.originalWeapons.result(state.result.Players)
	state.radarReplay.finalizeHits(state.result.Kills)
	state.result.RadarReplay = &state.radarReplay.result

	// Rounds is assigned as a plain slice-header copy (the original does not
	// clone it); the other slices are cloned so the result owns its backing
	// arrays.
	state.result.Rounds = state.rounds
	state.result.Kills = slices.Clone(state.result.Kills)
	state.result.Utilities = slices.Clone(state.result.Utilities)
	state.result.Weapons = collectWeapons(state)
	state.result.Warnings = slices.Clone(state.result.Warnings)

	// Normalize nil slices to empty ones so the JSON output never contains
	// null for these collections.
	if state.result.Rounds == nil {
		state.result.Rounds = []Round{}
	}
	if state.result.Kills == nil {
		state.result.Kills = []KillEvent{}
	}
	if state.result.Utilities == nil {
		state.result.Utilities = []UtilityEvent{}
	}
	if state.result.Weapons == nil {
		state.result.Weapons = []string{}
	}
	if state.result.Warnings == nil {
		state.result.Warnings = []string{}
	}
	if state.result.Debug.ExcludedPlayers == nil {
		state.result.Debug.ExcludedPlayers = []ExcludedPlayer{}
	}

	if len(state.result.MapName) == 0 {
		state.result.MapName = "Unknown"
		addWarning(state, "map name was not available in the parsed demo")
	}

	return state.result, nil
}

// registerEventHandlers wires every demoinfocs handler used by the parser.
func registerEventHandlers(p *demoinfocs.Parser, state *parseState) {
	registerRadarReplayHandlers(p, state)

	p.On[events.ScoreUpdated](func(events.ScoreUpdated) {
		captureMatchScore(p, state)
	})
	registerRewriteIndexHandlers(p, state.rewriteIndex)

	p.OnNetMessage(func(m *msg.CSVCMsg_ServerInfo) {
		if name := strings.TrimSpace(m.GetMapName()); name != "" {
			state.result.MapName = name
		}
	})

	p.On[events.MatchStart](func(events.MatchStart) {})

	p.On[events.MatchStartedChanged](func(ev events.MatchStartedChanged) {
		if !ev.NewIsStarted {
			state.matchStarted = false
			return
		}
		if !state.matchStarted {
			resetCompetitiveMatchState(state)
		}
		state.matchStarted = true
	})

	p.On[events.RoundStart](func(events.RoundStart) {
		handleRoundStart(p, state)
	})
	p.On[events.RoundFreezetimeEnd](func(events.RoundFreezetimeEnd) {
		handleRoundFreezetimeEnd(p, state)
	})
	p.On[events.RoundEnd](func(ev events.RoundEnd) {
		handleRoundEnd(p, state, ev)
	})
	p.On[events.RoundEndOfficial](func(events.RoundEndOfficial) {
		handleRoundEndOfficial(p, state)
	})
	p.On[events.Kill](func(ev events.Kill) {
		handleKill(p, state, ev)
	})

	registerUtilityEventHandlers(p, state)
	registerOriginalWeaponHandlers(p, state)
}

// matchActive reports whether competitive match tracking is currently active.
// Events observed before the match starts (or during warmup) are ignored.
func matchActive(gs *demoinfocs.GameState, state *parseState) bool {
	return state.matchStarted || (gs != nil && gs.IsMatchStarted() && !gs.IsWarmupPeriod())
}

// handleRoundStart closes the previous open round and opens a new one.
func handleRoundStart(p *demoinfocs.Parser, state *parseState) {
	gs := p.GameState()
	if !matchActive(gs, state) {
		return
	}
	tick := gs.IngameTick()

	if state.currentRoundOpen {
		if idx, ok := state.roundIndexByNumber[state.currentRoundNumber]; ok {
			if state.rounds[idx].EndTick == 0 {
				state.rounds[idx].EndTick = tick
			}
			state.currentRoundOpen = false
		}
	}

	if state.currentRoundNumber == 0 {
		state.currentRoundNumber = 1
	} else if !state.currentRoundOpen {
		if _, ok := state.roundIndexByNumber[state.currentRoundNumber]; ok {
			state.currentRoundNumber++
		}
	}

	if len(state.rounds) == 0 {
		// The very first RoundStart tells us whether the demo begins with a
		// live round (no freezetime) or a normal freeze period.
		state.openingRoundLive = gs.IsMatchStarted() && !gs.IsWarmupPeriod() && !gs.IsFreezetimePeriod() && gs.TotalRoundsPlayed() == 0
	}

	state.roundIndexByNumber[state.currentRoundNumber] = len(state.rounds)
	state.rounds = append(state.rounds, Round{
		Number:     state.currentRoundNumber,
		StartTick:  tick,
		KillIDs:    []string{},
		UtilityIDs: []string{},
	})
	state.currentRoundOpen = true
}

// handleRoundFreezetimeEnd opens a round if RoundStart was missed and records
// the tick at which the freeze period ended.
func handleRoundFreezetimeEnd(p *demoinfocs.Parser, state *parseState) {
	gs := p.GameState()
	if !matchActive(gs, state) {
		return
	}
	if !state.currentRoundOpen {
		if state.currentRoundNumber == 0 {
			state.currentRoundNumber = 1
		}
		state.roundIndexByNumber[state.currentRoundNumber] = len(state.rounds)
		state.rounds = append(state.rounds, Round{
			Number:     state.currentRoundNumber,
			StartTick:  gs.IngameTick(),
			KillIDs:    []string{},
			UtilityIDs: []string{},
		})
		state.currentRoundOpen = true
	}
	if idx, ok := state.roundIndexByNumber[state.currentRoundNumber]; ok {
		state.rounds[idx].FreezeEndTick = gs.IngameTick()
	}
}

// handleRoundEnd records the winner and closes the open round. The official
// end is recorded separately by RoundEndOfficial.
func handleRoundEnd(p *demoinfocs.Parser, state *parseState, ev events.RoundEnd) {
	gs := p.GameState()
	if !matchActive(gs, state) {
		return
	}
	tick := gs.IngameTick()

	var winnerSide *string
	switch ev.Winner {
	case cs.TeamSpectators:
		winnerSide = ptr("Spectator")
	case cs.TeamTerrorists:
		winnerSide = ptr("T")
	case cs.TeamCounterTerrorists:
		winnerSide = ptr("CT")
	}

	if state.currentRoundOpen {
		if idx, ok := state.roundIndexByNumber[state.currentRoundNumber]; ok {
			if state.rounds[idx].EndTick == 0 {
				state.rounds[idx].EndTick = tick
			}
			if winnerSide != nil {
				state.rounds[idx].WinnerSide = winnerSide
			}
			state.currentRoundOpen = false
		}
	}
	state.pendingOfficialRoundNumber = state.currentRoundNumber
}

// handleRoundEndOfficial stamps the official end tick on the round that was
// closed by RoundEnd and advances the round counter.
func handleRoundEndOfficial(p *demoinfocs.Parser, state *parseState) {
	gs := p.GameState()
	if !matchActive(gs, state) {
		return
	}
	tick := gs.IngameTick()

	key := state.pendingOfficialRoundNumber
	if key == 0 {
		key = state.currentRoundNumber
	}
	if idx, ok := state.roundIndexByNumber[key]; ok {
		if state.rounds[idx].OfficialEndTick == 0 {
			state.rounds[idx].OfficialEndTick = tick
		}
		if state.rounds[idx].EndTick == 0 {
			state.rounds[idx].EndTick = tick
		}
		state.pendingOfficialRoundNumber = 0
		if key == state.currentRoundNumber {
			state.currentRoundNumber++
		}
	}
}

// handleKill builds a normalized kill event, feeds the radar replay collector
// and records it in the current round.
func handleKill(p *demoinfocs.Parser, state *parseState, ev events.Kill) {
	gs := p.GameState()
	if !matchActive(gs, state) {
		return
	}
	seconds := p.CurrentTime().Seconds()
	tickRate := p.TickRate()
	kill, ok := buildKillEvent(seconds, tickRate, state, gs.IngameTick(), ev)
	if !ok {
		return
	}
	state.radarReplay.captureKill(&kill)
	state.result.Kills = append(state.result.Kills, kill)
	// The original looks the round up by the state's current round number,
	// which buildKillEvent keeps equal to kill.RoundNumber.
	if idx, ok := state.roundIndexByNumber[state.currentRoundNumber]; ok {
		state.rounds[idx].KillIDs = append(state.rounds[idx].KillIDs, kill.ID)
	}
}

// buildKillEvent converts a demoinfocs Kill event into the normalized
// KillEvent model. It returns ok=false for events that should be dropped
// (world damage that is not a bomb explosion).
func buildKillEvent(seconds, tickRate float64, state *parseState, tick int, ev events.Kill) (KillEvent, bool) {
	roundNumber := state.currentRoundNumber
	if roundNumber == 0 {
		if len(state.rounds) == 0 {
			state.currentRoundNumber = 1
			state.rounds = append(state.rounds, Round{
				Number:     1,
				StartTick:  tick,
				KillIDs:    []string{},
				UtilityIDs: []string{},
			})
			state.roundIndexByNumber[state.currentRoundNumber] = 0
			state.currentRoundOpen = true
		}
		roundNumber = 1
	}

	kSteam, kName, kTeam, kSide := playerIdentity(ev.Killer)
	vSteam, vName, vTeam, vSide := playerIdentity(ev.Victim)
	aSteam, aName, aTeam, aSide := playerIdentity(ev.Assister)
	weapon := weaponNameValue(ev.Weapon)

	// Kills without a killer but with a victim are world deaths. A C4
	// explosion is attributed to "Bomb"; everything else to "World".
	if kSteam == nil && kName == nil && vName != nil {
		if weapon != nil && isBombToken(normalizeToken(*weapon)) {
			kName = ptr("Bomb")
		} else {
			kName = ptr("World")
		}
		kSide = ptr("UNKNOWN")
	}

	if shouldIgnoreKillEvent(kSteam, kName, weapon) {
		return KillEvent{}, false
	}

	if weapon != nil && len(*weapon) != 0 {
		state.weaponsSeen[*weapon] = struct{}{}
	}

	registerPlayerFromKill(state, kSteam, kName, kTeam, kSide, "killer")
	registerPlayerFromKill(state, vSteam, vName, vTeam, vSide, "victim")
	registerPlayerFromKill(state, aSteam, aName, aTeam, aSide, "assister")

	assignPlaybackIdentityFromParticipant(state, kSteam, kName, ev.Killer)
	assignPlaybackIdentityFromParticipant(state, vSteam, vName, ev.Victim)
	assignPlaybackIdentityFromParticipant(state, aSteam, aName, ev.Assister)

	isTeamKill := kSide != nil && vSide != nil && *kSide == *vSide
	if kSteam != nil && !isTeamKill {
		if pl, ok := state.playersBySteamID[*kSteam]; ok {
			pl.Kills++
		}
	}
	if vSteam != nil {
		if pl, ok := state.playersBySteamID[*vSteam]; ok {
			pl.Deaths++
		}
	}
	if aSteam != nil {
		if pl, ok := state.playersBySteamID[*aSteam]; ok {
			pl.Assists++
		}
	}

	id := fmt.Sprintf("r%d-k%d-t%d", roundNumber, len(state.result.Kills)+1, tick)

	kPos := state.playerRadarPosition(ev.Killer, kSide)
	vPos := state.playerRadarPosition(ev.Victim, vSide)

	isKillerAirborne := ev.Killer != nil && ev.Killer.IsAirborne()
	isKillerBlinded := ev.AttackerBlind || (ev.Killer != nil && ev.Killer.FlashDurationTimeRemaining() > 0)
	isVictimAirborne := ev.Victim != nil && ev.Victim.IsAirborne()
	isVictimBlinded := ev.Victim != nil && ev.Victim.FlashDurationTimeRemaining() > 0

	kill := KillEvent{
		ID:                id,
		RoundNumber:       roundNumber,
		Tick:              tick,
		Seconds:           seconds,
		KillerSteamID:     kSteam,
		KillerName:        kName,
		KillerSide:        kSide,
		KillerTeamName:    kTeam,
		KillerPosition:    kPos,
		VictimSteamID:     vSteam,
		VictimName:        vName,
		VictimSide:        vSide,
		VictimTeamName:    vTeam,
		VictimPosition:    vPos,
		AssisterSteamID:   aSteam,
		AssisterName:      aName,
		AssisterSide:      aSide,
		AssisterTeamName:  aTeam,
		Weapon:            weapon,
		IsHeadshot:        ev.IsHeadshot,
		IsWallbang:        ev.PenetratedObjects > 0,
		IsTeamKill:        isTeamKill,
		IsAssistedFlash:   ev.AssistedFlash,
		IsThroughSmoke:    ev.ThroughSmoke,
		IsNoScope:         ev.NoScope,
		IsKillerAirborne:  isKillerAirborne,
		IsKillerBlinded:   isKillerBlinded,
		IsVictimAirborne:  isVictimAirborne,
		IsVictimBlinded:   isVictimBlinded,
		PenetratedObjects: ev.PenetratedObjects,
	}
	applyTradeFlags(tickRate, state, &kill)
	return kill, true
}

// applyTradeFlags marks trade kills/deaths: a kill by the victim's teammate
// within five seconds (or 320 ticks when the tick rate is unusable) of the
// victim's death, against the same round.
func applyTradeFlags(tickRate float64, state *parseState, ev *KillEvent) {
	if ev.KillerSide == nil || ev.VictimSide == nil || *ev.KillerSide == *ev.VictimSide {
		return
	}
	window := int(tickRate * 5.0)
	if window < 1 {
		window = 320
	}
	for j := len(state.result.Kills) - 1; j >= 0; j-- {
		prev := &state.result.Kills[j]
		if prev.RoundNumber != ev.RoundNumber {
			return
		}
		if window < ev.Tick-prev.Tick {
			return
		}
		if prev.KillerSide == nil || prev.VictimSide == nil || *prev.KillerSide == *prev.VictimSide {
			continue
		}
		if *prev.VictimSide == *ev.KillerSide &&
			sameParticipant(prev.KillerSteamID, prev.KillerName, ev.VictimSteamID, ev.VictimName) {
			ev.IsTradeKill = true
			prev.IsTradeDeath = true
			return
		}
	}
}

// sameParticipant reports whether two kill participants identify the same
// player. Steam IDs are compared when both are present; otherwise the
// trimmed names are compared case-insensitively.
func sameParticipant(aSteam, aName, bSteam, bName *string) bool {
	if aSteam == nil || bSteam == nil {
		if aName == nil || bName == nil {
			return false
		}
		return strings.EqualFold(strings.TrimSpace(*aName), strings.TrimSpace(*bName))
	}
	return *aSteam == *bSteam
}

// ensurePlayer returns the Player for the given identity, creating and
// indexing it on first sight. Players are keyed by Steam ID and by name.
func ensurePlayer(state *parseState, steamID, name *string) *Player {
	if steamID != nil {
		if pl, ok := state.playersBySteamID[*steamID]; ok {
			if name != nil && pl.Name == "" {
				pl.Name = *name
			}
			return pl
		}
	}
	if name != nil {
		if pl, ok := state.playersByName[*name]; ok {
			if steamID != nil && pl.SteamID64 == nil {
				pl.SteamID64 = steamID
				state.playersBySteamID[*steamID] = pl
			}
			return pl
		}
	}
	nm := "Unknown"
	if name != nil && len(*name) != 0 {
		nm = *name
	}
	pl := &Player{SteamID64: steamID, Name: nm}
	state.players = append(state.players, pl)
	if steamID != nil {
		state.playersBySteamID[*steamID] = pl
	}
	if name != nil {
		state.playersByName[*name] = pl
	}
	return pl
}

// assignPlaybackIdentityFromParticipant copies the demo's playback identity
// (user ID and 1-based slot) from a live demoinfocs participant onto the
// normalized player.
func assignPlaybackIdentityFromParticipant(state *parseState, steamID, name *string, part *cs.Player) {
	if part == nil {
		return
	}
	pl := ensurePlayer(state, steamID, name)
	if pl == nil {
		return
	}
	if uid := part.UserID(); uid >= 0 {
		pl.UserID = ptr(uid)
		pl.Slot = ptr(uid + 1)
	}
}

// isPlayableParticipant reports whether a demoinfocs participant is an
// in-game player on one of the two competitive teams.
func isPlayableParticipant(part *cs.Player) bool {
	if part == nil {
		return false
	}
	team := part.Team()
	if team != cs.TeamTerrorists && team != cs.TeamCounterTerrorists {
		return false
	}
	if strings.TrimSpace(part.Name()) == "" {
		return false
	}
	return true
}

// normalizedPlayerExclusionReason explains why a normalized Player is left
// out of the result's Players list. An empty string means "include".
func normalizedPlayerExclusionReason(pl *Player) string {
	if pl == nil {
		return "nil player"
	}
	if pl.SteamID64 == nil || strings.TrimSpace(*pl.SteamID64) == "" {
		return "missing steam id"
	}
	if pl.seenInAction {
		return ""
	}
	if pl.Side == nil {
		return "missing competitive side"
	}
	if *pl.Side == "T" || *pl.Side == "CT" {
		return ""
	}
	return "non-competitive side"
}

// participantExclusionReason explains why a demoinfocs participant cannot be
// a competitive player. An empty string means the participant is acceptable.
func participantExclusionReason(part *cs.Player) string {
	if part == nil {
		return "nil participant"
	}
	if strings.TrimSpace(part.Name()) == "" {
		return "missing name"
	}
	switch part.Team() {
	case cs.TeamUnassigned:
		return "unassigned"
	case cs.TeamSpectators:
		return "spectator"
	}
	return ""
}

// isWorldIdentity reports whether an identity denotes the game world itself.
func isWorldIdentity(steamID, name *string) bool {
	if steamID != nil {
		return false
	}
	if name == nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(*name), "World")
}

// isBombIdentity reports whether an identity denotes the bomb entity.
func isBombIdentity(steamID, name *string) bool {
	if steamID != nil {
		return false
	}
	if name == nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(*name), "Bomb")
}

// recordExcludedPlayer appends an exclusion note to Debug.ExcludedPlayers,
// de-duplicated by (name, reason).
func recordExcludedPlayer(state *parseState, name, reason string) {
	reason = strings.TrimSpace(reason)
	if reason == "" {
		return
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = "Unknown"
	}
	key := name + "|" + reason
	if _, ok := state.excludedSeen[key]; ok {
		return
	}
	state.excludedSeen[key] = struct{}{}
	state.result.Debug.ExcludedPlayers = append(state.result.Debug.ExcludedPlayers, ExcludedPlayer{
		Name:   name,
		Reason: reason,
	})
}

// registerPlayerFromKill registers a kill participant seen in a Kill event
// and marks it as having participated in live play.
func registerPlayerFromKill(state *parseState, steamID, name, teamName, side *string, role string) {
	if isWorldIdentity(steamID, name) || isBombIdentity(steamID, name) {
		return
	}
	if steamID == nil && name == nil {
		if role != "assister" {
			addWarning(state, fmt.Sprintf("%s data was missing for at least one kill event", role))
		}
		return
	}
	pl := ensurePlayer(state, steamID, name)
	if pl == nil {
		return
	}
	pl.seenInAction = true
	if teamName != nil && len(*teamName) != 0 && pl.TeamName == nil {
		pl.TeamName = teamName
	}
	if side != nil && len(*side) != 0 && pl.Side == nil {
		pl.Side = side
	}
}

// collectRemainingPlayers merges the players known to demoinfocs at the end
// of the demo into the parser's player table and records exclusion reasons
// for participants that cannot be normalized.
func collectRemainingPlayers(p *demoinfocs.Parser, state *parseState) {
	gs := p.GameState()
	all := gs.Participants().All()
	playing := gs.Participants().Playing()
	state.result.Debug.ParticipantsAllCount = len(all)
	state.result.Debug.ParticipantsPlayingCount = len(playing)

	for _, part := range all {
		if part == nil {
			recordExcludedPlayer(state, "Unknown", "nil participant")
			continue
		}
		if reason := participantExclusionReason(part); reason != "" {
			recordExcludedPlayer(state, part.Name(), reason)
			continue
		}
		if !isPlayableParticipant(part) {
			continue
		}
		steamID, name, teamName, side := playerIdentity(part)
		pl := ensurePlayer(state, steamID, name)
		if pl == nil {
			continue
		}
		if uid := part.UserID(); uid >= 0 {
			pl.UserID = ptr(uid)
			pl.Slot = ptr(uid + 1)
		}
		if teamName != nil && len(*teamName) != 0 && pl.TeamName == nil {
			pl.TeamName = teamName
		}
		if side != nil && len(*side) != 0 && pl.Side == nil {
			pl.Side = side
		}
	}

	for _, part := range playing {
		if part == nil {
			continue
		}
		if !isPlayableParticipant(part) {
			recordExcludedPlayer(state, part.Name(), participantExclusionReason(part))
			continue
		}
		steamID, name, teamName, side := playerIdentity(part)
		pl := ensurePlayer(state, steamID, name)
		if pl == nil {
			continue
		}
		if uid := part.UserID(); uid >= 0 {
			pl.UserID = ptr(uid)
			pl.Slot = ptr(uid + 1)
		}
		if teamName != nil && len(*teamName) != 0 && pl.TeamName == nil {
			pl.TeamName = teamName
		}
		if side != nil && len(*side) != 0 && pl.Side == nil {
			pl.Side = side
		}
	}
}

// shouldIgnoreKillEvent reports whether a Kill event is not a competitive
// kill: world damage that is not a bomb explosion, or any "World" weapon.
func shouldIgnoreKillEvent(steamID, name, weapon *string) bool {
	if !isWorldIdentity(steamID, name) {
		if weapon == nil {
			return false
		}
		return normalizeToken(*weapon) == "world"
	}
	if weapon == nil {
		return true
	}
	switch normalizeToken(*weapon) {
	case "c4", "bomb", "weaponc4", "plantedc4":
		return false
	}
	return true
}

// isBombToken reports whether a normalized weapon token names the C4 bomb.
func isBombToken(tok string) bool {
	switch tok {
	case "c4", "bomb", "weaponc4", "plantedc4":
		return true
	}
	return false
}

// normalizeToken folds a weapon name into a lowercase alphanumeric token:
// underscores and hyphens become spaces, whitespace is dropped.
func normalizeToken(s string) string {
	s = strings.ReplaceAll(s, "_", " ")
	s = strings.ReplaceAll(s, "-", " ")
	return strings.ToLower(strings.Join(strings.Fields(s), ""))
}

// finalizeRoundBoundaries fills in missing round boundaries from the next
// round's start tick or the demo duration.
func finalizeRoundBoundaries(state *parseState) {
	for i := range state.rounds {
		limit := state.result.DurationTicks
		if i+1 < len(state.rounds) {
			if next := state.rounds[i+1].StartTick; next >= 1 {
				limit = next
			}
		}
		if state.rounds[i].EndTick == 0 {
			if limit < 1 {
				state.rounds[i].EndTick = state.result.DurationTicks
			} else {
				state.rounds[i].EndTick = limit - 1
			}
		}
		if state.rounds[i].OfficialEndTick == 0 {
			if limit < 1 {
				if state.rounds[i].EndTick < 1 {
					state.rounds[i].OfficialEndTick = state.result.DurationTicks
				} else {
					state.rounds[i].OfficialEndTick = state.rounds[i].EndTick
				}
			} else {
				state.rounds[i].OfficialEndTick = limit - 1
			}
		}
		if state.rounds[i].OfficialEndTick < state.rounds[i].EndTick {
			state.rounds[i].OfficialEndTick = state.rounds[i].EndTick
		}
	}
}

// normalizeCompetitiveRounds filters the collected rounds down to those with
// a freeze end and a valid span, renumbers them, and reassigns kills and
// utilities to the round whose [StartTick, OfficialEndTick] contains them.
func normalizeCompetitiveRounds(state *parseState) {
	if len(state.rounds) == 0 || (len(state.result.Kills) == 0 && len(state.result.Utilities) == 0) {
		return
	}
	newRounds := make([]Round, 0, len(state.rounds))
	for i, r := range state.rounds {
		temp := r
		if i == 0 && state.openingRoundLive && r.FreezeEndTick == 0 && r.WinnerSide != nil &&
			state.result.MatchScore != nil && len(state.rounds) == state.result.MatchScore.CT+state.result.MatchScore.T {
			// A demo that starts mid-round has no freezetime; synthesize one
			// at the round start when the round count matches the score.
			temp.FreezeEndTick = temp.StartTick
		} else if !(r.StartTick < r.FreezeEndTick) {
			continue
		}
		if !(temp.StartTick < temp.OfficialEndTick) {
			continue
		}
		if len(newRounds) == 0 {
			found := false
			for _, k := range state.result.Kills {
				if temp.StartTick <= k.Tick && k.Tick <= temp.OfficialEndTick {
					found = true
					break
				}
			}
			if !found {
				for _, u := range state.result.Utilities {
					if temp.StartTick <= u.Tick && u.Tick <= temp.OfficialEndTick {
						found = true
						break
					}
				}
			}
			if !found {
				continue
			}
		}
		temp.Number = len(newRounds) + 1
		temp.KillIDs = []string{}
		temp.UtilityIDs = []string{}
		newRounds = append(newRounds, temp)
	}
	state.rounds = newRounds
	state.roundIndexByNumber = make(map[int]int)
	for i := range state.rounds {
		state.roundIndexByNumber[state.rounds[i].Number] = i
	}
	state.currentRoundNumber = len(state.rounds) + 1

	for i := range state.result.Kills {
		k := &state.result.Kills[i]
		for j := range state.rounds {
			r := &state.rounds[j]
			if r.StartTick <= k.Tick && k.Tick <= r.OfficialEndTick {
				k.RoundNumber = r.Number
				r.KillIDs = append(r.KillIDs, k.ID)
				break
			}
		}
	}
	for i := range state.result.Utilities {
		u := &state.result.Utilities[i]
		for j := range state.rounds {
			r := &state.rounds[j]
			if r.StartTick <= u.Tick && u.Tick <= r.OfficialEndTick {
				u.RoundNumber = r.Number
				r.UtilityIDs = append(r.UtilityIDs, u.ID)
				break
			}
		}
	}
}

// playerIdentity extracts the normalized identity of a demoinfocs player:
// Steam ID (decimal), name, trimmed team name and competitive side.
func playerIdentity(part *cs.Player) (steamID, name, teamName, side *string) {
	if part == nil {
		return nil, nil, nil, nil
	}
	if id := part.SteamID64(); id != 0 {
		steamID = ptr(strconv.FormatUint(id, 10))
	}
	if nm := part.Name(); nm != "" {
		name = ptr(nm)
	}
	switch part.Team() {
	case cs.TeamSpectators:
		side = ptr("Spectator")
	case cs.TeamTerrorists:
		side = ptr("T")
	case cs.TeamCounterTerrorists:
		side = ptr("CT")
	}
	if ts := part.TeamState(); ts != nil {
		if cn := strings.TrimSpace(ts.ClanName()); cn != "" {
			teamName = ptr(cn)
		}
	}
	return steamID, name, teamName, side
}

// shouldIncludePlayer reports whether a Player makes it into the result.
func shouldIncludePlayer(pl *Player) bool {
	if pl == nil {
		return false
	}
	if pl.SteamID64 == nil || strings.TrimSpace(*pl.SteamID64) == "" {
		return false
	}
	if pl.seenInAction {
		return true
	}
	if pl.Side == nil {
		return false
	}
	return *pl.Side == "T" || *pl.Side == "CT"
}

// collectPlayers normalizes the player table: excluded players are recorded
// with a reason, included players are copied and sorted by kills, then name.
func collectPlayers(state *parseState) []Player {
	res := make([]Player, 0, len(state.players))
	for _, pl := range state.players {
		if pl == nil {
			continue
		}
		if !shouldIncludePlayer(pl) {
			recordExcludedPlayer(state, pl.Name, normalizedPlayerExclusionReason(pl))
			continue
		}
		res = append(res, *pl)
	}
	slices.SortFunc(res, func(a, b Player) int {
		if a.Kills != b.Kills {
			return a.Kills - b.Kills
		}
		return strings.Compare(a.Name, b.Name)
	})
	return res
}

// collectWeapons returns the sorted set of weapon names seen in kills.
func collectWeapons(state *parseState) []string {
	res := make([]string, 0, len(state.weaponsSeen))
	for w := range state.weaponsSeen {
		res = append(res, w)
	}
	slices.Sort(res)
	return res
}

// getParserBuildID returns a short fingerprint of the running executable: the
// first 12 bytes of its SHA-1, hex encoded. "unknown" when unreadable.
func getParserBuildID() string {
	exe, err := os.Executable()
	if err != nil {
		return "unknown"
	}
	f, err := os.Open(exe)
	if err != nil {
		return "unknown"
	}
	defer f.Close()
	h := sha1.New()
	if _, err := io.Copy(h, f); err != nil {
		return "unknown"
	}
	return hex.EncodeToString(h.Sum(nil)[:12])
}

// weaponNameValue returns the display name of a demoinfocs equipment, or nil
// when absent or blank.
func weaponNameValue(equip *cs.Equipment) *string {
	if equip == nil {
		return nil
	}
	s := strings.TrimSpace(equip.String())
	if s == "" {
		return nil
	}
	return &s
}

// buildDemoID derives the demo identifier from its path and size: the first
// 12 bytes of SHA-1("path|size"), hex encoded.
func buildDemoID(demoPath string, size int64) string {
	sum := sha1.Sum([]byte(fmt.Sprintf("%s|%d", demoPath, size)))
	return hex.EncodeToString(sum[:12])
}

// readMatchDate reads the demo's sidecar "<demo>.info" file (a serialized
// CDataGCCStrike15V2_MatchInfo) and returns its match time as RFC 3339, or
// "" when the sidecar is missing, unreadable, oversized, malformed or has an
// implausible timestamp.
func readMatchDate(demoPath string) string {
	f, err := os.Open(demoPath + ".info")
	if err != nil {
		return ""
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 0x100001))
	if err != nil || len(data) > 0x100000 {
		return ""
	}
	var mi msg.CDataGCCStrike15V2_MatchInfo
	if proto.Unmarshal(data, &mi) != nil {
		return ""
	}
	t := mi.GetMatchtime()
	if t == 0 {
		return ""
	}
	tm := time.Unix(int64(t), 0)
	y := tm.Year()
	if y < 2012 || y > 2100 {
		return ""
	}
	return tm.Format(time.RFC3339)
}

// captureMatchScore refreshes the match score from the game state's team
// entities. It only records a score once at least one team has scored.
func captureMatchScore(p *demoinfocs.Parser, state *parseState) {
	gs := p.GameState()
	if gs == nil || gs.IsWarmupPeriod() {
		return
	}
	ctTS := gs.Team(cs.TeamCounterTerrorists)
	if ctTS == nil || ctTS.Entity() == nil {
		return
	}
	tTS := gs.Team(cs.TeamTerrorists)
	if tTS == nil || tTS.Entity() == nil {
		return
	}
	if ctTS.Entity().Property("m_iScore") == nil || tTS.Entity().Property("m_iScore") == nil {
		return
	}
	ctScore := ctTS.Score()
	tScore := tTS.Score()
	ctName := strings.TrimSpace(ctTS.ClanName())
	tName := strings.TrimSpace(tTS.ClanName())
	if ctScore >= 0 && tScore >= 0 && ctScore+tScore > 0 {
		state.result.MatchScore = &MatchScore{
			CT:         ctScore,
			T:          tScore,
			CTTeamName: ctName,
			TTeamName:  tName,
		}
	}
}

// resetCompetitiveMatchState clears all per-match state when a new
// competitive match starts (MatchStartedChanged -> started). Player entries
// keep their identity, team and side but lose their match statistics.
func resetCompetitiveMatchState(state *parseState) {
	state.radarReplay = newRadarReplayCollector()
	state.result.MatchScore = nil
	state.result.Kills = []KillEvent{}
	state.result.Utilities = []UtilityEvent{}
	state.weaponsSeen = make(map[string]struct{})
	if state.originalWeapons != nil {
		state.originalWeapons.reset()
	}
	state.utilityIndexByID = make(map[string]int)
	state.utilityIDByGrenadeEntityID = make(map[string]utilityEventLink)
	state.flashUtilityIDByEntityID = make(map[int]utilityEventLink)
	state.activeInfernoUtilityByID = make(map[cs.UniqueID]string)
	state.thrownGrenadesByEntityID = make(map[int]thrownGrenadeInfo)
	state.recentThrownGrenades = []thrownGrenadeInfo{}
	state.rounds = []Round{}
	state.roundIndexByNumber = make(map[int]int)
	state.currentRoundNumber = 1
	state.currentRoundOpen = false
	state.pendingOfficialRoundNumber = 0
	state.openingRoundLive = false
	for _, pl := range state.players {
		if pl == nil {
			continue
		}
		pl.Kills = 0
		pl.Deaths = 0
		pl.Assists = 0
		pl.seenInAction = false
	}
}

// addWarning appends a de-duplicated warning to the result.
func addWarning(state *parseState, msg string) {
	if _, ok := state.warningsSeen[msg]; ok {
		return
	}
	state.warningsSeen[msg] = struct{}{}
	state.result.Warnings = append(state.result.Warnings, msg)
}

// playerRadarPosition returns the radar position of a participant's pawn.
func (state *parseState) playerRadarPosition(part *cs.Player, side *string) *KillRadarPosition {
	return radarPositionFromPawn(state.playerRadarPawn(part), side)
}

// playerRadarPawn resolves a participant's player pawn entity through the
// m_hPawn handle on its controller entity.
func (state *parseState) playerRadarPawn(part *cs.Player) *sendtables.Entity {
	if part == nil {
		return nil
	}
	ent := part.Entity()
	if ent == nil {
		return nil
	}
	val, ok := ent.PropertyValue("m_hPawn")
	if !ok || val.Any == nil {
		return nil
	}
	handle := val.Any.(uint64)
	return radarPawnByHandle(state.gameState, handle)
}

// radarPawnByHandle resolves an entity handle to a CCSPlayerPawn entity.
func radarPawnByHandle(gs *demoinfocs.GameState, handle uint64) *sendtables.Entity {
	if gs == nil {
		return nil
	}
	e := gs.EntityByHandle(handle)
	if e == nil || e.ServerClass() == nil || e.ServerClass().Name() != "CCSPlayerPawn" {
		return nil
	}
	return e
}

// radarPositionFromPawn reads the pawn's world position and eye yaw into a
// KillRadarPosition. It returns nil when the pawn is nil, any required
// property is missing, or a coordinate is NaN/Inf.
func radarPositionFromPawn(pawn *sendtables.Entity, side *string) *KillRadarPosition {
	if pawn == nil {
		return nil
	}
	for _, name := range []string{
		"CBodyComponent.m_cellX",
		"CBodyComponent.m_cellY",
		"CBodyComponent.m_cellZ",
		"CBodyComponent.m_vecX",
		"CBodyComponent.m_vecY",
		"CBodyComponent.m_vecZ",
	} {
		val, ok := pawn.PropertyValue(name)
		if !ok || val.Any == nil {
			return nil
		}
	}
	val, ok := pawn.PropertyValue("m_angEyeAngles")
	if !ok || val.Any == nil {
		return nil
	}
	pos := pawn.Position()
	var yaw float64
	switch a := val.Any.(type) {
	case [3]float32:
		yaw = float64(a[1])
	case []float32:
		// The original bounds-checks indices 0..2 of the angle vector and
		// panics (runtime bounds error) on shorter slices before reading
		// a[1]; reproduce the panic with the same failing index.
		if len(a) < 3 {
			_ = a[len(a)]
		}
		yaw = float64(a[1])
	default:
		panic(fmt.Sprintf("unexpected m_angEyeAngles type %T", val.Any))
	}
	x, y, z := pos.X, pos.Y, pos.Z
	if math.IsNaN(x) || math.IsInf(x, 0) ||
		math.IsNaN(y) || math.IsInf(y, 0) ||
		math.IsNaN(z) || math.IsInf(z, 0) ||
		math.IsNaN(yaw) || math.IsInf(yaw, 0) {
		return nil
	}
	return &KillRadarPosition{Side: side, X: x, Y: y, Z: z, Yaw: yaw}
}

package main

import (
	"errors"
	"os"
	"slices"

	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs"
	"github.com/markus-wa/demoinfocs-golang/v6/pkg/demoinfocs/cs"
)

// Milestone-1 placeholders for the secondary collectors that the parser wires
// into registerEventHandlers:
//
//   - radarReplayCollector     (radar tracks, shots, damage, kill overlays)
//   - utility events           (grenade throws, damage, flashes)
//   - originalWeaponCollector  (per-player original weapon item IDs)
//   - rewriteIndexCollector    (Source 2 identity / animation / map metadata)
//
// The JSON shapes in schema.go are final; the collection logic itself is
// filled in by later milestones. Until then the collectors keep the same
// lifecycle hooks as the original and return the same "empty but valid"
// values the original produces for demos without the corresponding metadata.

// utilityEventLink links a grenade entity to the utility event it produced.
type utilityEventLink struct {
	ID   string
	Tick int
}

// thrownGrenadeInfo tracks a grenade between its throw and its detonation.
type thrownGrenadeInfo struct {
	EntityID        int
	Tick            int
	Seconds         float64
	Type            string
	WeaponType      cs.EquipmentType
	WeaponName      *string
	ThrowerSteamID  *string
	ThrowerName     *string
	ThrowerSide     *string
	ThrowerTeamName *string
	ThrowerPosition *KillRadarPosition
	Thrower         *cs.Player
}

// ptr returns a pointer to v.
func ptr[T any](v T) *T { return &v }

// ---------------------------------------------------------------------------
// originalWeaponCollector
// ---------------------------------------------------------------------------

// originalWeaponCollector gathers the item IDs of the weapons each player
// originally spawned with, keyed by side. The real collector (later
// milestone) tracks live item entities and snapshots them when seeding.
type originalWeaponCollector struct {
	alive       map[uint32]struct{}
	items       map[string]OriginalWeaponSides
	skipped     int
	supported   bool
	seedPending bool
}

func newOriginalWeaponCollector() *originalWeaponCollector {
	return &originalWeaponCollector{
		alive:       make(map[uint32]struct{}),
		items:       make(map[string]OriginalWeaponSides),
		seedPending: true,
	}
}

// reset clears the per-match state. The alive-entity map is intentionally
// kept: entity handles outlive a match restart within one demo.
func (c *originalWeaponCollector) reset() {
	clear(c.items)
	c.skipped = 0
	c.seedPending = true
}

// result renders the collected weapons for the given normalized players.
// Status is "unavailable" until the collector has seen a supported demo
// metadata layout, "partial" when some entities were skipped, else
// "complete".
func (c *originalWeaponCollector) result(players []Player) OriginalWeapons {
	res := OriginalWeapons{
		Version:         1,
		Status:          "complete",
		SkippedEntities: c.skipped,
		Players:         make(map[string]OriginalWeaponSides),
	}
	if !c.supported {
		res.Status = "unavailable"
	} else if c.skipped > 0 {
		res.Status = "partial"
	}
	return res
}

// ---------------------------------------------------------------------------
// rewriteIndexCollector
// ---------------------------------------------------------------------------

// rewriteIndexCollector indexes Source 2 entity identity data (handles,
// classes, state transitions) plus animation assets and map preparation data
// recovered from the demo's rewrite metadata.
type rewriteIndexCollector struct {
	index             RewriteIndex
	metadataAvailable bool
}

func newRewriteIndexCollector() *rewriteIndexCollector {
	return &rewriteIndexCollector{
		index: RewriteIndex{
			Version:  1,
			Status:   "unavailable",
			Issues:   []string{},
			Entities: []RewriteEntity{},
			Animation: RewriteAnimation{
				Assets:      []RewriteAnimationAsset{},
				TaskTypes:   []string{},
				Checkpoints: []RewriteAnimationCheckpoint{},
			},
		},
	}
}

const issueIdentityUnavailable = "Source 2 identity metadata is unavailable"

// result finalizes the index with the demo fingerprint and tick count. When
// the demo carried no Source 2 identity metadata the index is returned with
// Status still "unavailable" and a single explanatory issue.
func (c *rewriteIndexCollector) result(ticks int, sha256hex string, size int64) RewriteIndex {
	c.index.Source.SHA256 = sha256hex
	c.index.Source.SizeBytes = size
	if !c.metadataAvailable || len(c.index.Entities) == 0 {
		if !slices.Contains(c.index.Issues, issueIdentityUnavailable) {
			c.index.Issues = append(c.index.Issues, issueIdentityUnavailable)
		}
		return c.index
	}
	// Completeness checks for the collected metadata. The per-entity
	// identity-schema checks belong to the full collector; until it is
	// implemented metadataAvailable stays false and this branch is not
	// reached.
	if len(c.index.Animation.Assets) == 0 {
		c.index.Issues = append(c.index.Issues, "AnimAssetData is unavailable")
	}
	if len(c.index.Animation.TaskTypes) == 0 {
		c.index.Issues = append(c.index.Issues, "AnimTaskTypes is unavailable")
	}
	if len(c.index.Issues) == 0 {
		c.index.Status = "complete"
	} else {
		c.index.Status = "partial"
	}
	slices.Sort(c.index.Issues)
	return c.index
}

// ---------------------------------------------------------------------------
// radarReplayCollector
// ---------------------------------------------------------------------------

// radarReplayCollector builds the 2D radar replay (per-player tracks, shot
// markers, damage hits and kill overlays) consumed by the render pipeline.
// Milestone 1 only wires the lifecycle hooks.
type radarReplayCollector struct {
	result   RadarReplay
	lastTick int
}

func newRadarReplayCollector() *radarReplayCollector {
	return &radarReplayCollector{
		result: RadarReplay{
			Tracks: []RadarReplayTrack{},
			Events: make(map[string]RadarReplayEvent),
		},
		lastTick: -1,
	}
}

// captureKill records a kill for the radar overlay (stub).
func (c *radarReplayCollector) captureKill(ev *KillEvent) {}

// finalizeHits resolves pending damage into kill hit markers (stub).
func (c *radarReplayCollector) finalizeHits(kills []KillEvent) {}

// ---------------------------------------------------------------------------
// Handler registration stubs
// ---------------------------------------------------------------------------

// registerRadarReplayHandlers subscribes the radar replay collector to the
// demoinfocs events it samples from (stub).
func registerRadarReplayHandlers(p *demoinfocs.Parser, state *parseState) {}

// registerUtilityEventHandlers subscribes the utility event collector to
// grenade / damage / flash events (stub).
func registerUtilityEventHandlers(p *demoinfocs.Parser, state *parseState) {}

// registerOriginalWeaponHandlers subscribes the original-weapon collector to
// entity and round events (stub).
func registerOriginalWeaponHandlers(p *demoinfocs.Parser, state *parseState) {}

// registerRewriteIndexHandlers subscribes the rewrite index collector to the
// entity / animation / map events it indexes (stub).
func registerRewriteIndexHandlers(p *demoinfocs.Parser, c *rewriteIndexCollector) {}

// readGroupTrailer reads the map preparation group data appended after the
// demo's network stream. Not implemented in this milestone: MapPreparation is
// never populated by the stub rewrite-index collector, so this is not called.
func readGroupTrailer(mp *RewriteMapPreparation, f *os.File, size int64) error {
	return errors.New("map preparation trailer is not supported in this milestone")
}

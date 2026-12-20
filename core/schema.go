package main

// JSON output schema of the core CLI (`parse --json`).

// DemoParseResult is the top-level output of `parse --json`.
type DemoParseResult struct {
	DemoID          string          `json:"demoId"`
	FilePath        string          `json:"filePath"`
	FileName        string          `json:"fileName"`
	FileSizeBytes   int64           `json:"fileSizeBytes"`
	MapName         string          `json:"mapName"`
	ParserVersion   string          `json:"parserVersion"`
	ParserBuildID   string          `json:"parserBuildId"`
	TickRate        float64         `json:"tickRate"`
	DurationTicks   int             `json:"durationTicks"`
	DurationSeconds float64         `json:"durationSeconds"`
	ParsedAt        string          `json:"parsedAt"`
	MatchDate       string          `json:"matchDate,omitempty"`
	MatchScore      *MatchScore     `json:"matchScore,omitempty"`
	Players         []Player        `json:"players"`
	Rounds          []Round         `json:"rounds"`
	Kills           []KillEvent     `json:"kills"`
	Utilities       []UtilityEvent  `json:"utilities"`
	Weapons         []string        `json:"weapons"`
	OriginalWeapons OriginalWeapons `json:"originalWeapons"`
	RewriteIndex    RewriteIndex    `json:"rewriteIndex"`
	Warnings        []string        `json:"warnings"`
	Debug           DebugInfo       `json:"debug"`
	RadarReplay     *RadarReplay    `json:"radarReplay,omitempty"`
}

type MatchScore struct {
	CT         int    `json:"ct"`
	T          int    `json:"t"`
	CTTeamName string `json:"ctTeamName,omitempty"`
	TTeamName  string `json:"tTeamName,omitempty"`
}

type Player struct {
	SteamID64    *string `json:"steamId64"`
	Name         string  `json:"name"`
	TeamName     *string `json:"teamName"`
	Side         *string `json:"side"`
	Slot         *int    `json:"slot"`
	UserID       *int    `json:"userId"`
	Kills        int     `json:"kills"`
	Deaths       int     `json:"deaths"`
	Assists      int     `json:"assists"`
	seenInAction bool    `json:"-"`
}

type Round struct {
	Number          int      `json:"number"`
	StartTick       int      `json:"startTick"`
	FreezeEndTick   int      `json:"freezeEndTick"`
	EndTick         int      `json:"endTick"`
	OfficialEndTick int      `json:"officialEndTick"`
	WinnerSide      *string  `json:"winnerSide"`
	KillIDs         []string `json:"killIds"`
	UtilityIDs      []string `json:"utilityIds"`
}

type KillEvent struct {
	ID                string             `json:"id"`
	RoundNumber       int                `json:"roundNumber"`
	Tick              int                `json:"tick"`
	Seconds           float64            `json:"seconds"`
	KillerSteamID     *string            `json:"killerSteamId"`
	KillerName        *string            `json:"killerName"`
	KillerSide        *string            `json:"killerSide"`
	KillerTeamName    *string            `json:"killerTeamName"`
	KillerPosition    *KillRadarPosition `json:"killerPosition"`
	VictimSteamID     *string            `json:"victimSteamId"`
	VictimName        *string            `json:"victimName"`
	VictimSide        *string            `json:"victimSide"`
	VictimTeamName    *string            `json:"victimTeamName"`
	VictimPosition    *KillRadarPosition `json:"victimPosition"`
	AssisterSteamID   *string            `json:"assisterSteamId"`
	AssisterName      *string            `json:"assisterName"`
	AssisterSide      *string            `json:"assisterSide"`
	AssisterTeamName  *string            `json:"assisterTeamName"`
	Weapon            *string            `json:"weapon"`
	IsHeadshot        bool               `json:"isHeadshot"`
	IsWallbang        bool               `json:"isWallbang"`
	IsTeamKill        bool               `json:"isTeamKill"`
	IsAssistedFlash   bool               `json:"isAssistedFlash"`
	IsTradeKill       bool               `json:"isTradeKill"`
	IsTradeDeath      bool               `json:"isTradeDeath"`
	IsThroughSmoke    bool               `json:"isThroughSmoke"`
	IsNoScope         bool               `json:"isNoScope"`
	IsKillerAirborne  bool               `json:"isKillerAirborne"`
	IsKillerBlinded   bool               `json:"isKillerBlinded"`
	IsVictimAirborne  bool               `json:"isVictimAirborne"`
	IsVictimBlinded   bool               `json:"isVictimBlinded"`
	PenetratedObjects int                `json:"penetratedObjects"`
}

type KillRadarPosition struct {
	Side *string `json:"side"`
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	Z    float64 `json:"z"`
	Yaw  float64 `json:"yaw"`
}

type UtilityEvent struct {
	ID              string             `json:"id"`
	RoundNumber     int                `json:"roundNumber"`
	Tick            int                `json:"tick"`
	Seconds         float64            `json:"seconds"`
	ThrowTick       int                `json:"throwTick"`
	ThrowSeconds    float64            `json:"throwSeconds"`
	Type            string             `json:"type"`
	Weapon          *string            `json:"weapon"`
	ThrowerSteamID  *string            `json:"throwerSteamId"`
	ThrowerName     *string            `json:"throwerName"`
	ThrowerSide     *string            `json:"throwerSide"`
	ThrowerTeamName *string            `json:"throwerTeamName"`
	ThrowerPosition *KillRadarPosition `json:"throwerPosition"`
	EffectPosition  *KillRadarPosition `json:"effectPosition"`
	Targets         []UtilityTarget    `json:"targets"`
}

type UtilityTarget struct {
	SteamID              *string            `json:"steamId"`
	Name                 *string            `json:"name"`
	Side                 *string            `json:"side"`
	TeamName             *string            `json:"teamName"`
	Position             *KillRadarPosition `json:"position"`
	DamageHealth         int                `json:"damageHealth"`
	DamageArmor          int                `json:"damageArmor"`
	FlashDurationSeconds float64            `json:"flashDurationSeconds"`
}

type OriginalWeapons struct {
	Version         int                            `json:"version"`
	Status          string                         `json:"status"`
	SkippedEntities int                            `json:"skippedEntities"`
	Players         map[string]OriginalWeaponSides `json:"players"`
}

type OriginalWeaponSides struct {
	T  []int `json:"T"`
	CT []int `json:"CT"`
}

type RewriteIndex struct {
	Version        int                    `json:"version"`
	Status         string                 `json:"status"`
	Issues         []string               `json:"issues"`
	Source         RewriteSource          `json:"source"`
	Entities       []RewriteEntity        `json:"entities"`
	Animation      RewriteAnimation       `json:"animation"`
	MapPreparation *RewriteMapPreparation `json:"mapPreparation,omitempty"`
}

type RewriteSource struct {
	SHA256             string `json:"sha256"`
	SizeBytes          int64  `json:"sizeBytes"`
	PatchVersion       int32  `json:"patchVersion"`
	FullPacketsVersion int32  `json:"fullPacketsVersion"`
	DemoVersionName    string `json:"demoVersionName"`
	DemoVersionGUID    string `json:"demoVersionGuid"`
	BuildNumber        int32  `json:"buildNumber"`
}

type RewriteEntity struct {
	Handle        uint32               `json:"handle"`
	Index         int                  `json:"index"`
	Serial        int                  `json:"serial"`
	Class         string               `json:"class"`
	CreatedTick   int                  `json:"createdTick"`
	DestroyedTick *int                 `json:"destroyedTick,omitempty"`
	States        []RewriteEntityState `json:"states"`
}

type RewriteEntityState struct {
	Tick                 int     `json:"tick"`
	Team                 *uint32 `json:"team,omitempty"`
	OriginalTeam         *uint32 `json:"originalTeam,omitempty"`
	OriginalOwnerSteamID *string `json:"originalOwnerSteamId,omitempty"`
	AccountID            *uint32 `json:"accountId,omitempty"`
	ItemID               *string `json:"itemId,omitempty"`
	DefinitionIndex      *uint32 `json:"definitionIndex,omitempty"`
	SteamID              *string `json:"steamId,omitempty"`
	PawnHandle           *uint32 `json:"pawnHandle,omitempty"`
	PlayerPawnHandle     *uint32 `json:"playerPawnHandle,omitempty"`
	ControllerHandle     *uint32 `json:"controllerHandle,omitempty"`
	DefaultController    *uint32 `json:"defaultControllerHandle,omitempty"`
	OriginalController   *uint32 `json:"originalControllerHandle,omitempty"`
	OwnerHandle          *uint32 `json:"ownerHandle,omitempty"`
}

type RewriteAnimation struct {
	Assets      []RewriteAnimationAsset      `json:"assets"`
	TaskTypes   []string                     `json:"taskTypes"`
	Checkpoints []RewriteAnimationCheckpoint `json:"checkpoints"`
}

type RewriteAnimationAsset struct {
	Key  string `json:"key"`
	Data []byte `json:"data"`
}

type RewriteAnimationCheckpoint struct {
	Tick       int    `json:"tick"`
	Kind       string `json:"kind"`
	EntryCount int    `json:"entryCount"`
}

type RewriteMapPreparation struct {
	Version     int                      `json:"version"`
	Header      []byte                   `json:"header"`
	Server      []byte                   `json:"server"`
	Groups      map[uint32][]byte        `json:"groups"`
	Classes     map[string]int           `json:"classes"`
	Landmarks   map[string][][3]float64  `json:"landmarks"`
	Baselines   []RewriteAnimationAsset  `json:"baselines"`
	EntityNames *[]RewriteAnimationAsset `json:"entityNames,omitempty"`
}

type DebugInfo struct {
	ParticipantsAllCount     int              `json:"participantsAllCount"`
	ParticipantsPlayingCount int              `json:"participantsPlayingCount"`
	ActionPlayersCount       int              `json:"actionPlayersCount"`
	NormalizedPlayersCount   int              `json:"normalizedPlayersCount"`
	ExcludedPlayers          []ExcludedPlayer `json:"excludedPlayers"`
}

type ExcludedPlayer struct {
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

type RadarReplay struct {
	Tracks []RadarReplayTrack          `json:"tracks"`
	Events map[string]RadarReplayEvent `json:"events"`
}

type RadarReplayTrack struct {
	Name    string           `json:"name,omitempty"`
	Side    *string          `json:"side,omitempty"`
	Samples []RadarSample    `json:"samples"`
	Shots   []RadarSample    `json:"shots"`
	Hits    []RadarReplayHit `json:"hits,omitempty"`
}

// RadarSample is one radar-replay sample: [tick, x, y, z, yaw].
type RadarSample [5]float64

type RadarReplayHit struct {
	Tick     int        `json:"tick"`
	Target   int        `json:"target"`
	Position [3]float64 `json:"position"`
}

type RadarReplayEvent struct {
	Others    []RadarReplayActor `json:"others,omitempty"`
	StartTick int                `json:"startTick"`
	Killer    int                `json:"killer"`
	Victim    int                `json:"victim"`
}

type RadarReplayActor struct {
	Track int `json:"track"`
	Until int `json:"until"`
}

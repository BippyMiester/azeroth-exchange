'use strict';

// THE MARKET MODEL LAW (owner order, 2026-12-20): the market identity has EXACTLY THREE
// coordinates: region, ruleset, faction. The faction IS the auction house. There is no
// separate auction-house level below faction and no fourth source coordinate.
//
// The numeric house id that the Blizzard API exposes is an implementation detail used only
// for request routing and stored row keying. Everything user-facing speaks the three
// coordinates through this mapping layer; stored rows keep their ids (Phase 1 keying is
// left intact: no data migration, mapping happens at read time).

// The (ruleset, faction) to house id mapping, documented ONCE here. Grounding:
// - Erorus's decode (2026-11-26, Blizzard forum thread 60822), carried in the research
//   report; and the 2026-12-20 live probe: rulesets 1, 2, 3, and 15 each listed the same
//   15 house ids (110 to 125 minus 122), and houses 112, 115, and 118 returned zero
//   entries (they are the Hardcore houses, outside the user-facing ruleset index).
// - Residual uncertainty, flagged honestly: the Hardcore houses' ruleset id (4) does not
//   appear in the user-facing ruleset index; the Hardcore label below is the decode's
//   reading, not something the index itself can confirm. The PvP/Normal/RP/RP-PvP labels
//   are confirmed by the ruleset index and id order.
//   110 Alliance PvP         116 Blackwater PvP         123 Alliance RP PvP
//   111 Alliance Normal      117 Blackwater Normal      124 Horde RP PvP
//   112 Alliance Hardcore    118 Blackwater Hardcore    125 Blackwater RP PvP
//   113 Horde PvP            119 Alliance RP
//   114 Horde Normal         120 Horde RP
//                              121 Blackwater RP
const HOUSE_SOURCES = {
  110: { faction: 'Alliance', ruleset: 'PvP' },
  111: { faction: 'Alliance', ruleset: 'Normal' },
  112: { faction: 'Alliance', ruleset: 'Hardcore' },
  113: { faction: 'Horde', ruleset: 'PvP' },
  114: { faction: 'Horde', ruleset: 'Normal' },
  115: { faction: 'Horde', ruleset: 'Hardcore' },
  116: { faction: 'Blackwater', ruleset: 'PvP' },
  117: { faction: 'Blackwater', ruleset: 'Normal' },
  118: { faction: 'Blackwater', ruleset: 'Hardcore' },
  119: { faction: 'Alliance', ruleset: 'Roleplay' },
  120: { faction: 'Horde', ruleset: 'Roleplay' },
  121: { faction: 'Blackwater', ruleset: 'Roleplay' },
  123: { faction: 'Alliance', ruleset: 'Roleplay PvP' },
  124: { faction: 'Horde', ruleset: 'Roleplay PvP' },
  125: { faction: 'Blackwater', ruleset: 'Roleplay PvP' }
};

// The user-facing label for a stored house id: "Faction : Ruleset". Unknown house ids
// (a future Blizzard-side addition before this map learns them) read as an honest
// "Unmapped source" marker; they never surface a raw id on a user-facing surface.
function sourceLabelForHouse(houseId) {
  const source = HOUSE_SOURCES[Number(houseId)];
  if (!source) return 'Unmapped source';
  return `${source.faction} : ${source.ruleset}`;
}

function sourceForHouse(houseId) {
  const source = HOUSE_SOURCES[Number(houseId)];
  if (!source) return null;
  return { faction: source.faction, ruleset: source.ruleset };
}

module.exports = { HOUSE_SOURCES, sourceLabelForHouse, sourceForHouse };

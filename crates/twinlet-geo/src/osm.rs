// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The source-independent shape every reader produces: candidate features with OSM-style tags and
//! resolved coordinates. Overpass JSON, `.osm` XML, `.osm.pbf` and GeoJSON extracts all end up here,
//! so the layer rules in [`crate::layers`] are written once.

use std::collections::{BTreeMap, HashMap};

/// `[lon, lat]` in WGS84 degrees (GeoJSON order).
pub type LonLat = [f64; 2];

/// OSM tags (key to value).
pub type Tags = BTreeMap<String, String>;

/// Geometry of a candidate before classification.
#[derive(Debug, Clone, PartialEq)]
pub enum Geom {
    /// An OSM way: a polyline that may be closed (first point equals last). Whether it is drawn as a
    /// line or an area depends on its tags.
    Way(Vec<LonLat>),
    /// Polygons with holes: `polygons[i][0]` is an outer ring, the rest are its holes. Every ring is
    /// closed. Comes from multipolygon relations and GeoJSON polygons.
    Area(Vec<Vec<Vec<LonLat>>>),
    /// Several polylines (GeoJSON MultiLineString).
    Lines(Vec<Vec<LonLat>>),
}

/// One OSM object (or GeoJSON feature) that may become a layer feature.
#[derive(Debug, Clone, PartialEq)]
pub struct Candidate {
    /// `w123`, `r456`, or a GeoJSON feature id.
    pub id: String,
    pub tags: Tags,
    pub geom: Geom,
}

/// Everything a reader found.
#[derive(Debug, Default, Clone)]
pub struct OsmData {
    pub candidates: Vec<Candidate>,
    /// Data timestamp reported by the source (Overpass `osm3s.timestamp_osm_base`), if any.
    pub timestamp: Option<String>,
}

/// A relation member that is a way, with its coordinates resolved.
#[derive(Debug, Clone)]
pub struct WayMember {
    pub role: String,
    pub coords: Vec<LonLat>,
}

/// Whether a relation is worth assembling (a multipolygon whose tags could land in a layer).
pub fn relation_is_area(tags: &Tags) -> bool {
    let kind = tags.get("type").map(String::as_str);
    matches!(kind, Some("multipolygon") | Some("building"))
}

/// Turn the way members of a multipolygon relation into polygons with holes: join member ways end
/// to end into closed rings, then give every inner ring to the outer ring that contains it. Rings
/// that cannot be closed (members missing from an extract) are dropped rather than guessed.
pub fn assemble_multipolygon(members: &[WayMember]) -> Vec<Vec<Vec<LonLat>>> {
    let outers: Vec<Vec<LonLat>> = members
        .iter()
        .filter(|m| m.role != "inner")
        .map(|m| m.coords.clone())
        .collect();
    let inners: Vec<Vec<LonLat>> = members
        .iter()
        .filter(|m| m.role == "inner")
        .map(|m| m.coords.clone())
        .collect();
    let outer_rings = join_rings(outers);
    let inner_rings = join_rings(inners);
    let mut polygons: Vec<Vec<Vec<LonLat>>> = outer_rings.into_iter().map(|r| vec![r]).collect();
    for inner in inner_rings {
        let probe = inner[0];
        if let Some(p) = polygons.iter_mut().find(|p| point_in_ring(probe, &p[0])) {
            p.push(inner);
        }
    }
    polygons
}

/// Join open polylines into closed rings by matching end points (either direction).
pub fn join_rings(parts: Vec<Vec<LonLat>>) -> Vec<Vec<LonLat>> {
    let mut rings = Vec::new();
    let mut open: Vec<Vec<LonLat>> = Vec::new();
    for p in parts.into_iter().filter(|p| p.len() >= 2) {
        if p.first() == p.last() {
            if p.len() >= 4 {
                rings.push(p);
            }
        } else {
            open.push(p);
        }
    }
    while let Some(mut cur) = open.pop() {
        loop {
            if cur.first() == cur.last() {
                break;
            }
            let end = *cur.last().expect("non-empty");
            let start = cur[0];
            let next = open
                .iter()
                .position(|o| o[0] == end || *o.last().expect("non-empty") == end);
            if let Some(i) = next {
                let mut o = open.swap_remove(i);
                if o[0] != end {
                    o.reverse();
                }
                cur.extend(o.into_iter().skip(1));
                continue;
            }
            let prev = open
                .iter()
                .position(|o| o[0] == start || *o.last().expect("non-empty") == start);
            if let Some(i) = prev {
                let mut o = open.swap_remove(i);
                if *o.last().expect("non-empty") != start {
                    o.reverse();
                }
                o.extend(cur.into_iter().skip(1));
                cur = o;
                continue;
            }
            break;
        }
        if cur.first() == cur.last() && cur.len() >= 4 {
            rings.push(cur);
        }
    }
    rings
}

/// Even-odd point-in-polygon test on one ring.
pub fn point_in_ring(p: LonLat, ring: &[LonLat]) -> bool {
    let mut inside = false;
    let n = ring.len();
    if n < 3 {
        return false;
    }
    let mut j = n - 1;
    for i in 0..n {
        let (xi, yi) = (ring[i][0], ring[i][1]);
        let (xj, yj) = (ring[j][0], ring[j][1]);
        if (yi > p[1]) != (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// Builds candidates from raw nodes, ways and relations, for readers that see references rather than
/// inline geometry (`.osm` XML, `.osm.pbf`, Overpass JSON without `geom`).
#[derive(Default)]
pub struct RefResolver {
    pub nodes: HashMap<i64, LonLat>,
    /// Ways by id: tags and node references (or inline coordinates when the source had them).
    pub ways: Vec<RawWay>,
    pub relations: Vec<RawRelation>,
}

/// A way as read, before node references are resolved.
#[derive(Debug, Clone, Default)]
pub struct RawWay {
    pub id: i64,
    pub tags: Tags,
    pub refs: Vec<i64>,
    /// Inline coordinates (Overpass `geom`), used instead of `refs` when present.
    pub coords: Option<Vec<LonLat>>,
}

/// A relation member as read.
#[derive(Debug, Clone)]
pub struct RawMember {
    pub kind: MemberKind,
    pub id: i64,
    pub role: String,
    /// Inline way geometry (Overpass `geom`).
    pub coords: Option<Vec<LonLat>>,
}

/// Member type.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemberKind {
    Node,
    Way,
    Relation,
}

/// A relation as read.
#[derive(Debug, Clone, Default)]
pub struct RawRelation {
    pub id: i64,
    pub tags: Tags,
    pub members: Vec<RawMember>,
}

impl RefResolver {
    /// Resolve references and produce candidates. Ways with missing nodes keep the nodes that exist
    /// (an extract cut at its edge); ways left with fewer than two points are dropped.
    pub fn finish(self) -> Vec<Candidate> {
        let mut way_coords: HashMap<i64, Vec<LonLat>> = HashMap::new();
        let mut out = Vec::new();
        for w in &self.ways {
            let coords = match &w.coords {
                Some(c) => c.clone(),
                None => w.refs.iter().filter_map(|r| self.nodes.get(r).copied()).collect(),
            };
            if coords.len() < 2 {
                continue;
            }
            way_coords.insert(w.id, coords.clone());
            if !w.tags.is_empty() {
                out.push(Candidate {
                    id: format!("w{}", w.id),
                    tags: w.tags.clone(),
                    geom: Geom::Way(coords),
                });
            }
        }
        for r in &self.relations {
            if !relation_is_area(&r.tags) {
                continue;
            }
            let members: Vec<WayMember> = r
                .members
                .iter()
                .filter(|m| m.kind == MemberKind::Way)
                .filter_map(|m| {
                    let coords = m.coords.clone().or_else(|| way_coords.get(&m.id).cloned())?;
                    Some(WayMember {
                        role: m.role.clone(),
                        coords,
                    })
                })
                .collect();
            let polygons = assemble_multipolygon(&members);
            if polygons.is_empty() {
                continue;
            }
            out.push(Candidate {
                id: format!("r{}", r.id),
                tags: r.tags.clone(),
                geom: Geom::Area(polygons),
            });
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_two_halves_into_one_ring() {
        let a = vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0]];
        let b = vec![[0.0, 0.0], [0.0, 1.0], [1.0, 1.0]];
        let rings = join_rings(vec![a, b]);
        assert_eq!(rings.len(), 1);
        assert_eq!(rings[0].first(), rings[0].last());
        assert_eq!(rings[0].len(), 5);
    }

    #[test]
    fn unclosable_parts_are_dropped() {
        let rings = join_rings(vec![vec![[0.0, 0.0], [1.0, 0.0]], vec![[5.0, 5.0], [6.0, 6.0]]]);
        assert!(rings.is_empty());
    }

    #[test]
    fn inner_ring_goes_to_its_outer() {
        let outer = WayMember {
            role: "outer".into(),
            coords: vec![[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0], [0.0, 0.0]],
        };
        let inner = WayMember {
            role: "inner".into(),
            coords: vec![[2.0, 2.0], [3.0, 2.0], [3.0, 3.0], [2.0, 2.0]],
        };
        let p = assemble_multipolygon(&[outer, inner]);
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].len(), 2);
    }
}

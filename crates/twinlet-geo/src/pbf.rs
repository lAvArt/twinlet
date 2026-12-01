// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! `.osm.pbf` reader. Two passes over the file so memory follows what the layers need, not the size
//! of the extract: the first keeps relevant ways and relations (and the ids of the nodes they use),
//! the second keeps only those nodes' coordinates.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use osmpbf::{Element, ElementReader, RelMemberType};
use twinlet_proto::ApiError;

use crate::layers::classify;
use crate::osm::{MemberKind, OsmData, RawMember, RawRelation, RawWay, RefResolver, Tags, relation_is_area};
use crate::readers::unreadable;

fn tags_of<'a>(it: impl Iterator<Item = (&'a str, &'a str)>) -> Tags {
    it.map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

/// Read a `.osm.pbf` extract.
pub fn read_pbf(path: &Path) -> Result<OsmData, ApiError> {
    // Pass 1: relations first need to know which (possibly untagged) ways they use, but PBF stores
    // ways before relations, so pass 1 keeps every way's refs only if relevant by tags, and records
    // relation member ids; pass 1b fetches the member ways that were not kept.
    let mut ways: Vec<RawWay> = Vec::new();
    let mut relations: Vec<RawRelation> = Vec::new();
    let reader = ElementReader::from_path(path).map_err(|e| unreadable(path, e.to_string()))?;
    reader
        .for_each(|el| match el {
            Element::Way(w) => {
                let tags = tags_of(w.tags());
                if classify(&tags).is_some() {
                    ways.push(RawWay {
                        id: w.id(),
                        tags,
                        refs: w.refs().collect(),
                        coords: None,
                    });
                }
            }
            Element::Relation(r) => {
                let tags = tags_of(r.tags());
                if relation_is_area(&tags) && classify(&tags).is_some() {
                    let members = r
                        .members()
                        .map(|m| RawMember {
                            kind: match m.member_type {
                                RelMemberType::Node => MemberKind::Node,
                                RelMemberType::Way => MemberKind::Way,
                                RelMemberType::Relation => MemberKind::Relation,
                            },
                            id: m.member_id,
                            role: m.role().unwrap_or("").to_string(),
                            coords: None,
                        })
                        .collect();
                    relations.push(RawRelation {
                        id: r.id(),
                        tags,
                        members,
                    });
                }
            }
            _ => {}
        })
        .map_err(|e| unreadable(path, format!("not a readable .osm.pbf file: {e}")))?;

    let kept: HashSet<i64> = ways.iter().map(|w| w.id).collect();
    let missing: HashSet<i64> = relations
        .iter()
        .flat_map(|r| r.members.iter())
        .filter(|m| m.kind == MemberKind::Way && !kept.contains(&m.id))
        .map(|m| m.id)
        .collect();
    if !missing.is_empty() {
        let reader = ElementReader::from_path(path).map_err(|e| unreadable(path, e.to_string()))?;
        reader
            .for_each(|el| {
                if let Element::Way(w) = el
                    && missing.contains(&w.id())
                {
                    // Untagged member ways: tags are left empty so they are not drawn on their own.
                    ways.push(RawWay {
                        id: w.id(),
                        tags: Tags::new(),
                        refs: w.refs().collect(),
                        coords: None,
                    });
                }
            })
            .map_err(|e| unreadable(path, e.to_string()))?;
    }

    // Pass 2: coordinates of the nodes those ways use.
    let needed: HashSet<i64> = ways.iter().flat_map(|w| w.refs.iter().copied()).collect();
    let mut nodes: HashMap<i64, [f64; 2]> = HashMap::with_capacity(needed.len());
    let reader = ElementReader::from_path(path).map_err(|e| unreadable(path, e.to_string()))?;
    reader
        .for_each(|el| match el {
            Element::Node(n) => {
                if needed.contains(&n.id()) {
                    nodes.insert(n.id(), [n.lon(), n.lat()]);
                }
            }
            Element::DenseNode(n) if needed.contains(&n.id()) => {
                nodes.insert(n.id(), [n.lon(), n.lat()]);
            }
            _ => {}
        })
        .map_err(|e| unreadable(path, e.to_string()))?;

    let r = RefResolver { nodes, ways, relations };
    Ok(OsmData {
        candidates: r.finish(),
        timestamp: None,
    })
}

// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Readers for every supported source: Overpass JSON (with or without inline geometry), `.osm` XML,
//! `.osm.pbf` and GeoJSON. Each returns [`OsmData`]. The readers never modify their input.

use std::io::BufRead;
use std::path::Path;

use quick_xml::events::{BytesStart, Event};
use serde_json::Value;
use twinlet_proto::{ApiError, ErrorCode};

use crate::osm::{Candidate, Geom, LonLat, MemberKind, OsmData, RawMember, RawRelation, RawWay, RefResolver, Tags};

/// `FILE_UNREADABLE` for `path` with a plain detail.
pub fn unreadable(path: &Path, detail: impl Into<String>) -> ApiError {
    ApiError::new(ErrorCode::FileUnreadable)
        .with("path", path.display().to_string())
        .with("detail", detail.into())
}

/// The kinds of input a file can be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    OverpassJson,
    OsmXml,
    Pbf,
    GeoJson,
}

/// Decide the format from the file name, then from the first bytes.
pub fn sniff(path: &Path) -> Result<Format, ApiError> {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if name.ends_with(".osm.pbf") || name.ends_with(".pbf") {
        return Ok(Format::Pbf);
    }
    if name.ends_with(".osm") || name.ends_with(".xml") {
        return Ok(Format::OsmXml);
    }
    let mut head = [0u8; 4096];
    let n = {
        use std::io::Read;
        let mut f = std::fs::File::open(path).map_err(|e| unreadable(path, e.to_string()))?;
        f.read(&mut head).map_err(|e| unreadable(path, e.to_string()))?
    };
    let text = String::from_utf8_lossy(&head[..n]);
    let t = text.trim_start();
    if t.starts_with('<') {
        return Ok(Format::OsmXml);
    }
    if t.starts_with('{') {
        if (t.contains("\"elements\"") || t.contains("\"osm3s\"")) && !t.contains("\"FeatureCollection\"") {
            return Ok(Format::OverpassJson);
        }
        return Ok(Format::GeoJson);
    }
    if name.ends_with(".geojson") {
        return Ok(Format::GeoJson);
    }
    Err(unreadable(path, "not an .osm.pbf, .osm, Overpass JSON or GeoJSON file"))
}

/// Read any supported file.
pub fn read_file(path: &Path) -> Result<OsmData, ApiError> {
    match sniff(path)? {
        Format::Pbf => crate::pbf::read_pbf(path),
        Format::OsmXml => {
            let f = std::fs::File::open(path).map_err(|e| unreadable(path, e.to_string()))?;
            read_osm_xml(std::io::BufReader::new(f)).map_err(|e| unreadable(path, e))
        }
        Format::OverpassJson => {
            let bytes = std::fs::read(path).map_err(|e| unreadable(path, e.to_string()))?;
            read_overpass_json(&bytes).map_err(|e| unreadable(path, e))
        }
        Format::GeoJson => {
            let bytes = std::fs::read(path).map_err(|e| unreadable(path, e.to_string()))?;
            read_geojson(&bytes).map_err(|e| unreadable(path, e))
        }
    }
}

fn tags_of(v: &Value) -> Tags {
    v.as_object()
        .map(|o| {
            o.iter()
                .filter_map(|(k, v)| match v {
                    Value::String(s) => Some((k.clone(), s.clone())),
                    Value::Number(n) => Some((k.clone(), n.to_string())),
                    Value::Bool(b) => Some((k.clone(), if *b { "yes" } else { "no" }.to_string())),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

fn geom_points(v: &Value) -> Option<Vec<LonLat>> {
    let a = v.as_array()?;
    Some(
        a.iter()
            .filter_map(|p| Some([p.get("lon")?.as_f64()?, p.get("lat")?.as_f64()?]))
            .collect(),
    )
}

/// Overpass API JSON (`[out:json]`), with `out geom` inline geometry or plain `out body` plus nodes.
pub fn read_overpass_json(bytes: &[u8]) -> Result<OsmData, String> {
    let v: Value = serde_json::from_slice(bytes).map_err(|e| format!("not valid JSON: {e}"))?;
    let elements = v
        .get("elements")
        .and_then(Value::as_array)
        .ok_or("no \"elements\" array (is this an Overpass API answer?)")?;
    let mut r = RefResolver::default();
    for e in elements {
        let id = e.get("id").and_then(Value::as_i64).unwrap_or(0);
        let tags = e.get("tags").map(tags_of).unwrap_or_default();
        match e.get("type").and_then(Value::as_str) {
            Some("node") => {
                if let (Some(lat), Some(lon)) = (e["lat"].as_f64(), e["lon"].as_f64()) {
                    r.nodes.insert(id, [lon, lat]);
                }
            }
            Some("way") => {
                let refs = e
                    .get("nodes")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_i64).collect())
                    .unwrap_or_default();
                r.ways.push(RawWay {
                    id,
                    tags,
                    refs,
                    coords: e.get("geometry").and_then(geom_points),
                });
            }
            Some("relation") => {
                let members = e
                    .get("members")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .map(|m| RawMember {
                                kind: match m.get("type").and_then(Value::as_str) {
                                    Some("node") => MemberKind::Node,
                                    Some("relation") => MemberKind::Relation,
                                    _ => MemberKind::Way,
                                },
                                id: m.get("ref").and_then(Value::as_i64).unwrap_or(0),
                                role: m.get("role").and_then(Value::as_str).unwrap_or("").to_string(),
                                coords: m.get("geometry").and_then(geom_points),
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                r.relations.push(RawRelation { id, tags, members });
            }
            _ => {}
        }
    }
    let timestamp = v
        .pointer("/osm3s/timestamp_osm_base")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(OsmData {
        candidates: r.finish(),
        timestamp,
    })
}

fn attr(e: &BytesStart, name: &str) -> Option<String> {
    e.attributes()
        .flatten()
        .find(|a| {
            let k: &str = a.key.as_ref();
            k == name
        })
        .and_then(|a| {
            a.normalized_value(quick_xml::XmlVersion::Implicit1_0)
                .ok()
                .map(|c| c.into_owned())
        })
}

enum XmlCtx {
    None,
    Way(RawWay),
    Relation(RawRelation),
}

/// OSM XML (`.osm`, also Overpass `[out:xml]` with `<nd lat lon>` geometry).
pub fn read_osm_xml(input: impl BufRead) -> Result<OsmData, String> {
    let mut reader = quick_xml::Reader::from_reader(input);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut r = RefResolver::default();
    let mut ctx = XmlCtx::None;
    let mut timestamp = None;
    let mut saw_osm = false;
    // Coordinates inside a relation member (`<member><nd lat lon/></member>` in Overpass XML).
    let mut member_coords: Option<Vec<LonLat>> = None;
    loop {
        let ev = reader
            .read_event_into(&mut buf)
            .map_err(|e| format!("XML error at byte {}: {e}", reader.buffer_position()))?;
        let (start, empty) = match &ev {
            Event::Start(e) => (Some(e.clone()), false),
            Event::Empty(e) => (Some(e.clone()), true),
            Event::End(e) => {
                match e.name().as_ref() as &str {
                    "way" => {
                        if let XmlCtx::Way(w) = std::mem::replace(&mut ctx, XmlCtx::None) {
                            r.ways.push(w);
                        }
                    }
                    "relation" => {
                        if let XmlCtx::Relation(rel) = std::mem::replace(&mut ctx, XmlCtx::None) {
                            r.relations.push(rel);
                        }
                    }
                    "member" => {
                        if let (XmlCtx::Relation(rel), Some(c)) = (&mut ctx, member_coords.take())
                            && let Some(m) = rel.members.last_mut()
                        {
                            m.coords = Some(c);
                        }
                    }
                    _ => {}
                }
                (None, false)
            }
            Event::Eof => break,
            _ => (None, false),
        };
        let Some(e) = start else {
            buf.clear();
            continue;
        };
        match e.name().as_ref() as &str {
            "osm" => saw_osm = true,
            "meta" => timestamp = attr(&e, "osm_base").or(timestamp),
            "node" => {
                let id = attr(&e, "id").and_then(|s| s.parse().ok()).unwrap_or(0);
                if let (Some(lat), Some(lon)) = (
                    attr(&e, "lat").and_then(|s| s.parse::<f64>().ok()),
                    attr(&e, "lon").and_then(|s| s.parse::<f64>().ok()),
                ) {
                    r.nodes.insert(id, [lon, lat]);
                }
            }
            "way" => {
                let w = RawWay {
                    id: attr(&e, "id").and_then(|s| s.parse().ok()).unwrap_or(0),
                    ..Default::default()
                };
                if empty {
                    r.ways.push(w);
                } else {
                    ctx = XmlCtx::Way(w);
                }
            }
            "relation" => {
                let rel = RawRelation {
                    id: attr(&e, "id").and_then(|s| s.parse().ok()).unwrap_or(0),
                    ..Default::default()
                };
                if empty {
                    r.relations.push(rel);
                } else {
                    ctx = XmlCtx::Relation(rel);
                }
            }
            "nd" => {
                let lat = attr(&e, "lat").and_then(|s| s.parse::<f64>().ok());
                let lon = attr(&e, "lon").and_then(|s| s.parse::<f64>().ok());
                match &mut ctx {
                    XmlCtx::Way(w) => {
                        if let Some(id) = attr(&e, "ref").and_then(|s| s.parse().ok()) {
                            w.refs.push(id);
                            if let (Some(lat), Some(lon)) = (lat, lon) {
                                r.nodes.insert(id, [lon, lat]);
                            }
                        } else if let (Some(lat), Some(lon)) = (lat, lon) {
                            w.coords.get_or_insert_with(Vec::new).push([lon, lat]);
                        }
                    }
                    XmlCtx::Relation(_) => {
                        if let (Some(lat), Some(lon)) = (lat, lon) {
                            member_coords.get_or_insert_with(Vec::new).push([lon, lat]);
                        }
                    }
                    XmlCtx::None => {}
                }
            }
            "tag" => {
                if let (Some(k), Some(v)) = (attr(&e, "k"), attr(&e, "v")) {
                    match &mut ctx {
                        XmlCtx::Way(w) => {
                            w.tags.insert(k, v);
                        }
                        XmlCtx::Relation(rel) => {
                            rel.tags.insert(k, v);
                        }
                        XmlCtx::None => {}
                    }
                }
            }
            "member" => {
                if let XmlCtx::Relation(rel) = &mut ctx {
                    member_coords = None;
                    rel.members.push(RawMember {
                        kind: match attr(&e, "type").as_deref() {
                            Some("node") => MemberKind::Node,
                            Some("relation") => MemberKind::Relation,
                            _ => MemberKind::Way,
                        },
                        id: attr(&e, "ref").and_then(|s| s.parse().ok()).unwrap_or(0),
                        role: attr(&e, "role").unwrap_or_default(),
                        coords: None,
                    });
                }
            }
            _ => {}
        }
        buf.clear();
    }
    if !saw_osm {
        return Err("no <osm> element (is this an OpenStreetMap XML file?)".into());
    }
    // A relation's ways may have no tags of their own; RefResolver keeps them for assembly.
    Ok(OsmData {
        candidates: r.finish(),
        timestamp,
    })
}

fn gj_ring(v: &Value) -> Option<Vec<LonLat>> {
    let a = v.as_array()?;
    let pts: Vec<LonLat> = a
        .iter()
        .filter_map(|p| Some([p.get(0)?.as_f64()?, p.get(1)?.as_f64()?]))
        .collect();
    Some(pts)
}

fn gj_polygon(v: &Value) -> Option<Vec<Vec<LonLat>>> {
    let rings: Vec<Vec<LonLat>> = v.as_array()?.iter().filter_map(gj_ring).collect();
    if rings.is_empty() { None } else { Some(rings) }
}

/// A GeoJSON FeatureCollection whose feature properties are OSM tags (as written by `osmtogeojson`,
/// QGIS or `ogr2ogr` from OSM data). Properties nested under `tags` are read too.
pub fn read_geojson(bytes: &[u8]) -> Result<OsmData, String> {
    let v: Value = serde_json::from_slice(bytes).map_err(|e| format!("not valid JSON: {e}"))?;
    let features = match v.get("type").and_then(Value::as_str) {
        Some("FeatureCollection") => v["features"].as_array().cloned().unwrap_or_default(),
        Some("Feature") => vec![v.clone()],
        _ => return Err("not a GeoJSON FeatureCollection".into()),
    };
    let mut out = Vec::new();
    for (i, f) in features.iter().enumerate() {
        let props = &f["properties"];
        let mut tags = tags_of(props);
        if let Some(t) = props.get("tags") {
            tags.extend(tags_of(t));
        }
        let id = f
            .get("id")
            .and_then(|x| {
                x.as_str()
                    .map(str::to_string)
                    .or_else(|| x.as_i64().map(|n| n.to_string()))
            })
            .or_else(|| props.get("@id").and_then(Value::as_str).map(str::to_string))
            .or_else(|| props.get("id").and_then(Value::as_str).map(str::to_string))
            .map(|s| s.replace("way/", "w").replace("relation/", "r"))
            .unwrap_or_else(|| format!("f{i}"));
        let g = &f["geometry"];
        let coords = &g["coordinates"];
        let geom = match g.get("type").and_then(Value::as_str) {
            Some("LineString") => gj_ring(coords).map(Geom::Way),
            Some("MultiLineString") => Some(Geom::Lines(
                coords
                    .as_array()
                    .map(|a| a.iter().filter_map(gj_ring).collect())
                    .unwrap_or_default(),
            )),
            Some("Polygon") => gj_polygon(coords).map(|p| Geom::Area(vec![p])),
            Some("MultiPolygon") => Some(Geom::Area(
                coords
                    .as_array()
                    .map(|a| a.iter().filter_map(gj_polygon).collect())
                    .unwrap_or_default(),
            )),
            _ => None,
        };
        if let Some(geom) = geom {
            out.push(Candidate { id, tags, geom });
        }
    }
    Ok(OsmData {
        candidates: out,
        timestamp: None,
    })
}

// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Candidates → the four layer FeatureCollections of `contracts/viewer/layers.schema.json`
//! (`buildings`, `roads`, `water`, `green`), with the contract's class mapping and building-height
//! rule. Features are kept or dropped whole by their bounding box (no geometry cutting) and
//! coordinates are rounded to 7 decimals.

use serde_json::{Map, Value, json};

use crate::osm::{Candidate, Geom, LonLat, Tags, point_in_ring};

/// Metres per building level in the height rule.
pub const LEVEL_M: f64 = 3.2;

/// `[west, south, east, north]`.
pub type Bounds = [f64; 4];

/// The four layers, ready to be written.
#[derive(Debug, Default, Clone)]
pub struct Layers {
    pub buildings: Vec<Value>,
    pub roads: Vec<Value>,
    pub water: Vec<Value>,
    pub green: Vec<Value>,
}

impl Layers {
    /// `(name, features)` for every layer, in contract order.
    pub fn iter(&self) -> [(&'static str, &Vec<Value>); 4] {
        [
            ("buildings", &self.buildings),
            ("roads", &self.roads),
            ("water", &self.water),
            ("green", &self.green),
        ]
    }

    /// One layer as a GeoJSON FeatureCollection.
    pub fn collection(features: &[Value]) -> Value {
        json!({"type": "FeatureCollection", "features": features})
    }

    /// Bounds of every feature, or `None` when there are none.
    pub fn bounds(&self) -> Option<Bounds> {
        let mut b: Option<Bounds> = None;
        for (_, feats) in self.iter() {
            for f in feats {
                visit_coords(&f["geometry"]["coordinates"], &mut |p| extend(&mut b, p));
            }
        }
        b
    }
}

fn extend(b: &mut Option<Bounds>, p: LonLat) {
    match b {
        None => *b = Some([p[0], p[1], p[0], p[1]]),
        Some(b) => {
            b[0] = b[0].min(p[0]);
            b[1] = b[1].min(p[1]);
            b[2] = b[2].max(p[0]);
            b[3] = b[3].max(p[1]);
        }
    }
}

fn visit_coords(v: &Value, f: &mut impl FnMut(LonLat)) {
    if let Some(a) = v.as_array() {
        if a.len() >= 2 && a[0].is_number() && a[1].is_number() {
            f([a[0].as_f64().unwrap_or(0.0), a[1].as_f64().unwrap_or(0.0)]);
        } else {
            for x in a {
                visit_coords(x, f);
            }
        }
    }
}

/// Round to 7 decimals (about 1 cm), as the contract asks.
pub fn round7(x: f64) -> f64 {
    (x * 1e7).round() / 1e7
}

fn pt(p: LonLat) -> Value {
    json!([round7(p[0]), round7(p[1])])
}

fn line_json(l: &[LonLat]) -> Value {
    Value::Array(l.iter().map(|p| pt(*p)).collect())
}

/// Remove consecutive duplicate points that appear after rounding is not our business; we only
/// guarantee closure and minimum length here.
fn valid_ring(r: &[LonLat]) -> bool {
    r.len() >= 4 && r.first() == r.last()
}

fn polygon_json(polys: &[Vec<Vec<LonLat>>]) -> Option<Value> {
    let polys: Vec<&Vec<Vec<LonLat>>> = polys.iter().filter(|p| !p.is_empty() && valid_ring(&p[0])).collect();
    if polys.is_empty() {
        return None;
    }
    let one = |p: &Vec<Vec<LonLat>>| -> Value {
        Value::Array(p.iter().filter(|r| valid_ring(r)).map(|r| line_json(r)).collect())
    };
    Some(if polys.len() == 1 {
        json!({"type": "Polygon", "coordinates": one(polys[0])})
    } else {
        json!({"type": "MultiPolygon", "coordinates": polys.iter().map(|p| one(p)).collect::<Vec<_>>()})
    })
}

fn geom_bounds(g: &Geom) -> Option<Bounds> {
    let mut b = None;
    match g {
        Geom::Way(c) => c.iter().for_each(|p| extend(&mut b, *p)),
        Geom::Area(ps) => ps.iter().flatten().flatten().for_each(|p| extend(&mut b, *p)),
        Geom::Lines(ls) => ls.iter().flatten().for_each(|p| extend(&mut b, *p)),
    }
    b
}

fn intersects(a: &Bounds, b: &Bounds) -> bool {
    a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]
}

/// What a candidate's tags make it.
#[derive(Debug, Clone, PartialEq)]
pub enum Class {
    Building { part: bool },
    Road(&'static str),
    WaterArea,
    WaterLine,
    Green(&'static str),
}

fn tag<'a>(t: &'a Tags, k: &str) -> Option<&'a str> {
    t.get(k).map(String::as_str)
}

fn truthy(t: &Tags, k: &str) -> bool {
    matches!(tag(t, k), Some(v) if v != "no" && v != "false" && v != "0")
}

/// Classify by the contract's `class_mapping`. Buildings win over everything else on one object.
pub fn classify(t: &Tags) -> Option<Class> {
    if truthy(t, "building") {
        return Some(Class::Building { part: false });
    }
    if truthy(t, "building:part") {
        return Some(Class::Building { part: true });
    }
    if let Some(h) = tag(t, "highway") {
        let class = match h {
            "motorway" | "trunk" | "primary" | "secondary" | "tertiary" | "motorway_link" | "trunk_link"
            | "primary_link" | "secondary_link" | "tertiary_link" => Some("major"),
            "residential" | "unclassified" | "living_street" | "service" | "pedestrian" => Some("minor"),
            "footway" | "path" | "cycleway" | "steps" | "track" => Some("path"),
            _ => None,
        };
        if let Some(c) = class {
            return Some(Class::Road(c));
        }
    }
    if let Some("rail" | "tram" | "light_rail" | "subway") = tag(t, "railway") {
        return Some(Class::Road("rail"));
    }
    if tag(t, "natural") == Some("water") || matches!(tag(t, "landuse"), Some("reservoir" | "basin")) {
        return Some(Class::WaterArea);
    }
    match tag(t, "waterway") {
        Some("riverbank") => return Some(Class::WaterArea),
        Some("river" | "stream" | "canal") => return Some(Class::WaterLine),
        _ => {}
    }
    let green = match (tag(t, "leisure"), tag(t, "landuse"), tag(t, "natural")) {
        (Some("park" | "garden"), _, _) => Some("park"),
        (_, Some("forest"), _) | (_, _, Some("wood")) => Some("wood"),
        (_, Some("grass" | "meadow" | "recreation_ground"), _) => Some("grass"),
        (_, _, Some("scrub")) => Some("other"),
        _ => None,
    };
    green.map(Class::Green)
}

/// Parse a length tag such as `12`, `12.5 m`, `12m` or `40'` (feet) into metres.
pub fn parse_length(v: &str) -> Option<f64> {
    let s = v.trim().replace(',', ".");
    if let Some(ft) = s.strip_suffix('\'') {
        return ft.trim().parse::<f64>().ok().map(|f| f * 0.3048);
    }
    let num = s.trim_end_matches(|c: char| c.is_alphabetic() || c.is_whitespace());
    num.parse::<f64>().ok().filter(|x| x.is_finite() && *x >= 0.0)
}

fn parse_num(t: &Tags, k: &str) -> Option<f64> {
    tag(t, k).and_then(parse_length)
}

/// The contract's height rule: `height` tag; else `building:levels` × 3.2 (+ `roof:levels` × 3.2);
/// else 9 for `building=yes`, 4 for garage/shed/roof, 14 for apartments/commercial/office. Kinds the
/// rule does not name get the `yes` default.
pub fn building_height(t: &Tags, kind: &str) -> f64 {
    if let Some(h) = parse_num(t, "height") {
        return h;
    }
    if let Some(l) = parse_num(t, "building:levels") {
        let roof = parse_num(t, "roof:levels").unwrap_or(0.0);
        return (l + roof) * LEVEL_M;
    }
    match kind {
        "garage" | "garages" | "shed" | "roof" | "carport" => 4.0,
        "apartments" | "commercial" | "office" => 14.0,
        _ => 9.0,
    }
}

/// `min_height`, else `building:min_level` × 3.2, else 0.
pub fn building_base(t: &Tags) -> f64 {
    parse_num(t, "min_height")
        .or_else(|| parse_num(t, "building:min_level").map(|l| l * LEVEL_M))
        .unwrap_or(0.0)
}

fn polygons_of(g: &Geom) -> Option<Vec<Vec<Vec<LonLat>>>> {
    match g {
        Geom::Way(c) if valid_ring(c) => Some(vec![vec![c.clone()]]),
        Geom::Area(p) => Some(p.clone()),
        _ => None,
    }
}

fn lines_of(g: &Geom) -> Option<Value> {
    match g {
        Geom::Way(c) if c.len() >= 2 => Some(json!({"type": "LineString", "coordinates": line_json(c)})),
        Geom::Lines(ls) => {
            let ls: Vec<Value> = ls.iter().filter(|l| l.len() >= 2).map(|l| line_json(l)).collect();
            match ls.len() {
                0 => None,
                1 => Some(json!({"type": "LineString", "coordinates": ls[0]})),
                _ => Some(json!({"type": "MultiLineString", "coordinates": ls})),
            }
        }
        _ => None,
    }
}

fn feature(geometry: Value, props: Map<String, Value>) -> Value {
    json!({"type": "Feature", "geometry": geometry, "properties": props})
}

/// Turn candidates into layers. `clip`: keep only features whose bounding box intersects it.
pub fn build(candidates: &[Candidate], clip: Option<Bounds>) -> Layers {
    let mut out = Layers::default();
    // Building parts, kept to mark their outlines `has_parts`.
    let mut part_points: Vec<LonLat> = Vec::new();
    let mut outlines: Vec<(usize, Vec<Vec<Vec<LonLat>>>)> = Vec::new();

    for c in candidates {
        let Some(class) = classify(&c.tags) else { continue };
        if let (Some(clip), Some(b)) = (clip, geom_bounds(&c.geom))
            && !intersects(&clip, &b)
        {
            continue;
        }
        let mut props = Map::new();
        props.insert("id".into(), Value::from(c.id.clone()));
        match class {
            Class::Building { part } => {
                let Some(polys) = polygons_of(&c.geom) else { continue };
                let Some(geometry) = polygon_json(&polys) else { continue };
                let kind_key = if part { "building:part" } else { "building" };
                let kind = tag(&c.tags, kind_key).unwrap_or("yes").to_string();
                let base = building_base(&c.tags);
                let h = building_height(&c.tags, &kind).max(base);
                props.insert("h".into(), json!(round2(h)));
                props.insert("base".into(), json!(round2(base)));
                if part {
                    props.insert("part".into(), Value::Bool(true));
                    if let Some(p) = centroid(&polys[0][0]) {
                        part_points.push(p);
                    }
                }
                if let Some(n) = tag(&c.tags, "name") {
                    props.insert("name".into(), Value::from(n));
                }
                props.insert("kind".into(), Value::from(kind));
                if !part {
                    outlines.push((out.buildings.len(), polys));
                }
                out.buildings.push(feature(geometry, props));
            }
            Class::Road(class) => {
                let Some(geometry) = lines_of(&c.geom) else { continue };
                props.insert("class".into(), Value::from(class));
                if let Some(n) = tag(&c.tags, "name") {
                    props.insert("name".into(), Value::from(n));
                }
                if truthy(&c.tags, "bridge") {
                    props.insert("bridge".into(), Value::Bool(true));
                }
                if truthy(&c.tags, "tunnel") {
                    props.insert("tunnel".into(), Value::Bool(true));
                }
                out.roads.push(feature(geometry, props));
            }
            Class::WaterArea => {
                let geometry = match polygons_of(&c.geom).and_then(|p| polygon_json(&p)) {
                    Some(g) => g,
                    None => continue,
                };
                if let Some(n) = tag(&c.tags, "name") {
                    props.insert("name".into(), Value::from(n));
                }
                out.water.push(feature(geometry, props));
            }
            Class::WaterLine => {
                // The water layer allows LineString only (not MultiLineString).
                let geometry = match &c.geom {
                    Geom::Way(l) if l.len() >= 2 => json!({"type": "LineString", "coordinates": line_json(l)}),
                    _ => continue,
                };
                if let Some(n) = tag(&c.tags, "name") {
                    props.insert("name".into(), Value::from(n));
                }
                out.water.push(feature(geometry, props));
            }
            Class::Green(kind) => {
                let Some(geometry) = polygons_of(&c.geom).and_then(|p| polygon_json(&p)) else {
                    continue;
                };
                props.insert("kind".into(), Value::from(kind));
                out.green.push(feature(geometry, props));
            }
        }
    }

    // An outline that contains a part's centre is drawn by its parts in 3D.
    if !part_points.is_empty() {
        for (idx, polys) in &outlines {
            let has = part_points
                .iter()
                .any(|p| polys.iter().any(|poly| point_in_ring(*p, &poly[0])));
            if has {
                out.buildings[*idx]["properties"]["has_parts"] = Value::Bool(true);
            }
        }
    }
    out
}

fn round2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

/// Mean of a ring's distinct points (good enough to test containment of a building part).
fn centroid(ring: &[LonLat]) -> Option<LonLat> {
    let pts = if ring.len() > 1 && ring.first() == ring.last() {
        &ring[..ring.len() - 1]
    } else {
        ring
    };
    if pts.is_empty() {
        return None;
    }
    let n = pts.len() as f64;
    Some([
        pts.iter().map(|p| p[0]).sum::<f64>() / n,
        pts.iter().map(|p| p[1]).sum::<f64>() / n,
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tags(kv: &[(&str, &str)]) -> Tags {
        kv.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn height_rule() {
        assert_eq!(building_height(&tags(&[("height", "21.5")]), "yes"), 21.5);
        assert_eq!(building_height(&tags(&[("height", "30 m")]), "yes"), 30.0);
        let h = building_height(&tags(&[("building:levels", "4"), ("roof:levels", "1")]), "yes");
        assert!((h - 16.0).abs() < 1e-9);
        assert_eq!(building_height(&tags(&[]), "yes"), 9.0);
        assert_eq!(building_height(&tags(&[]), "garage"), 4.0);
        assert_eq!(building_height(&tags(&[]), "shed"), 4.0);
        assert_eq!(building_height(&tags(&[]), "roof"), 4.0);
        assert_eq!(building_height(&tags(&[]), "apartments"), 14.0);
        assert_eq!(building_height(&tags(&[]), "commercial"), 14.0);
        assert_eq!(building_height(&tags(&[]), "office"), 14.0);
        assert_eq!(building_height(&tags(&[]), "university"), 9.0);
        assert_eq!(building_base(&tags(&[("min_height", "6")])), 6.0);
        assert!((building_base(&tags(&[("building:min_level", "2")])) - 6.4).abs() < 1e-9);
        assert_eq!(building_base(&tags(&[])), 0.0);
    }

    #[test]
    fn classes() {
        assert_eq!(
            classify(&tags(&[("highway", "primary_link")])),
            Some(Class::Road("major"))
        );
        assert_eq!(classify(&tags(&[("highway", "service")])), Some(Class::Road("minor")));
        assert_eq!(classify(&tags(&[("highway", "steps")])), Some(Class::Road("path")));
        assert_eq!(classify(&tags(&[("highway", "bus_stop")])), None);
        assert_eq!(classify(&tags(&[("railway", "light_rail")])), Some(Class::Road("rail")));
        assert_eq!(classify(&tags(&[("waterway", "river")])), Some(Class::WaterLine));
        assert_eq!(classify(&tags(&[("leisure", "garden")])), Some(Class::Green("park")));
        assert_eq!(classify(&tags(&[("natural", "wood")])), Some(Class::Green("wood")));
        assert_eq!(classify(&tags(&[("building", "no")])), None);
    }

    #[test]
    fn whole_feature_clipping() {
        let inside = Candidate {
            id: "w1".into(),
            tags: tags(&[("highway", "residential")]),
            geom: Geom::Way(vec![[0.5, 0.5], [2.0, 2.0]]),
        };
        let outside = Candidate {
            id: "w2".into(),
            tags: tags(&[("highway", "residential")]),
            geom: Geom::Way(vec![[5.0, 5.0], [6.0, 6.0]]),
        };
        let l = build(&[inside, outside], Some([0.0, 0.0, 1.0, 1.0]));
        assert_eq!(l.roads.len(), 1);
        // Not cut: the point outside the box is kept.
        assert_eq!(l.roads[0]["geometry"]["coordinates"][1], json!([2.0, 2.0]));
    }

    #[test]
    fn parts_mark_their_outline() {
        let ring = vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0], [0.0, 0.0]];
        let part = vec![[0.2, 0.2], [0.4, 0.2], [0.4, 0.4], [0.2, 0.2]];
        let l = build(
            &[
                Candidate {
                    id: "w1".into(),
                    tags: tags(&[("building", "yes")]),
                    geom: Geom::Way(ring),
                },
                Candidate {
                    id: "w2".into(),
                    tags: tags(&[("building:part", "yes"), ("building:levels", "10")]),
                    geom: Geom::Way(part),
                },
            ],
            None,
        );
        assert_eq!(l.buildings[0]["properties"]["has_parts"], json!(true));
        assert_eq!(l.buildings[1]["properties"]["part"], json!(true));
        assert_eq!(l.buildings[1]["properties"]["h"], json!(32.0));
    }
}

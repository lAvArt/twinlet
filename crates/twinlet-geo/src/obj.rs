// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Simple OBJ import: `v`, `vn`, `vt`, `f` (triangles, quads and convex n-gons), `usemtl`, `mtllib`
//! with `Kd` diffuse colours, no textures. Limits: 200,000 faces and 20 MB. The model is validated,
//! converted to Z-up metres, recentred (horizontal centre at the origin, lowest point on the ground)
//! and written as a triangle-only OBJ the map view can read without a general parser. The original
//! file is only read.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::Path;

use twinlet_proto::{ApiError, ErrorCode};

use crate::readers::unreadable;

/// Largest number of faces (after reading, before triangulation) accepted.
pub const MAX_FACES: usize = 200_000;
/// Largest OBJ file accepted, in bytes.
pub const MAX_BYTES: u64 = 20 * 1024 * 1024;

/// Which axis points up in the source file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpAxis {
    Y,
    Z,
}

/// A converted model.
#[derive(Debug, Clone)]
pub struct Model {
    /// Z-up metres, recentred.
    pub vertices: Vec<[f64; 3]>,
    /// Triangles as vertex indices, grouped by material name ("" = none).
    pub groups: BTreeMap<String, Vec<[usize; 3]>>,
    /// Diffuse colour per material, from the `.mtl`.
    pub colors: BTreeMap<String, [f64; 3]>,
    /// Faces as read (an n-gon counts once).
    pub faces_read: usize,
}

impl Model {
    pub fn triangles(&self) -> usize {
        self.groups.values().map(Vec::len).sum()
    }

    /// Bounding box size `[x, y, z]` in metres.
    pub fn size(&self) -> [f64; 3] {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for v in &self.vertices {
            for i in 0..3 {
                lo[i] = lo[i].min(v[i]);
                hi[i] = hi[i].max(v[i]);
            }
        }
        [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]]
    }

    pub fn has_colors(&self) -> bool {
        self.groups.keys().any(|k| self.colors.contains_key(k))
    }

    /// The normalised OBJ written next to `meta.json`.
    pub fn to_obj(&self, with_mtl: bool) -> String {
        let mut s = String::with_capacity(self.vertices.len() * 40 + self.triangles() * 24);
        s.push_str("# Twinlet normalised model: Z up, metres, origin at the ground centre, triangles only.\n");
        if with_mtl {
            s.push_str("mtllib model.mtl\n");
        }
        for v in &self.vertices {
            let _ = writeln!(s, "v {} {} {}", fmt(v[0]), fmt(v[1]), fmt(v[2]));
        }
        for (mat, tris) in &self.groups {
            if with_mtl && !mat.is_empty() && self.colors.contains_key(mat) {
                let _ = writeln!(s, "usemtl {mat}");
            }
            for t in tris {
                let _ = writeln!(s, "f {} {} {}", t[0] + 1, t[1] + 1, t[2] + 1);
            }
        }
        s
    }

    /// The `.mtl` with only the diffuse colours that are used.
    pub fn to_mtl(&self) -> String {
        let mut s = String::from("# Twinlet: diffuse colours from the imported model.\n");
        for (name, c) in &self.colors {
            if self.groups.contains_key(name) {
                let _ = writeln!(s, "newmtl {name}\nKd {} {} {}", fmt(c[0]), fmt(c[1]), fmt(c[2]));
            }
        }
        s
    }
}

fn fmt(x: f64) -> String {
    let r = (x * 1e4).round() / 1e4;
    if r == 0.0 { "0".to_string() } else { format!("{r}") }
}

fn invalid(detail: impl Into<String>) -> ApiError {
    ApiError::new(ErrorCode::ModelInvalid)
        .with("detail", detail.into())
        .with("max_faces", MAX_FACES as i64)
}

/// Material names must stay simple in the written `.mtl`; anything else becomes `m<n>`.
fn clean_material(name: &str, map: &mut BTreeMap<String, String>) -> String {
    if let Some(n) = map.get(name) {
        return n.clone();
    }
    let ok = !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.');
    let n = if ok {
        name.to_string()
    } else {
        format!("m{}", map.len() + 1)
    };
    map.insert(name.to_string(), n.clone());
    n
}

/// Read an OBJ file (and the `.mtl` it names, if beside it).
pub fn import(path: &Path, up: UpAxis, unit_scale: f64) -> Result<Model, ApiError> {
    if !(unit_scale.is_finite() && unit_scale > 0.0) {
        return Err(ApiError::invalid_params("unit_scale must be a positive number"));
    }
    let meta = std::fs::metadata(path).map_err(|e| unreadable(path, e.to_string()))?;
    if !meta.is_file() {
        return Err(unreadable(path, "not a file"));
    }
    if meta.len() > MAX_BYTES {
        return Err(invalid(format!(
            "The file is {:.1} MB; the limit is {} MB.",
            meta.len() as f64 / 1048576.0,
            MAX_BYTES / 1048576
        )));
    }
    let bytes = std::fs::read(path).map_err(|e| unreadable(path, e.to_string()))?;
    let text = String::from_utf8_lossy(&bytes);
    let dir = path.parent().unwrap_or(Path::new("."));
    parse(&text, up, unit_scale, |name| {
        // Only a plain file name beside the OBJ is followed (no paths out of the folder).
        let p = Path::new(name);
        if p.components().count() != 1 {
            return None;
        }
        std::fs::read_to_string(dir.join(p)).ok()
    })
}

fn parse_mtl(text: &str, out: &mut BTreeMap<String, [f64; 3]>) {
    let mut cur: Option<String> = None;
    for line in text.lines() {
        let mut it = line.split_whitespace();
        match it.next() {
            Some("newmtl") => cur = it.next().map(str::to_string),
            Some("Kd") => {
                let c: Vec<f64> = it.filter_map(|s| s.parse().ok()).collect();
                if let (Some(name), true) = (&cur, c.len() >= 3)
                    && c[..3].iter().all(|x| x.is_finite())
                {
                    out.insert(
                        name.clone(),
                        [c[0].clamp(0.0, 1.0), c[1].clamp(0.0, 1.0), c[2].clamp(0.0, 1.0)],
                    );
                }
            }
            _ => {}
        }
    }
}

/// Parse OBJ text. `load_mtl` returns the text of a material library by name.
pub fn parse(
    text: &str,
    up: UpAxis,
    unit_scale: f64,
    load_mtl: impl Fn(&str) -> Option<String>,
) -> Result<Model, ApiError> {
    let mut raw: Vec<[f64; 3]> = Vec::new();
    let mut groups: BTreeMap<String, Vec<[usize; 3]>> = BTreeMap::new();
    let mut mtl_colors_raw: BTreeMap<String, [f64; 3]> = BTreeMap::new();
    let mut names: BTreeMap<String, String> = BTreeMap::new();
    let mut current = String::new();
    let mut faces = 0usize;
    for (no, line) in text.lines().enumerate() {
        let line = line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let mut it = line.split_whitespace();
        let kw = it.next().unwrap_or("");
        match kw {
            "v" => {
                let c: Vec<f64> = it
                    .take(3)
                    .map(|s| s.parse::<f64>())
                    .collect::<Result<_, _>>()
                    .map_err(|_| invalid(format!("Line {}: a vertex needs three numbers.", no + 1)))?;
                if c.len() < 3 || !c.iter().all(|x| x.is_finite()) {
                    return Err(invalid(format!("Line {}: a vertex needs three numbers.", no + 1)));
                }
                raw.push([c[0], c[1], c[2]]);
            }
            "vn" | "vt" | "o" | "g" | "s" | "l" | "p" => {}
            "mtllib" => {
                for name in it {
                    if let Some(t) = load_mtl(name) {
                        parse_mtl(&t, &mut mtl_colors_raw);
                    }
                }
            }
            "usemtl" => current = it.next().map(|n| clean_material(n, &mut names)).unwrap_or_default(),
            "f" => {
                faces += 1;
                if faces > MAX_FACES {
                    return Err(invalid(format!("The model has more than {MAX_FACES} faces.")));
                }
                let mut idx: Vec<usize> = Vec::new();
                for tok in it {
                    let v = tok.split('/').next().unwrap_or("");
                    let i: i64 = v
                        .parse()
                        .map_err(|_| invalid(format!("Line {}: \"{tok}\" is not a vertex reference.", no + 1)))?;
                    let n = raw.len() as i64;
                    let resolved = if i > 0 {
                        i - 1
                    } else if i < 0 {
                        n + i
                    } else {
                        -1
                    };
                    if resolved < 0 || resolved >= n {
                        return Err(invalid(format!("Line {}: vertex {i} does not exist.", no + 1)));
                    }
                    idx.push(resolved as usize);
                }
                if idx.len() < 3 {
                    return Err(invalid(format!(
                        "Line {}: a face needs at least three vertices.",
                        no + 1
                    )));
                }
                // Convex n-gons: a fan from the first vertex.
                let g = groups.entry(current.clone()).or_default();
                for k in 1..idx.len() - 1 {
                    g.push([idx[0], idx[k], idx[k + 1]]);
                }
            }
            "vp" | "cstype" | "curv" | "surf" => {
                return Err(invalid(format!(
                    "Line {}: curves and surfaces are not supported.",
                    no + 1
                )));
            }
            _ => {}
        }
    }
    if faces == 0 {
        return Err(invalid("The file has no faces."));
    }
    // Keep only the vertices faces use, in first-use order.
    let mut remap = vec![usize::MAX; raw.len()];
    let mut used: Vec<[f64; 3]> = Vec::new();
    for tris in groups.values_mut() {
        for t in tris.iter_mut() {
            for i in t.iter_mut() {
                if remap[*i] == usize::MAX {
                    remap[*i] = used.len();
                    used.push(raw[*i]);
                }
                *i = remap[*i];
            }
        }
    }
    // Up-axis conversion to Z up (right-handed): a Y-up file's -Z axis points north.
    let mut verts: Vec<[f64; 3]> = used
        .iter()
        .map(|v| {
            let p = match up {
                UpAxis::Y => [v[0], -v[2], v[1]],
                UpAxis::Z => *v,
            };
            [p[0] * unit_scale, p[1] * unit_scale, p[2] * unit_scale]
        })
        .collect();
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for v in &verts {
        for i in 0..3 {
            lo[i] = lo[i].min(v[i]);
            hi[i] = hi[i].max(v[i]);
        }
    }
    let size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    if size.iter().all(|s| *s == 0.0) {
        return Err(invalid("All vertices are at the same point."));
    }
    if size.iter().any(|s| *s > 10_000.0) {
        return Err(invalid(format!(
            "The model is {:.0} m across; check unit_scale (the file should be in metres).",
            size.iter().cloned().fold(0.0, f64::max)
        )));
    }
    let cx = (lo[0] + hi[0]) / 2.0;
    let cy = (lo[1] + hi[1]) / 2.0;
    for v in &mut verts {
        v[0] -= cx;
        v[1] -= cy;
        v[2] -= lo[2];
    }
    let mut colors = BTreeMap::new();
    for (orig, clean) in &names {
        if let Some(c) = mtl_colors_raw.get(orig) {
            colors.insert(clean.clone(), *c);
        }
    }
    Ok(Model {
        vertices: verts,
        groups,
        colors,
        faces_read: faces,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const CUBE_Y_UP: &str = "\
mtllib cube.mtl
v 0 0 0
v 2 0 0
v 2 4 0
v 0 4 0
v 0 0 -3
v 2 0 -3
v 2 4 -3
v 0 4 -3
usemtl red
f 1 2 3 4
f 5/1/1 8/1/1 7/1/1 6/1/1
usemtl blue
f 1//1 5//1 6//1 2//1
f -5 -1 -4 -8
";

    #[test]
    fn quads_y_up_and_colours() {
        let m = parse(CUBE_Y_UP, UpAxis::Y, 1.0, |_| {
            Some("newmtl red\nKd 1 0 0\nnewmtl blue\nKd 0 0 1\n".into())
        })
        .unwrap();
        assert_eq!(m.faces_read, 4);
        assert_eq!(m.triangles(), 8);
        // y-up height 4 becomes z; depth 3 becomes y.
        assert_eq!(m.size(), [2.0, 3.0, 4.0]);
        assert!(m.has_colors());
        let lowest = m.vertices.iter().map(|v| v[2]).fold(f64::INFINITY, f64::min);
        assert_eq!(lowest, 0.0);
        assert!(m.to_obj(true).contains("usemtl red"));
        assert!(m.to_mtl().contains("Kd 0 0 1"));
    }

    #[test]
    fn ngon_fan_and_scale() {
        let m = parse(
            "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0.5 1.5 0\nv 0 1 0\nf 1 2 3 4 5\n",
            UpAxis::Z,
            100.0,
            |_| None,
        );
        // Flat in z: still valid (a ground plate) because x and y have extent.
        let m = m.unwrap();
        assert_eq!(m.triangles(), 3);
        assert_eq!(m.size()[0], 100.0);
    }

    #[test]
    fn errors() {
        let e = parse("v 0 0 0\nf 1 2 3\n", UpAxis::Y, 1.0, |_| None).unwrap_err();
        assert_eq!(e.code, ErrorCode::ModelInvalid);
        let e = parse("v 0 0 0\n", UpAxis::Y, 1.0, |_| None).unwrap_err();
        assert!(e.message().contains("no faces"));
    }
}
